"""Derive indicative execution limits when no exchange limits were supplied."""
import pandas as pd

from repositories.clickhouse import board_for_code


PRICE_LIMIT_COLUMNS = ("limit_up_price", "limit_down_price", "price_limit_status")


def add_price_limits(panel: pd.DataFrame) -> pd.DataFrame:
    upper, lower, status = PRICE_LIMIT_COLUMNS
    for column in (upper, lower):
        panel[column] = pd.to_numeric(panel[column], errors="coerce") if column in panel else float("nan")
    if status not in panel:
        panel[status] = "missing"
    panel[status] = panel[status].astype("string").fillna("missing")
    unlimited = panel[status].eq("unlimited")
    actual = ~unlimited & panel[lower].gt(0) & panel[upper].ge(panel[lower]) & panel[upper].lt(float("inf"))
    panel.loc[actual & ~panel[status].eq("estimated"), status] = "limited"
    panel.loc[unlimited, [upper, lower]] = float("nan")
    if not {"ycp", "ListedDate"} <= set(panel.columns):
        return panel

    dates = pd.to_datetime(panel["date"])
    listed = pd.to_datetime(panel["ListedDate"], errors="coerce").dt.normalize()
    boards = panel["code"].map({code: board_for_code(code) for code in panel["code"].unique()})
    main = boards.isin(["沪市主板", "深市主板"])
    growth = boards.eq("创业板")
    star = boards.eq("科创板")
    beijing = boards.eq("北交所") & dates.ge("2021-11-15")
    rate = pd.Series(float("nan"), index=panel.index)
    rate.loc[main & dates.ge("1996-12-16")] = 10
    rate.loc[growth] = 10
    rate.loc[star | (growth & dates.ge("2020-08-24"))] = 20
    rate.loc[beijing] = 30

    # Count sessions from the listing day only when the snapshot spans that day.
    calendar = pd.DatetimeIndex(dates.dropna().unique()).sort_values()
    sessions = calendar.searchsorted(dates) - calendar.searchsorted(listed)
    listing_observed = listed.isin(calendar)
    age = (dates - listed).dt.days
    five_days = (main & listed.ge("2023-04-10")) | (growth & listed.ge("2020-08-24")) | star
    ipo_no_limit = (five_days & listing_observed & (sessions >= 0) & (sessions < 5)) | (beijing & age.eq(0))
    missing = ~(actual | unlimited)
    panel.loc[missing & ipo_no_limit, [upper, lower]] = float("nan")
    panel.loc[missing & ipo_no_limit, status] = "unlimited"

    # If an IPO is near the left edge, do not guess which session it is.
    regular = age.ge(30) | (listing_observed & (sessions >= 5))
    cents = (pd.to_numeric(panel["ycp"], errors="coerce") * 100).round()
    estimate = missing & ~ipo_no_limit & regular & rate.notna() & cents.gt(0) & cents.lt(float("inf"))
    base, pct = cents[estimate], rate[estimate]
    # Reference prices have two decimals; integer cents give half-up rounding.
    panel.loc[estimate, upper] = (((base * (100 + pct) + 50) // 100).clip(lower=base + 1)) / 100
    panel.loc[estimate, lower] = (((base * (100 - pct) + 50) // 100).clip(lower=1, upper=(base - 1).clip(lower=1))) / 100
    panel.loc[estimate, status] = "estimated"
    return panel
