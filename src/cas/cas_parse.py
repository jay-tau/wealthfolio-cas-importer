# What the add-on's Worker calls: casparser's JSON for the PDF's bytes (a JS Uint8Array).
import io
import re
from itertools import groupby

from casparser import read_cas_pdf
from casparser.parsers import cams_summary, cdsl, extract


_resolve_missing_isin = cdsl._resolve_missing_mf_isin
_cluster_into_lines = extract._cluster_into_lines
_glyph_runs = cams_summary._glyph_runs

# A single decimal as printed plain or with Indian or western digit grouping.
_PRINTED_NUMBER = re.compile(r"(?:\d+|\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+")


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


# The next two patches keep a summary scheme name's trailing digits out of the cost beside it.
# Drop them once casparser ships a change for codereverser/casparser#170.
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
        # Keep fragments of one printed amount together. A text atom ending in digits or two
        # adjacent amounts can otherwise be swept whole into the column where the run ends.
        if len(run) == 1 or (
            all(getattr(char, "_numeric_atom", False) for char in run)
            and _PRINTED_NUMBER.fullmatch("".join(char.text for char in run))
        ):
            yield run
            continue
        for _, group in groupby(run, key=lambda char: getattr(char, "_text_atom", None)):
            yield list(group)


cdsl._resolve_missing_mf_isin = _resolve_from_matching_folio
extract._cluster_into_lines = _mark_number_glyphs
cams_summary._glyph_runs = _separate_number_runs


def parse(pdf, password):
    return read_cas_pdf(io.BytesIO(pdf.to_bytes()), password, output="json")
