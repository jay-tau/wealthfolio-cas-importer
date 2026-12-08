# What the add-on's Worker calls: casparser's JSON for the PDF's bytes (a JS Uint8Array).
import io
from itertools import groupby

from casparser import read_cas_pdf
from casparser.parsers import cams_summary, cdsl, extract


_resolve_missing_isin = cdsl._resolve_missing_mf_isin
_cluster_into_lines = extract._cluster_into_lines
_glyph_runs = cams_summary._glyph_runs


def _resolve_from_matching_folio(name, folio, scheme_meta):
    # casparser 1.5.0 can pick a different fund's ISIN when its scheme code and name look alike.
    code, scheme_name = cdsl._split_scheme_code(name or "")
    meta = scheme_meta.get(code, {})
    if (
        not folio
        or meta.get("folio") != folio
        or meta.get("scheme_name", "").casefold().split() != scheme_name.casefold().split()
    ):
        scheme_meta = {}
    return _resolve_missing_isin(name, folio, scheme_meta)


def _mark_number_glyphs(atoms, page_num):
    for index, atom in enumerate(atoms):
        for char in atom.chars:
            if char.text in cams_summary.NUMBER_GLYPHS:
                char._text_atom = index
    return _cluster_into_lines(atoms, page_num)


def _separate_number_runs(chars):
    # Keep separate PDF text operations from moving neighboring digits into the cost column.
    for run in _glyph_runs(chars):
        for _, group in groupby(run, key=lambda char: getattr(char, "_text_atom", None)):
            yield list(group)


cdsl._resolve_missing_mf_isin = _resolve_from_matching_folio
extract._cluster_into_lines = _mark_number_glyphs
cams_summary._glyph_runs = _separate_number_runs


def parse(pdf, password):
    return read_cas_pdf(io.BytesIO(pdf.to_bytes()), password, output="json")
