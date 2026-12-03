# MCX calendar 2027: holidays, US-DST close switches, coverage

Checked on **Thu 3 Dec 2026**. Branch `feat/v2-mcx-cal27`. Code: `src/util/mcxCalendar.ts` (data), `src/execution/mcxChecks.ts` (the daily P2).
The M2 facts this note extends are in `00-facts.md` (S8–S10, H3) and `../2026-11-28-algo/09-mcx.md` (M9–M11, M25, U11, U12).

## 1. Status

| Item | Status on 3 Dec 2026 | Encoded |
|---|---|---|
| MCX 2027 trading holidays | **Not published.** Last year's list came out as MCX/TRD/636/2025 on 15 Dec 2025, so expect it around mid-December 2026. | Nothing. No holiday was guessed. `MCX_CALENDAR_COMPLETE_UNTIL` stays `2026-12-31`. |
| NSE 2027 trading holidays (for comparison) | Not published. | n/a. NSE coverage has its own P1, `calendar_coverage_low`. |
| US DST 2027 | Fixed by US law: starts **Sun 14 Mar 2027**, ends **Sun 7 Nov 2027**. | Already in `MCX_CLOSE_SWITCHES` since M2: `2027-03-15 → 23:30` and `2027-11-08 → 23:55`, both `verified: false`. This batch ties them to the statute with a unit test and cites the statute. |
| MCX's own 2027 timing circulars | Not issued. Only the end of winter hours, **Fri 12 Mar 2027**, is set by a circular (MCX/TRD/550/2026). | The 2027 rows stay unverified. Verified close data runs to **14 Mar 2027**. |

**Effect:** the engine refuses an MCX entry on any date the calendar does not cover (`mcxDayTimes().covered`). With no 2027 holiday list, MCX takes **no new entries from Fri 1 Jan 2027** until that list is added. This fails closed, so it is safe. Section 4 lists the exact steps.

## 2. Facts and sources

Every page below was fetched on 3 Dec 2026 through the crawl4ai fetch core (`scripts/lib/web_fetch.py` / `fetch_urls.py`) or the Bright Data SERP (`bd_search.py`).

| # | Fact | Source (URL, document date) | Primary? | Verified |
|---|---|---|---|---|
| C1 | MCX's Trading Holidays page lists only the **2026** holidays: 16 rows from 1 Jan 2026 (New Year: morning open, evening closed) to 25 Dec 2026 (Christmas: closed). There is no 2027 row and no year selector. Session text: "Morning Session 9:00am – 5:00pm; Evening Session 5:00pm – 11:30/11:55pm". The page's market data is "As on 02 Dec 2026". | https://www.mcxindia.com/market-operations/trading-surveillance/trading-holidays (OK-200, 110 KB) | Yes (MCX) | Y |
| C2 | MCX's circular list, newest first, goes up to **circular 688 of 2 Dec 2026**. None of the circulars from 674 to 688 (30 Nov – 2 Dec 2026) is about 2027 holidays or trading hours. | https://www.mcxindia.com/circulars/all-circulars and https://www.mcxindia.com/circulars | Yes (MCX) | Y |
| C2a | A web search for the 2027 list finds only 2026 lists: Groww, AlgoTest, MCX's own page and broker blogs. Queries: "MCX trading holidays 2027 circular", "MCX holiday list 2027", "mcxindia.com circular trading holidays calendar year 2027". | Bright Data SERP, `gl=in` | No (search) | n/a |
| C2b | NSE's holidays page has no 2027 entry. | https://www.nseindia.com/resources/exchange-communication-holidays (redirects to nseindia.in) | Yes (NSE) | Y |
| C3 | US DST rule: it starts at 02:00 on the **second Sunday of March** and ends at 02:00 on the **first Sunday of November**. This is 15 U.S.C. §260a(a), as amended by Pub. L. 109–58 (2005, in force from 2007). For 2027 that gives **Sun 14 Mar** and **Sun 7 Nov**. NIST states the same rule (page updated 9 Feb 2026), and timeanddate.com lists 14 Mar / 7 Nov 2027. The unit test computes both dates from the rule. | https://www.law.cornell.edu/uscode/text/15/260a ; https://www.nist.gov/pml/time-and-frequency-division/popular-links/daylight-saving-time-dst ; https://www.timeanddate.com/time/change/usa?year=2027 | Yes (statute) | Y |
| C4 | MCX/TRD/550/2026 (29 Sep 2026), "Revision in Trading Hours": from **2 Nov 2026 to 12 Mar 2027, both days inclusive**, non-agri trades 09:00–23:55, select agri 09:00–21:00 and other agri 09:00–17:00. I re-read it from the broker mirror. Two guessed mcxindia.com paths, `…/2026/september/circular-550-2026.pdf` and `circular---550---2026.pdf`, returned 404. | https://bigul.co/assets/Revision-in-Trading-Hours.pdf | Yes (mirror of MCX's circular) | Y |
| C5 | MCX's pattern is to switch the close on the **Monday after** the US change. In 2026 the US change on 8 Mar was followed by MCX on Mon 9 Mar (MCX/TRD/068/2026), and the US change on 1 Nov by MCX on Mon 2 Nov (MCX/TRD/550/2026). For 2027 that pattern gives **Mon 15 Mar → 23:30** and **Mon 8 Nov → 23:55**. C4 supports 15 Mar, since winter hours end Fri 12 Mar. | C3 + C4 + 09-mcx.md M11 | Inferred | **N**, until MCX's circulars come out (Feb 2027 and Sep–Oct 2027) |

Not checked: whether US law on clock changes will change before Nov 2027. The statute text above is the one in force when it was read. If the law changes, one dated row in `MCX_CLOSE_SWITCHES` changes with it (the env override works too).

## 3. What this batch encodes, and the warning

- **Holidays:** none added. `MCX_HOLIDAY_LIST` still ends at Christmas 2026, and `MCX_CALENDAR_COMPLETE_UNTIL = "2026-12-31"`.
- **DST:** the two 2027 rows were already present. A new unit test (`tests/unit/mcxCalendar.test.ts`, "every US-DST switch from Mar 2026 on is the Monday after the statutory US clock change") derives each US Sunday from the C3 rule. It then checks that every DST row from March 2026 on falls on the Monday after, with the matching close. The 2027 rows now cite "15 U.S.C. §260a" and this note, and stay `verified: false`.
- **Paging, checked by reading the code before this batch:**
  - Nothing paged on MCX coverage. `McxCalendar.coverageWarning` was not called anywhere in `src/`.
  - The existing `calendar_coverage_low` P1 (`squareOff.ts coverage()`, `/health`, the digest line) reads only the **NSE** calendar.
  - M7a's `McxDailyChecks` checked review dates, missing devolvement rows and config issues, but not coverage.
  - M3a's resolver only adds a buffer day past `completeUntil`.
- **New: P2 `mcx_calendar_coverage_low`** (`McxDailyChecks`, step `coverage`):
  - **When:** from `MCX_COVERAGE_WARN_DAYS` = **15** days before the last covered day, and on every day after it. It pages once per IST day, and an audit marker stops a restart from paging it again.
  - **Payload:** `completeUntil`, `daysLeft`, `limitedBy` (`holidays` | `close_switches` | `devolvement_days`), `mcxEnabled`, a `why` and a `fix`. The fix names the env entries to set. For the close switches it names the exact inferred switch, e.g. `MCX_CLOSE_SWITCHES=2027-03-15=23:30`.
  - **Raised whether MCX is on or not.** Production has MCX off, and the list has to be in before MCX is turned on.
  - **Datasets checked:** the holiday list and the verified closes, plus the devolvement range **only while MCX is on**. That range is extended only by the scrip-master hook, which runs only with MCX on. Counting it with MCX off would page every day about something no one can add.
  - **Delivery:** P2s are never sent on their own. They appear in the 15:45 Telegram digest and in the dashboard's Activity log, with the trader label "MCX calendar running out".
  - **In production (MCX off), as the data stands:** the P2 starts **Wed 16 Dec 2026** and repeats daily until the 2027 holidays are added. Once they are, the next limit is the close switch (verified to 14 Mar 2027), so the P2 returns from **27 Feb 2027** until the March circular is entered. With MCX on and only the static devolvement list, it would start on **14 Jan 2027** (the list runs to 29 Jan) unless the master hook has extended it.

## 4. When MCX publishes the 2027 list: the exact steps

1. **Read the circular.** Title: "Trading Holidays for the Calendar Year 2027", MCX/TRD/…/2026. Also read the Trading Holidays page. For every **weekday** holiday, note the date and the state of the morning half (09:00–17:00) and the evening half (17:00–close). Weekend holidays need no entry. Watch for New Year (Fri 1 Jan 2027): in 2026 MCX ran the morning only, but 2027 may differ.
2. **Same day, no deploy.** Set these in the production `.env` and restart:
   - `MCX_HOLIDAYS=` a comma list with one entry per weekday holiday:
     - `YYYY-MM-DD` when both halves are closed;
     - `YYYY-MM-DD:E` when the morning is closed and the evening opens at 17:00 (most MCX holidays);
     - `YYYY-MM-DD:E@HH:MM` when the evening opens at another time;
     - `YYYY-MM-DD:M` when the morning is open and the evening closed.
   - `MCX_CALENDAR_COMPLETE_UNTIL=2027-12-31`. This is allowed: it does not pass the data horizon, which is 2027-12-31 because of the 8 Nov 2027 row.
   - Then check:
     - no `mcx_calendar_config_ignored` / `mcx_calendar_config_issue` page appears the next day;
     - `mcx_calendar_coverage_low` stops, or now names `close_switches`;
     - `mcxCalendar().holidaysCompleteUntil === "2027-12-31"`.
3. **Code follow-up (TDD).**
   - Add the 2027 rows to `MCX_HOLIDAY_LIST`, with the circular number and date as `source`.
   - Set `MCX_CALENDAR_COMPLETE_UNTIL = "2027-12-31"`.
   - Add a 2027 test like the "2026 holidays" one: count, fully closed, evening-only and morning-only days.
   - Update `00-facts.md` §2 (H3) and this note.
   - After the deploy, remove the env entries so the env and the code cannot drift apart.
4. **NSE**, separately: add NSE's 2027 list to `NSE_HOLIDAYS` + `NSE_CALENDAR_COMPLETE_UNTIL`. Its P1 `calendar_coverage_low` has paged since 1 Dec 2026 (30 days ahead), unless `.env` already extends it.
5. **Feb 2027:** MCX's summer-hours circular. Set `MCX_CLOSE_SWITCHES=2027-03-15=23:30`, or the date and time it gives. Then in code, mark the row `verified: true` with the circular as source.
6. **Sep–Oct 2027:** the winter-hours circular. Do the same for `2027-11-08=23:55`. A 2028 row would extend the data horizon; the env accepts it only up to one year past the last built-in switch.
