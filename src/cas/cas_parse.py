# What the add-on's Worker calls: casparser's JSON for the PDF's bytes (a JS Uint8Array).
import io
import re
from itertools import groupby

from casparser import read_cas_pdf
from casparser.parsers import _cells, cams_summary, extract
from casparser.parsers.utils import cas2json


_cluster_into_lines = extract._cluster_into_lines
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
    return all(char in _cells.NUMBER_GLYPHS or char.isspace() or char in "+-()" for char in text)


def _mark_number_glyphs(atoms, page_num):
    # Keep PDF text operation boundaries for the summary warning scan after line clustering.
    atoms = list(atoms)
    for index, atom in enumerate(atoms):
        numeric_atom = all(char.text in _cells.NUMBER_GLYPHS or char.text.isspace() for char in atom.chars)
        signed_atom = _signed_number_text("".join(char.text for char in atom.chars))
        # Every glyph, so a sign or other text left in the scheme's cell marks its atom too.
        for char in atom.chars:
            char._text_atom = index
            char._numeric_atom = numeric_atom
            char._signed_atom = signed_atom
    return _cluster_into_lines(atoms, page_num)


def _two_numbers(parts):
    # A scheme name's trailing "1" drawn beside a cost of 1,00,000.00 looks just like a wide cost
    # drawn in two pieces: a cell of pieces that also read as two numbers gets a warning.
    return any(
        _PRINTED_NUMBER.fullmatch("".join(parts[:index])) and _PRINTED_NUMBER.fullmatch("".join(parts[index:]))
        for index in range(1, len(parts))
    )


def _clipped_prefix(chars, amount, amount_atom):
    # Work back by text operation: the last piece may belong to the figure even when a preceding
    # digit belongs to the scheme name. A sign drawn with the piece is outside the digit run.
    prefix = ""
    for atom, group in groupby(reversed(chars), key=_atom):
        glyphs = list(group)
        # A mixed text operation can draw part of the figure as well as a name or label.
        if not getattr(glyphs[0], "_signed_atom", False) and (atom is None or atom != amount_atom):
            break
        prefix = "".join(char.text for char in reversed(glyphs)) + prefix
        if _PRINTED_NUMBER.fullmatch(prefix + amount):
            return prefix
    return None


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
        return next(((col, lo) for col, lo, hi in ranges if lo <= mid < hi), (None, 0))

    # Follow _cells.place_cells for the glyphs behind the rendered cells. A wide number can reach
    # left of its column, and _number_start decides which leading glyphs travel with it.
    amount_fields = ("Cost", "MarketValue", "NAV", "Balance")
    in_cell = {}
    leading = {}
    # Text atoms with a glyph in the scheme's cell: a name that runs into the cost.
    in_scheme = set()
    runs = _cells._glyph_runs(line.chars)
    gap = _cells._word_gap(line.chars) if line.chars else 0
    for index, run in enumerate(runs):
        if _cells._opens_bracketed_number(runs, index, gap):
            number = runs[index + 1]
            col, lo = column_at(number[-1])
            if col is not None and col.alignment == "right" and _cells._number_start(number, lo) == 0:
                continue  # This bracket follows its number out of the scheme cell.
        col, lo = column_at(run[-1])
        if col is not None and col.alignment == "right":
            start = _cells._number_start(run, lo)
            if start:
                leading[id(run[start])] = run[:start]
            in_cell.setdefault(col.label, []).extend(run[start:])
            run = run[:start]
        for char in run:
            col, _ = column_at(char)
            if col is not None:
                in_cell.setdefault(col.label, []).append(char)
                if col.label == "Scheme" and not char.text.isspace():
                    in_scheme.add(_atom(char))
    in_scheme.discard(None)
    line_ids = (
        f"line ISIN {isin.group(1) if isin else 'none'}, folio {folio.group(1).strip()}, "
        f"scheme code {code.group(1).strip() if code else ''}"
    )
    for field in amount_fields:
        # casparser joins a cell's glyphs with its own word gap, which can be wider than the
        # line's, so the whole cell is checked, not each run.
        amount = cells.get(field, "")
        glyphs = sorted(
            (char for char in in_cell.get(field, []) if char.text in _cells.NUMBER_GLYPHS),
            key=lambda char: char.x0,
        )
        groups = [list(group) for _, group in groupby(glyphs, key=_atom)]
        parts = ["".join(char.text for char in group) for group in groups]
        clipped = leading.get(id(glyphs[0])) if glyphs else None
        if clipped and "".join(parts) == amount:
            prefix = _clipped_prefix(clipped, amount, _atom(glyphs[0]))
            if prefix:
                _joined_amounts[f"summary {field} {amount} (following {prefix}) may be missing leading digits; {line_ids}"] = None
                continue
        # shortcut: a whole number drawn in the scheme name's text can be the name's last number beside
        # a blank cost, or a cost printed without paise in a row drawn as one piece of text. Both warn.
        if (
            field == "Cost"
            and parts == [amount]
            and _WHOLE_NUMBER.fullmatch(amount)
            and _atom(groups[0][0]) in in_scheme
        ):
            _joined_amounts[f"summary Cost {amount} (drawn in the scheme name's text) may be part of the name; {line_ids}"] = None
            continue
        amount = amount.lstrip("+")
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


extract._cluster_into_lines = _mark_number_glyphs
cams_summary.assign_summary_cells = _assign_and_note


def parse(pdf, password):
    _joined_amounts.clear()
    data = read_cas_pdf(io.BytesIO(pdf.to_bytes()), password, output="dict")
    if _joined_amounts:
        data.parse_warnings = [*data.parse_warnings, *_joined_amounts]
    return cas2json(data)
