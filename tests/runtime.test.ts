// Checks the bundled runtime against the casparser it ships, so that a bump needing a wheel the
// add-on doesn't bundle, or a casparser_isin method the stub lacks, fails here.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { strFromU8, unzipSync, zipSync } from "fflate";
import { loadRuntime, runtime } from "./runtime.ts";

// casparser requirements the add-on leaves out on purpose.
const UNBUNDLED = {
  "casparser-isin": "src/cas/casparser_isin.py stands in for its 49 MB database",
  click: "casparser's command line only",
  colorama: "casparser's command line only",
  rich: "casparser's command line only",
};

async function loadChecks() {
  const py = await loadRuntime();
  py.FS.writeFile("/addon/check_runtime.py", await readFile("tests/check_runtime.py", "utf8"));
  return { py, check: py.pyimport("check_runtime") };
}

test("casparser imports only modules the add-on bundles", async () => {
  const { check } = await loadChecks();
  assert.deepEqual(check.missing_imports().toJs(), []);
});

test("the casparser_isin stub has every method casparser calls", async () => {
  const { py, check } = await loadChecks();
  assert.deepEqual(check.stub_gaps().toJs(), []);
  py.runPython(`
import ast, check_runtime
original_modules = check_runtime._modules
try:
    for body, broken in [
        ("db.direct_isin_lookup('A')", False),
        ("db.direct_isin_lookup('A', 'B')", True),
        ("db.missing_method('A')", True),
        ("db.direct_isin_lookup(*('A', 'B'))", True),
        ("db.direct_isin_lookup(**{'wrong': 'A'})", True),
        ("lookup = db.direct_isin_lookup; lookup('A', 'B')", True),
    ]:
        tree = ast.parse("from casparser_isin import MFISINDb\\nwith MFISINDb() as db:\\n    " + body)
        check_runtime._modules = lambda: [("casparser/probe.py", tree)]
        gaps = check_runtime.stub_gaps()
        assert bool(gaps) == broken, (body, gaps)
finally:
    check_runtime._modules = original_modules
`);
});

test("the casparser functions cas_parse.py patches still exist, and are patched", async () => {
  const py = await loadRuntime();
  // Importing cas_parse applies the patches; a casparser that renamed one fails here.
  py.runPython(`
import cas_parse
from casparser.parsers import _cells, cams_summary, extract
for module, name, patch in [
    (extract, "_cluster_into_lines", cas_parse._mark_number_glyphs),
    (cams_summary, "assign_summary_cells", cas_parse._assign_and_note),
]:
    assert getattr(module, name) is patch, (module.__name__, name)
# The originals still take what the patches pass them, and the helpers they use still exist.
import inspect
for original, parameters in [
    (cas_parse._cluster_into_lines, ["atoms", "page_num"]),
    (cas_parse._assign_summary_cells, ["line", "columns"]),
    (cams_summary._summary_column_ranges, ["columns"]),
    (_cells._glyph_runs, ["chars"]),
    (_cells._word_gap, ["chars"]),
    (_cells._opens_bracketed_number, ["runs", "i", "gap"]),
    (_cells._number_start, ["run", "zone_lo"]),
]:
    assert list(inspect.signature(original).parameters) == parameters, (original.__name__, inspect.signature(original))
assert set("0123456789,.") == _cells.NUMBER_GLYPHS
assert isinstance(_cells._glyph_runs([]), list)
# A single-pass atom iterator still reaches the clusterer after glyphs are tagged.
glyph = extract.Char("1", x0=0, y0=0, x1=1, y1=1)
atom = extract._Atom(x_left=0, x_right=1, y_top=1, y_bot=0, font="", chars=[glyph])
lines = extract._cluster_into_lines(iter([atom]), 1)
assert len(lines) == 1 and lines[0].chars == [glyph] and glyph._numeric_atom
`);
});

test("cas_parse.py warns when a holding's amount could be two numbers", async () => {
  const py = await loadRuntime();
  const warnings = py.runPython(`
import cas_parse
from casparser.parsers import _cells, cams_summary, extract

def glyphs(x, *atoms):
    chars = []
    for index, text in enumerate(atoms):
        for glyph in text:
            char = extract.Char(glyph, x0=x, y0=0, x1=x + 3, y1=7)
            char._text_atom = index
            char._numeric_atom = all(c in _cells.NUMBER_GLYPHS for c in text)
            char._signed_atom = cas_parse._signed_number_text(text)
            chars.append(char)
            x += 3
    return chars

for parts in [("1", ".50"), ("12.", "34"), ("12,34,56,789", ".01"), ("12", "1,00,000.00")]:
    assert cas_parse._two_numbers(parts), parts
for parts in [("1,00,000.00",), ("1,", "00,000.00")]:
    assert not cas_parse._two_numbers(parts), parts
for text in ["1,00,000.00", "+1,", "-12.50", "(1,000.00)", " 1,00,000.00 ", "74.3120+2,", "2026-1,"]:
    assert cas_parse._signed_number_text(text), text
for text in ["FF-Fund Series 1,", "/1,", "1/", "%"]:
    assert not cas_parse._signed_number_text(text), text

columns = [
    cams_summary.Column(label, x, x, align)
    for label, x, align in [("Folio", 0, "left"), ("ISIN", 30, "left"), ("Scheme", 75, "left"), ("Cost", 180, "right")]
]
cost = glyphs(145, "1", "1,00,000.00")
row = glyphs(0, "91234567") + glyphs(75, "FF-Fund INFZ90K01BA1") + cost
for chars in [row, row, glyphs(0, "Total") + cost]:
    assert cams_summary.assign_summary_cells(extract.Line(1, 0, chars), columns)["Cost"] == "11,00,000.00"

def put(x, atom, text, width, numeric, signed=None):
    chars = []
    signed = cas_parse._signed_number_text(text) if signed is None else signed
    for glyph in text:
        # Digits stand taller than small letters, so a line of letters has a narrower word gap.
        char = extract.Char(glyph, x0=x, y0=0, x1=x + width, y1=7 if glyph in _cells.NUMBER_GLYPHS else 4)
        char._text_atom = atom
        char._numeric_atom = numeric
        char._signed_atom = signed
        chars.append(char)
        x += width
    return chars

# The run starts with a scheme digit that stays in the scheme cell, followed by a cost whose first
# piece starts outside the cost column. The warning uses only the pieces casparser moved to Cost.
named = put(75, 1, "FF-Fund Series", 3, False) + put(132, 1, "7", 2, False)
line = put(0, 0, "91234567", 3, True) + named + put(136, 2, "1", 3, True) + put(139, 3, "2,34,567.00", 3, True)
cells = cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)
assert (cells["Scheme"], cells["Cost"]) == ("FF-Fund Series 7", "12,34,567.00"), cells
# A slight change in glyph pitch can leave the first piece outside Cost even though both pieces form
# one valid amount. The wrapper keeps the upstream cells and warns about the clipped cost.
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False)
line += put(134.75, 2, "1", 3.75, True) + put(138.75, 3, "2,34,567.00", 3.75, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "2,34,567.00"
# An earlier scheme digit in the same run and a sign drawn with the clipped piece are also ambiguous.
for code, prefix in [("FFT", put(131, 2, "7", 3.75, True) + put(134.75, 3, "1", 3.75, True)),
                     ("FFS", put(131, 3, "+1", 3.75, False))]:
    line = put(0, 0, "91234567", 3, True) + put(75, 1, f"{code}-Fund", 3, False)
    line += prefix + put(138.75, 4, "2,34,567.00", 3.75, True)
    assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "2,34,567.00"
# A mixed operation can draw the start of the cost with the name. The same geometry with a cost
# drawn separately leaves the name's trailing digit in the name without a clipped-cost warning.
for code, cost_atom in [("FFM", 1), ("FFN", 2)]:
    line = put(0, 0, "91234567", 3, True) + put(75, 1, f"{code}-Fund", 3, False)
    line += put(134.75, 1, "1", 3.75, False, False)
    line += put(138.75, cost_atom, "2,34,567.00", 3.75, cost_atom == 2, cost_atom == 2)
    cells = cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)
    assert (cells["Scheme"], cells["Cost"]) == (f"{code}-Fund 1", "2,34,567.00"), cells
# A name's "2" and a cost 3 pts apart: separate runs at the line's word gap, one amount at the cell's.
named = put(75, 1, "FF-Fictiva Fixed Maturity Plan Series ", 1.5, False) + put(138.5, 1, "2", 3, False, False)
line = put(0, 0, "91234567", 3, True) + named + put(144.5, 2, "1,00,000.00", 3, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "21,00,000.00"
# A name ending "1," swept into the cost beside it: "1," isn't a printed number, but it's from the name.
line = put(0, 0, "91234567", 3, True) + put(90, 1, "FF-Fund Series 1,", 3, False) + put(141, 2, "10,000.00", 3, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "1,10,000.00"
# One amount printed in pieces that aren't two numbers needs no warning.
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False) + put(145, 2, "1,", 3, True) + put(151, 3, "00,000.00", 3, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "1,00,000.00"
# Nor does one with a sign drawn in its first piece.
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False) + put(142, 2, "+1,", 3, False) + put(151, 3, "00,000.00", 3, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "+1,00,000.00"
# A name suffix drawn on its own, with no letters, is still not part of the cost.
line = put(0, 0, "91234567", 3, True) + put(78, 1, "FF-Fund Series 2026", 3, False) + put(135, 2, "/1,", 3, False) + put(147, 3, "250.00", 3, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "1,250.00"
# Nor is a suffix with a hyphen, whose other glyphs stay in the scheme's cell.
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund Series ", 3, False) + put(123, 2, "2026-1,", 3, False) + put(144, 3, "2,50,000.00", 3, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "1,2,50,000.00"
# One atom drawing a NAV and the start of a value split across atoms needs no warning.
priced = [
    cams_summary.Column(label, x, x, align)
    for label, x, align in [("Folio", 0, "left"), ("ISIN", 30, "left"), ("Scheme", 75, "left"), ("NAV", 180, "right"), ("MarketValue", 240, "right")]
]
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False) + put(159, 2, "74.3120", 3, False, True) + put(200, 2, "+2,", 3, False, True) + put(209, 3, "14,918.03", 3, True)
cells = cams_summary.assign_summary_cells(extract.Line(1, 0, line), priced)
assert (cells["NAV"], cells["MarketValue"]) == ("74.3120", "+2,14,918.03"), cells
# Nor does a sign in the gap before the value, or a date drawn in the same atom as the NAV.
dated = [
    cams_summary.Column(label, x, x, align)
    for label, x, align in [("Folio", 0, "left"), ("ISIN", 30, "left"), ("Scheme", 75, "left"), ("NAVDate", 110, "left"), ("NAV", 180, "right"), ("MarketValue", 240, "right")]
]
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False) + put(192, 2, "+11,", 3, False) + put(204, 3, "00,000.00", 3, True)
cells = cams_summary.assign_summary_cells(extract.Line(1, 0, line), dated)
assert cells["MarketValue"] == "11,00,000.00", cells
line = (put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False) + put(108, 2, "31-03-2025", 3, False, True)
        + put(159, 2, "74.3120", 3, False, True) + put(200, 2, "+2,", 3, False, True) + put(209, 3, "14,918.03", 3, True))
cells = cams_summary.assign_summary_cells(extract.Line(1, 0, line), dated)
assert (cells["NAVDate"], cells["NAV"], cells["MarketValue"]) == ("31-03-2025", "74.3120", "+2,14,918.03"), cells
# A blank cost beside a name ending "1" drawn in the same text: the "1" alone is read as the cost.
line = put(0, 0, "91234567", 3, True) + put(93, 1, "FF-Fund Series 1", 3, False)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "1"
# An atom that only contributes whitespace to the scheme doesn't count as part of its text.
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False) + put(125, 2, " ", 3, False) + put(171, 2, "600", 3, False)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "600"
# An amount drawn on its own, or a cell with a sign, comma or decimal point, is outside this rule.
line = put(0, 0, "91234567", 3, True) + put(75, 1, "FF-Fund", 3, False) + put(171, 2, "500", 3, True)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "500"
for amount in ("+500", "1,000", "1,00,000.00"):
    line = put(0, 0, "91234567", 3, False) + put(75, 0, "FF-Fund", 3, False) + put(177 - 3 * len(amount), 0, amount, 3, False)
    assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == amount
# Such a row with a cost printed without paise can't be told from a name's number, so it's warned about.
line = put(0, 0, "91234567", 3, False) + put(75, 0, "FF-Fund", 3, False) + put(171, 0, "500", 3, False)
assert cams_summary.assign_summary_cells(extract.Line(1, 0, line), columns)["Cost"] == "500"
for field in ("MarketValue", "NAV", "Balance"):
    named = put(0, 0, "91234567", 3, False) + put(75, 0, "FF-Fund", 3, False)
    columns_for_field = [*columns[:-1], cams_summary.Column(field, 180, 180, "right")]
    # Other fields warn only about the split amount, not the whole number drawn in the name's atom.
    for amount, chars in [("500", put(171, 0, "500", 3, False)), ("20.00", put(165, 1, "2", 3, True) + put(168, 2, "0.00", 3, True))]:
        assert cams_summary.assign_summary_cells(extract.Line(1, 0, named + chars), columns_for_field)[field] == amount
list(cas_parse._joined_amounts)
`).toJs();
  assert.deepEqual(warnings, [
    "summary Cost 11,00,000.00 (printed as 1 + 1,00,000.00) may be two numbers; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 12,34,567.00 (printed as 1 + 2,34,567.00) may be two numbers; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 2,34,567.00 (following 1) may be missing leading digits; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 2,34,567.00 (following 1) may be missing leading digits; line ISIN none, folio 91234567, scheme code FFT",
    "summary Cost 2,34,567.00 (following 1) may be missing leading digits; line ISIN none, folio 91234567, scheme code FFS",
    "summary Cost 2,34,567.00 (following 1) may be missing leading digits; line ISIN none, folio 91234567, scheme code FFM",
    "summary Cost 21,00,000.00 (printed as 2 + 1,00,000.00) may be two numbers; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 1,10,000.00 (printed as 1, + 10,000.00) may be two numbers; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 1,250.00 (printed as 1, + 250.00) may be two numbers; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 1,2,50,000.00 (printed as 1, + 2,50,000.00) may be two numbers; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 1 (drawn in the scheme name's text) may be part of the name; line ISIN none, folio 91234567, scheme code FF",
    "summary Cost 500 (drawn in the scheme name's text) may be part of the name; line ISIN none, folio 91234567, scheme code FF",
    ...["MarketValue", "NAV", "Balance"].map((field) => `summary ${field} 20.00 (printed as 2 + 0.00) may be two numbers; line ISIN none, folio 91234567, scheme code FF`),
  ]);
});

test("the bundled wheels meet each other's requirements", async () => {
  // A runtime of its own: packaging, loaded for this check, would hide a missing import above.
  const { py, check } = await loadChecks();
  await py.loadPackage("packaging", { messageCallback: () => {} });
  const bundled = runtime.wheels.map((wheel) => wheel.split("-")[0]);
  assert.deepEqual(check.unmet_requirements(bundled, Object.keys(UNBUNDLED)).toJs(), []);
});

test("THIRD_PARTY_NOTICES.md names the bundled versions", async () => {
  const notices = await readFile("THIRD_PARTY_NOTICES.md", "utf8");
  const lock = JSON.parse(await readFile("assets/runtime/pyodide-lock.json", "utf8"));
  const emscripten = lock.info.platform.replace(/^emscripten_/, "").replaceAll("_", ".");
  for (const expected of [
    `the Pyodide ${runtime.pyodide} runtime`,
    `CPython interpreter and standard library | ${lock.info.python} |`,
    `Emscripten JS runtime and C system libraries | ${emscripten} |`,
  ]) {
    assert.ok(notices.includes(expected), `THIRD_PARTY_NOTICES.md doesn't mention "${expected}"`);
  }
});

// A wheel's file names and version.json files (pypdfium2_raw/ has PDFium's).
// Leave directory entries out so a licence directory needs files under it.
function readWheel(bytes: Uint8Array) {
  const names: string[] = [];
  const files = unzipSync(bytes, {
    filter: ({ name }) => !name.endsWith("/") && names.push(name) > 0 && name.endsWith("/version.json"),
  });
  return { names, files };
}

test("wheel file names leave out directory entries", () => {
  const directory = "demo-1.dist-info/licenses/BUILD_LICENSES/";
  const license = `${directory}LICENSE`;
  const version = "pypdfium2_raw/version.json";
  for (const [entries, expected] of [
    [[directory], []],
    [[license], [license]],
    [[directory, license], [license]],
  ]) {
    const wheel = readWheel(zipSync({
      ...Object.fromEntries(entries.map((name) => [name, new Uint8Array()])),
      [version]: Buffer.from("{}"),
    }));
    assert.deepEqual(wheel.names, [...expected, version]);
    assert.deepEqual(Object.keys(wheel.files), [version]);
    assert.deepEqual(JSON.parse(strFromU8(wheel.files[version])), {});
  }
});

// What in THIRD_PARTY_NOTICES.md's "Python wheels" table doesn't match the bundled wheels: a
// wheel without a row, a Version cell, PDFium's version, or a "Full text" path that isn't in the
// row's wheel (or, under licenses/, in this repository). A "same wheel" row is the wheel above it.
async function wheelNoticeProblems(notices: string) {
  const problems: string[] = [];
  const lines = notices.split("\n").map((line) => line.trim());
  const start = lines.indexOf("## Python wheels");
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  const rows = start < 0 ? [] : lines.slice(start + 1, end < 0 ? undefined : end)
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) => line.split("|").slice(1).map((cell) => cell.trim()));
  const rowed = new Set<string>();
  let wheel: { file: string; names: string[]; files: Record<string, Uint8Array> } | undefined;
  let pdfium = false;
  for (const [component, version, , fullText = "", , shipsIn = ""] of rows) {
    const file = shipsIn.match(/^wheel `([^`]+)`$/)?.[1];
    if (file) {
      wheel = runtime.wheels.includes(file)
        ? { file, ...readWheel(await readFile(join("assets/runtime", file))) } : undefined;
      if (!wheel) {
        problems.push(`${component}: ${file} isn't bundled`);
        continue;
      }
      rowed.add(file);
      const expected = file.split("-")[1];
      if (version !== expected) problems.push(`${component}: Version is "${version}", ${file} is ${expected}`);
    } else if (!shipsIn.startsWith("same wheel") || !wheel) {
      problems.push(`${component}: ships in "${shipsIn}", which isn't a bundled wheel`);
      continue;
    }
    if (component.startsWith("PDFium ")) {
      pdfium = true;
      const json = wheel.files["pypdfium2_raw/version.json"];
      const v = json && JSON.parse(strFromU8(json));
      const expected = v ? `PDFium ${v.major}.${v.minor}.${v.build}.${v.patch}` : "in pypdfium2_raw/version.json";
      if (version !== expected) problems.push(`PDFium: Version is "${version}", ${wheel.file} has ${expected}`);
    }
    const paths = [...fullText.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    if (!paths.length) problems.push(`${component}: "Full text" names no file`);
    for (const path of paths) {
      if (path.startsWith("licenses/")) {
        if (!existsSync(path)) problems.push(`${component}: ${path} doesn't exist`);
      } else if (!wheel.names.some((name) => (path.endsWith("/") ? name.startsWith(path) : name === path))) {
        problems.push(`${component}: ${path} isn't in ${wheel.file}`);
      }
    }
  }
  for (const file of runtime.wheels) {
    if (!rowed.has(file)) problems.push(`${file}: no row ships it`);
  }
  if (!pdfium && runtime.wheels.some((file) => file.startsWith("pypdfium2-"))) {
    problems.push("PDFium: no row");
  }
  return problems;
}

test("THIRD_PARTY_NOTICES.md's wheel rows match the bundled wheels", async () => {
  const notices = await readFile("THIRD_PARTY_NOTICES.md", "utf8");
  assert.deepEqual(await wheelNoticeProblems(notices), []);
  assert.deepEqual(await wheelNoticeProblems(notices.replaceAll("| ", "|")), []);
  // A row left stale in one cell, or missing, fails.
  const oldDistInfo = (text: string) => text.replace(/-[^-/`]+\.dist-info\//, "-0.dist-info/");
  for (const [row, cell, edit] of [
    ["PDFium ", 1, () => "PDFium 156.0.8076.0"],
    ["PDFium ", 3, oldDistInfo],
    ["casparser", 1, () => "0"],
    ["casparser", 3, oldDistInfo],
    ["Rust crates ", 3, (text) => text.replace("licenses/", "licenses/0-")],
    ["casparser", null],
  ] satisfies ([string, number, (text: string) => string] | [string, null])[]) {
    const lines = notices.split("\n");
    const i = lines.findIndex((line) => line.split("|")[1]?.trim().startsWith(row));
    const cells = lines[i].split("|").slice(1);
    if (edit) cells[cell!] = edit(cells[cell!]);
    const changed = edit ? `|${cells.join("|")}` : "(removed)";
    lines.splice(i, 1, ...(edit ? [changed] : []));
    const problems = await wheelNoticeProblems(lines.join("\n"));
    assert.equal(problems.length, 1, `${changed}\n${problems.join("\n")}`);
  }
});
