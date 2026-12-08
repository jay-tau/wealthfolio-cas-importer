# Stands in for the casparser-isin package, whose ISIN database is too big to ship in an add-on.
# casparser then keeps each scheme's printed ISIN and leaves its AMFI code empty.


class _Db:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def isin_lookup(self, *args, **kwargs):
        raise ValueError("no ISIN database in the add-on")

    def direct_isin_lookup(self, isin):
        return [{"isin": isin, "amfi_code": None, "type": None}] if isin else []

    def batch_isin_lookup(self, isins):
        return {}

    # casparser 1.5.0 looks up a CDSL fund line printed without an ISIN, whose scheme code the
    # statement's scheme list doesn't give one for, by its scheme code and name. It reads ValueError
    # as no match and leaves the line out; the add-on's account totals check (#338) then flags it.
    def run_query(self, sql, params=None):
        raise ValueError("no ISIN database in the add-on")

    # Only casparser's capital gains report asks for this; the add-on doesn't use it.
    def nav_lookup(self, isin):
        return None


class MFISINDb(_Db):
    pass


class ISINDb(_Db):
    pass
