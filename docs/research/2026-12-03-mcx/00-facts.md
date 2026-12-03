# 00 — MCX facts encoded in code (batch M2: calendars and the time model)

**Date:** 3 Dec 2026 · **Branch:** `feat/v2-mcx-m2` · **Fact sources:** `docs/research/2026-11-28-algo/09-mcx.md` (source IDs `[M#]` are its §14) and, for Angel's square-off and the devolvement days, `02-angel-tradingview-mcx.md` in this folder (cited as "02 §…").

**Scope:** MCX only. NSE's commodity segment (`NCO` in the scrip master, with 18 underlyings named like MCX's) is out of scope; every master filter requires `exch_seg === "MCX"`.

This file lists every MCX fact that batch M2 puts into code, with its source, whether it is verified, and how to override it. The code is:
- `src/util/mcxCalendar.ts`: the MCX calendar (sessions, holidays, the DST close, devolvement days);
- `src/util/segmentTimes.ts`: the per-segment times (Angel's cut-off, our square-off and last entry, order blocks, DAY-order lapse, the union view, `tradingDateOf`).

**Verified** means a primary source was read (an MCX circular or page, Angel's own policy, or Angel's scrip master). **N** means inferred, projected, derived by us, or read only from a secondary source. Every N item is data that can be overridden without a code change, or it is the safe side of an unknown.

## 1. Sessions and the US-DST close

| # | Fact | Value in code | Source | Verified | Override |
|---|---|---|---|---|---|
| S1 | Non-agri open | `MCX_OPEN` = 09:00 | MCX/TRD/550/2026, MCX/TRD/068/2026 [M10][M11]; Master Circular §1.1 [M12] | Y | none (constant) |
| S2 | No pre-open auction; 08:45–09:00 is a cancel-only "special session" | Outside the session (not an order block) | Master Circular §1.4 [M12] | Y | none |
| S3 | One continuous non-agri session 09:00 → close; the 17:00 split matters only on holidays | One session per day | MCX holidays page [M9] | Y | none |
| S4 | Close in US summer time | `MCX_US_SUMMER_CLOSE` = 23:30 | [M10][M11] | Y | `MCX_CLOSE_SWITCHES` |
| S5 | Close in US winter time | `MCX_US_WINTER_CLOSE` = 23:55 | [M10] | Y | `MCX_CLOSE_SWITCHES` |
| S6 | 1 Jan – 8 Mar 2026 closed at 23:55 | Switch `2026-01-01` → 23:55 | Inferred: the summer timetable began 9 Mar 2026 [M11]; the 2025–26 winter circular was not read | **N** | `MCX_CLOSE_SWITCHES` |
| S7 | 23:30 from Mon 9 Mar 2026 | Switch `2026-03-09` → 23:30 | MCX/TRD/068/2026 [M11] | Y | `MCX_CLOSE_SWITCHES` |
| S8 | 23:55 from Mon 2 Nov 2026 to Fri 12 Mar 2027 | Switch `2026-11-02` → 23:55 | MCX/TRD/550/2026 [M10] | Y | `MCX_CLOSE_SWITCHES` |
| S9 | 23:30 from Mon 15 Mar 2027 | Switch `2027-03-15` → 23:30 | Inferred from the US DST start, Sun 14 Mar 2027 [M25], which is statutory (15 U.S.C. §260a; 04-calendar-2027 C3, pinned by a unit test); MCX's circular is not out (U11) | **N** | `MCX_CLOSE_SWITCHES=2027-03-15=23:30` once the circular is out |
| S10 | 23:55 from Mon 8 Nov 2027 | Switch `2027-11-08` → 23:55 | Projected from the pattern (US DST ends Sun 7 Nov 2027, statutory; 04-calendar-2027 C3) [M25] | **N** | `MCX_CLOSE_SWITCHES` |
| S11 | MCX switches on the Monday after the US clock change | How S6–S10 were dated | [M10][M11] | Y | n/a |
| S12 | No session crosses midnight (the latest close is 23:55) | Asserted on all data; tested for every date Jan 2026 – Jan 2028 | [M10] | Y | enforced |
| S13 | Data horizon | 31 Dec of the year of the last switch (2027-12-31). Past it, and before 1 Jan 2026, MCX is **closed** (no data, so no trading on a guess) | Design (03 §3.3: "a missing year fails loudly") | n/a | a `MCX_CLOSE_SWITCHES` entry in a later year extends it |
| S14 | Select agri (cotton, cotton oil, kapas) 09:00–21:00; other agri (mentha, cardamom, sun oil…) 09:00–17:00; no DST shift | `MCX_AGRI_SESSIONS` (data only; agri is out of scope) | [M10][M11]; mentha spec [M17] | Y | none |
| S15 | Agri sessions on holiday halves | Derived: evening-only → 17:00–21:00 (select agri), none (other agri); morning-only → to 17:00 | Derived by us | **N** | none (not traded) |
| S16 | Muhurat, Sun 8 Nov 2026, 14:20–15:30 | `MCX_SPECIAL_SESSIONS`, read-only by default | MCX/TRD/590/2026 via a secondary source [M31] | **N** | constructor option `specialSessions` |

## 2. Holidays (2026)

Each entry closes the morning half (09:00–17:00), the evening half (17:00–close) or both. Source: the MCX Trading Holidays page (circular MCX/TRD/636/2025), as on 2 Dec 2026 [M9].

| Date | Holiday | Morning | Evening | Session in code | NSE that day | Verified |
|---|---|---|---|---|---|---|
| Thu 1 Jan | New Year Day | open | **closed** | 09:00–17:00 (`morning_only`) | trading | Y |
| Thu 15 Jan | Maharashtra municipal elections | closed | open | 17:00–close | holiday | **N** (MCX/TRD/017/2026 via secondary sources only [M31], U19) |
| Mon 26 Jan | Republic Day | closed | closed | closed | holiday | Y |
| Tue 3 Mar | Holi | closed | open | 17:00–23:55 | holiday | Y |
| Thu 26 Mar | Shri Ram Navmi | closed | open | 17:00–23:30 | holiday | Y |
| Tue 31 Mar | Shri Mahavir Jayanti | closed | open | 17:00–23:30 | holiday | Y |
| Fri 3 Apr | Good Friday | closed | closed | closed | holiday | Y |
| Tue 14 Apr | Dr Ambedkar Jayanti | closed | open | 17:00–23:30 | holiday | Y |
| Fri 1 May | Maharashtra Day | closed | open | 17:00–23:30 | holiday | Y |
| Thu 28 May | Bakri Id | closed | open | 17:00–23:30 | holiday | Y |
| Fri 26 Jun | Moharram | closed | open | 17:00–23:30 | holiday | Y |
| Mon 14 Sep | Ganesh Chaturthi | closed | open | 17:00–23:30 | holiday | Y |
| Fri 2 Oct | Mahatma Gandhi Jayanti | closed | closed | closed | holiday | Y |
| Tue 20 Oct | Dassera | closed | open | 17:00–23:30 | holiday | Y |
| Tue 10 Nov | Diwali-Balipratipada | closed | open | 17:00–23:55 | holiday | Y |
| Tue 24 Nov | Guru Nanak Jayanti | closed | open | 17:00–23:55 | holiday | Y |
| Fri 25 Dec | Christmas | closed | closed | closed | holiday | Y |

| # | Fact | Value in code | Source | Verified | Override |
|---|---|---|---|---|---|
| H1 | The evening opens at 17:00 on a morning-closed holiday | `MCX_SESSION_SPLIT` = 17:00 (per-entry `eveningOpen`) | [M9] | Y | `MCX_HOLIDAYS=DATE:E@HH:MM` |
| H2 | New Year closes the evening: the session ends 17:00 | per-entry `morningClose` default 17:00 | [M9] | Y | `MCX_HOLIDAYS=DATE:M` |
| H3 | The list is complete through 31 Dec 2026; MCX's 2027 list is not published (expected mid-December; re-checked 3 Dec 2026, 04-calendar-2027 C1–C2) | `MCX_CALENDAR_COMPLETE_UNTIL` = 2026-12-31 | [M9][M31] (U12) | Y | `MCX_HOLIDAYS` + `MCX_CALENDAR_COMPLETE_UNTIL` |
| H4 | An MCX holiday on an NSE trading day | 1 Jan 2026 (evening closed) is the only one in 2026; every full MCX closure is also an NSE holiday | [M9] vs the NSE list | Y | n/a |

## 3. Angel's cut-off, our times, order blocks, lapse

| # | Fact | Value in code | Source | Verified | Override |
|---|---|---|---|---|---|
| A1 | Angel squares off MCX intraday 15 min before the close: 23:15 (summer), 23:40 (winter) | `ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN` = 15 | Angel Risk Management Policy [M3] | Y | none (constant) |
| A2 | On an MCX option-devolvement day, Angel squares off **all** commodity intraday positions 45 min before the close: 22:45 / 23:10 | `ANGEL_MCX_DEVOLVEMENT_SQUAREOFF_BEFORE_CLOSE_MIN` = 45 | [M3] | Y | none (constant) |
| A3 | Devolvement days are the scrip master's MCX `OPTFUT` and `OPTIDX` expiry dates | `devolvementFromMaster(rows, asOf)`; a later batch calls it after each scrip refresh and passes the result to `setMcxDevolvementFromMaster` | Angel policy [M3], 02 §1.9 | Y (rule) | n/a |
| A3a | Static fallback, Dec 2026 – Feb 2027: 16, 23, 28, 29, **30**, 31 Dec; 15, 21, 25, 29 Jan; 17, 19, 26 Feb | `MCX_DEVOLVEMENT_DAY_LIST` (date, underlyings, verified, source) | The 3 Dec 2026 master [M1], 02 §1.9. `devolvementFromMaster` over `data/scripmaster.json` reproduces it exactly | Y, except 30 Dec | `MCX_DEVOLVEMENT_DAYS` (merge) |
| A3b | Wed 30 Dec 2026: only MCXBULLDEX **index** options expire | Listed, so it gets the 45-min cut-off; `verified: false` | 02 §1.9. Whether Angel counts index-option expiries is unverified (09 U5; Angel question) | **N** | none needed (safe side) |
| A4 | The static list is complete from 3 Dec 2026 to **29 Jan 2027**: GOLDM's last listed option expiry; its next one is not in the master yet | `MCX_DEVOLVEMENT_KNOWN_FROM` / `_UNTIL`. A derived list is complete up to the earliest last-listed expiry among the EXPECTED underlyings (the static list's ∪ the previous derivation's); if any has no future option row (a partial master), nothing is proven (knownUntil = asOf − 1) and `missing` lists it for a P1 | [M1] | Y | only the master hook (`setMcxDevolvementFromMaster`) extends it; an env day never does |
| A5 | Outside the known range, a day is **assumed** a devolvement day (e.g. 30 Jan – 28 Feb 2027 until the master hook runs, except the listed days, which are "yes") | `devolvement(date)` = "assumed" → the 45-min cut-off | Design: every unknown gives the early cut-off (09 §12.2) | n/a | the master hook |
| A6 | Angel's cut-off on a morning-only day (New Year): close − 15 = 16:45 | Derived from A1 | Derived; Angel's "Currency & Commodity Agro 16:45" line is for agri, not this case | **N** | none |
| A7 | MCX has no order-entry block: SmartAPI's 15:15–15:20 block comes from NSE cash's closing auction | `orderBlocks("MCX_FUT")` = [] (NSE_EQ and NSE_FUT keep [15:15, 15:20)) | SmartAPI docs [M2], 09 §5.3 | Y | none |
| A8 | After Angel's cut-off no fresh intraday order is accepted | MCX `squareOffDeadline` = the cut-off | [M3] | Y | none |
| A9 | DAY orders lapse at the MCX close (DAY is the only validity; IOC refused) | `dayOrderLapse("MCX_FUT")` = the day's close; "00:00" on a closed day | [M2]; how Angel reports a lapse is unverified (as on NFO) | Y (time) / N (report) | none |
| A10 | Proposed: first entry = open + 15 min (09:15; 17:15 on evening-only days) | `DEFAULT_MCX_EOD_OFFSETS.entryStartAfterOpenMin` = 15 | 09 §12.2 recommendation **(T)** | trader's call | settings (M5/M8) |
| A11 | Proposed: last entry = cut-off − 70 min (22:30 winter, 22:05 summer on a normal day) | `lastEntryBeforeCutoffMin` = 70 | 09 §12.2 **(T)** | trader's call | settings (M5/M8) |
| A12 | Proposed: our square-off = cut-off − 40 min (23:00 winter, 22:35 summer on a normal day; 22:30 / 22:05 on a devolvement day) | `squareOffBeforeCutoffMin` = 40 | 09 §12.2 **(T)**. 09 proposed one fixed time 10 min before the earliest cut-off; an offset from the per-date cut-off gives the same times on normal days and 30 min earlier on devolvement days | trader's call | settings (M5/M8) |
| A13 | Backstop: the validator refuses a square-off offset under 30 + ceil((margin + 1) / 60) min (32 at the default 60 s), so a devolvement day we failed to detect (Angel 30 min earlier) still sees our square-off before Angel's. The resolved square-off is never after `latestSquareOff`; a negative or non-numeric offset falls back to the default | `MCX_UNDETECTED_DEVOLVEMENT_MIN` = 30; `validateSegmentEod` | Derived from A1, A2 | n/a | none |

## 4. Summary

| | Count | Items |
|---|---|---|
| Verified (primary source) | 38 | S1–S5, S7, S8, S11, S12, S14; 16 holiday dates; H1–H4; A1, A2, A3, A4, A7, A8; the dates in A3a (all but 30 Dec) and the lapse time in A9 |
| Not verified | 9 | S6 (Jan–Mar 2026 close), S9 (Mar 2027 switch), S10 (Nov 2027 switch), S15 (agri on holiday halves), S16 (Muhurat), 15 Jan 2026 holiday, A3b (30 Dec: index options only), A6 (morning-only cut-off), A9 (how a lapse is reported) |
| Design choices (no fact) | 4 | S13 (fail-closed past the data), A5 (assume devolvement when unknown), A10–A12 (proposed offsets; the trader decides), A13 (the offset backstop) |

How the unverified items can fail:
- **S9 and S10** are dated switches that an `MCX_CLOSE_SWITCHES` entry corrects, and `coverageWarning` flags the close data (verified only to 14 Mar 2027) 30 days ahead.
  - If the March 2027 switch comes later than 15 Mar, we square off 25 minutes early on the days between, which is safe.
  - If the November 2027 switch comes later than 8 Nov, we would compute a cut-off 25 minutes too late on those days. The proposed 40-minute offset still absorbs it; an offset under 25 minutes would not.
- **A3b and A5** fall on the early side.
- **S6, S15, S16 and 15 Jan 2026** are in the past or not traded. **A6** applies once a year (New Year).

## 5. Overrides (environment; merged on top of the built-in data)

| Variable | Format | Effect |
|---|---|---|
| `MCX_HOLIDAYS` | comma list: `YYYY-MM-DD` (closed) · `YYYY-MM-DD:E` (evening only, from 17:00) · `YYYY-MM-DD:E@HH:MM` (evening from HH:MM, after 09:00) · `YYYY-MM-DD:M` (morning only, to 17:00) | Adds holidays; an entry replaces a built-in entry of the same date. One that reopens a half MCX's list closes (e.g. `2026-12-25:E`) is applied but raises a config issue |
| `MCX_CALENDAR_COMPLETE_UNTIL` | `YYYY-MM-DD` (later than 2026-12-31, not past the data horizon) | Declares how far the merged holiday list is complete; never touches devolvement coverage |
| `MCX_CLOSE_SWITCHES` | comma list: `YYYY-MM-DD=HH:MM` | The non-agri close from that date; treated as verified (taken from a circular); a switch in a later year extends the data horizon to that year's end. An entry more than a year past the last built-in switch (8 Nov 2027) is refused |
| `MCX_DEVOLVEMENT_DAYS` | comma list: `YYYY-MM-DD` | Adds devolvement days ("yes") only; never extends the known range |

Malformed entries are ignored. So are well-formed entries that would break a day's sessions, such as an evening opening after the close, and the widening entries refused above. Both kinds are listed in `McxCalendar.configIssues` and never thrown. `coverageWarning(today)` names the first dataset to run out: `holidays`, `close_switches` or `devolvement_days`. As of 3 Dec 2026 it is the holiday list: 28 days left. M7a's daily checks page it as P2 `mcx_calendar_coverage_low` from 15 days ahead (from 16 Dec 2026), enabled or not; see `04-calendar-2027.md` §3.

**Yearly and monthly upkeep:**
1. MCX's 2027 holiday circular (mid-December): set `MCX_HOLIDAYS` and `MCX_CALENDAR_COMPLETE_UNTIL=2027-12-31` (the exact steps: `04-calendar-2027.md` §4).
2. The March 2027 timetable circular (expected February): set `MCX_CLOSE_SWITCHES=2027-03-15=23:30`, or the date it gives.
3. Devolvement days: none, once a later batch calls `setMcxDevolvementFromMaster(devolvementFromMaster(rows, today))` after each scrip refresh. Until then, every day after 29 Jan 2027 that is not listed gets the early cut-off, which is safe. Adding a day to `MCX_DEVOLVEMENT_DAYS` makes that day a devolvement day but makes no other day known.
