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

# Possible joins on the row being assigned, and distinct warnings in statement order.
_possible_joins = []
_joined_amounts = {}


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
        for char in atom.chars:
            if char.text in cams_summary.NUMBER_GLYPHS:
                char._text_atom = index
                char._numeric_atom = numeric_atom
    return _cluster_into_lines(atoms, page_num)


def _separate_number_runs(chars):
    # A list, as casparser's _glyph_runs returns.
    return list(_number_runs(chars))


def _number_runs(chars):
    for run in _glyph_runs(chars):
        groups = [list(group) for _, group in groupby(run, key=lambda char: getattr(char, "_text_atom", None))]
        # Keep fragments of one printed amount together. A text atom ending in digits or two
        # adjacent amounts can otherwise be swept whole into the column where the run ends.
        if len(run) == 1 or (
            all(getattr(char, "_numeric_atom", False) for char in run)
            and _PRINTED_NUMBER.fullmatch("".join(char.text for char in run))
        ):
            runs = [run]
        else:
            runs = groups
        # Glyphs of several text atoms can still end up in one cell, whole or split.
        if len(groups) > 1:
            _possible_joins.append((runs, groups))
        yield from runs


def _two_numbers(parts):
    # A scheme name's trailing "1" drawn beside a cost of 1,00,000.00 looks just like a wide cost
    # drawn in two pieces: a cell of pieces that also read as two numbers gets a warning.
    return any(
        _PRINTED_NUMBER.fullmatch("".join(parts[:index])) and _PRINTED_NUMBER.fullmatch("".join(parts[index:]))
        for index in range(1, len(parts))
    )


def _assign_and_note(line, columns):
    _possible_joins.clear()
    cells = _assign_summary_cells(line, columns)
    if not _possible_joins:
        return cells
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

    for runs, groups in _possible_joins:
        # Each glyph's cell, as casparser assigns them: a run ending in a right-aligned column goes
        # there whole, and other glyphs by their own position.
        cell_of = {}
        for run in runs:
            last = column_at(run[-1])
            for char in run:
                col = last if last is not None and last.alignment == "right" else column_at(char)
                cell_of[id(char)] = col.label if col is not None else None
        for field in ("Cost", "MarketValue", "NAV", "Balance"):
            parts = ["".join(char.text for char in group if cell_of[id(char)] == field) for group in groups]
            parts = [part for part in parts if part]
            amount = "".join(parts)
            if len(parts) > 1 and cells.get(field, "").lstrip("+") == amount and _two_numbers(parts):
                warning = (
                    f"summary amount {amount} (printed as {' + '.join(parts)}) may be two numbers; "
                    f"line ISIN {isin.group(1) if isin else 'none'}, folio {folio.group(1).strip()}, "
                    f"scheme code {code.group(1).strip() if code else ''}"
                )
                _joined_amounts[warning] = None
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
