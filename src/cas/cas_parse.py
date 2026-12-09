# What the add-on's Worker calls: casparser's JSON for the PDF's bytes (a JS Uint8Array).
import io
import re
from itertools import groupby

from casparser import read_cas_pdf
from casparser.parsers import cams_summary, cdsl, extract
from casparser.parsers.utils import cas2json


_resolve_missing_isin = cdsl._resolve_missing_mf_isin
_cluster_into_lines = extract._cluster_into_lines
_glyph_runs = cams_summary._glyph_runs
_assign_summary_cells = cams_summary.assign_summary_cells

# A single decimal as printed plain or with Indian or western digit grouping.
_PRINTED_NUMBER = re.compile(r"(?:\d+|\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+")
_AMOUNT_CELL = re.compile(r"[\d,.]+")
_WHOLE_NUMBER = re.compile(r"[0-9]+")

# Distinct warnings, in statement order.
_joined_amounts = {}


def _atom(char):
    return getattr(char, "_text_atom", None)


def _signed_number_text(text):
    # Numbers with signs or brackets, such as "+1," or "74.3120+2,", but also a name's "2026-1,".
    return all(char in cams_summary.NUMBER_GLYPHS or char.isspace() or char in "+-()" for char in text)


def _resolve_from_matching_folio(name, folio, scheme_meta):
    # casparser 1.5.0 can pick a different fund's ISIN when its scheme code and name look alike.
    # Drop this patch once casparser ships a change for codereverser/casparser#169.
    code, scheme_name = cdsl._split_scheme_code(name or "")
    meta = scheme_meta.get(code, {})
    if (
        not folio
        or meta.get("folio") != folio
        or meta.get("scheme_name", "").casefold().split() != scheme_name.casefold().split()
    ):
        scheme_meta = {}
    return _resolve_missing_isin(name, folio, scheme_meta)


# The next three patches keep a summary scheme name's trailing digits out of the cost beside it, and
# warn where they can't tell them apart. Drop them once casparser ships a change for
# codereverser/casparser#170.
def _mark_number_glyphs(atoms, page_num):
    atoms = list(atoms)
    for index, atom in enumerate(atoms):
        numeric_atom = all(char.text in cams_summary.NUMBER_GLYPHS or char.text.isspace() for char in atom.chars)
        signed_atom = _signed_number_text("".join(char.text for char in atom.chars))
        # Every glyph, so a sign or other text left in the scheme's cell marks its atom too.
        for char in atom.chars:
            char._text_atom = index
            char._numeric_atom = numeric_atom
            char._signed_atom = signed_atom
    return _cluster_into_lines(atoms, page_num)


def _separate_number_runs(chars):
    # A list, as casparser's _glyph_runs returns.
    return list(_number_runs(chars))


def _number_runs(chars):
    for run in _glyph_runs(chars):
        # Keep fragments of one printed amount together. A text atom ending in digits or two
        # adjacent amounts can otherwise be swept whole into the column where the run ends.
        if len(run) == 1 or (
            all(getattr(char, "_numeric_atom", False) for char in run)
            and _PRINTED_NUMBER.fullmatch("".join(char.text for char in run))
        ):
            yield run
        else:
            yield from (list(group) for _, group in groupby(run, key=_atom))


def _two_numbers(parts):
    # A scheme name's trailing "1" drawn beside a cost of 1,00,000.00 looks just like a wide cost
    # drawn in two pieces: a cell of pieces that also read as two numbers gets a warning.
    return any(
        _PRINTED_NUMBER.fullmatch("".join(parts[:index])) and _PRINTED_NUMBER.fullmatch("".join(parts[index:]))
        for index in range(1, len(parts))
    )


def _assign_and_note(line, columns):
    cells = _assign_summary_cells(line, columns)
    # Use the same row and ISIN cells as casparser. Totals and scheme-name fragments aren't holdings.
    folio_cell = cells.get("Folio", "")
    folio = cams_summary.FOLIO_CELL_RE.match(folio_cell)
    scheme = cells.get("Scheme", "")
    if not folio or not cams_summary.SCHEME_LOOKS_LIKE_DATA.match(scheme):
        return cells
    isin = cams_summary.ISIN_CELL_RE.search(cells.get("ISIN", "")) or cams_summary.ISIN_CELL_RE.search(folio_cell)
    code = cams_summary.SCHEME_CELL_RE.match(scheme)
    ranges = cams_summary._summary_column_ranges(columns)

    def column_at(char):
        mid = (char.x0 + char.x1) / 2
        return next((col for col, lo, hi in ranges if lo <= mid < hi), None)

    # Each glyph's cell, as casparser assigns them: a run ending in a right-aligned column goes
    # there whole, and other glyphs by their own position.
    amount_fields = ("Cost", "MarketValue", "NAV", "Balance")
    in_cell = {}
    # Text atoms with a glyph in the scheme's cell: a name that runs into the cost.
    in_scheme = set()
    for run in _number_runs(line.chars):
        last = column_at(run[-1])
        for char in run:
            col = last if last is not None and last.alignment == "right" else column_at(char)
            if col is not None:
                in_cell.setdefault(col.label, []).append(char)
            if col is not None and col.label == "Scheme" and not char.text.isspace():
                in_scheme.add(_atom(char))
    in_scheme.discard(None)
    for field in amount_fields:
        # casparser joins a cell's glyphs with its own word gap, which can be wider than the
        # line's, so the whole cell is checked, not each run.
        amount = cells.get(field, "").lstrip("+")
        glyphs = sorted(
            (char for char in in_cell.get(field, []) if char.text in cams_summary.NUMBER_GLYPHS),
            key=lambda char: char.x0,
        )
        groups = [list(group) for _, group in groupby(glyphs, key=_atom)]
        parts = ["".join(char.text for char in group) for group in groups]
        line_ids = (
            f"line ISIN {isin.group(1) if isin else 'none'}, folio {folio.group(1).strip()}, "
            f"scheme code {code.group(1).strip() if code else ''}"
        )
        # A blank cost beside a scheme name ending in a number, such as "Series 1", reads the number
        # as the cost. A printed cost has paise, so a whole number drawn with the scheme's text gets a
        # warning. A row drawn as one piece of text with costs printed without paise gets it too.
        if (
            field == "Cost"
            and parts == [amount]
            and _WHOLE_NUMBER.fullmatch(amount)
            and _atom(groups[0][0]) in in_scheme
        ):
            _joined_amounts[f"summary {field} {amount} (drawn in the scheme name's text) may be part of the name; {line_ids}"] = None
            continue
        if len(parts) < 2 or not _AMOUNT_CELL.fullmatch(amount) or "".join(parts) != amount:
            continue
        # Digits from text other than a number, such as a fund's name, are never part of a printed
        # amount. Signs and brackets count as a number's unless their text reaches the scheme's cell.
        # Pieces of printed numbers can be one amount or two.
        named = any(
            _atom(group[0]) is not None
            and not getattr(group[0], "_numeric_atom", False)
            and (not getattr(group[0], "_signed_atom", False) or _atom(group[0]) in in_scheme)
            for group in groups
        )
        if named or _two_numbers(parts):
            _joined_amounts[f"summary {field} {amount} (printed as {' + '.join(parts)}) may be two numbers; {line_ids}"] = None
    return cells


cdsl._resolve_missing_mf_isin = _resolve_from_matching_folio
extract._cluster_into_lines = _mark_number_glyphs
cams_summary._glyph_runs = _separate_number_runs
cams_summary.assign_summary_cells = _assign_and_note


def parse(pdf, password):
    _joined_amounts.clear()
    data = read_cas_pdf(io.BytesIO(pdf.to_bytes()), password, output="dict")
    if _joined_amounts:
        data.parse_warnings = [*data.parse_warnings, *_joined_amounts]
    return cas2json(data)
