# יציאות — Israel Rail & Light Rail departures (iPhone PWA)

A single-screen, Hebrew/RTL, dark dashboard showing the next 60 minutes of departures for five fixed groups.
Static files only (no build step, no dependencies): **~33 KB total**, hosted on GitHub Pages.

| # | Mode | From → To | Source |
|---|------|-----------|--------|
| 1 | Israel Railways | Bnei Brak (4100 / GTFS 17040) → Rosh HaAyin North (8800 / 17094) | GTFS timetable; live API when reachable |
| 2 | Israel Railways | Rosh HaAyin North (8800 / 17094) → Petah Tikva Kiryat Arye (4170 / 17042) | same |
| 3 | Israel Railways | Petah Tikva Kiryat Arye (4170 / 17042) → Rosh HaAyin North (8800 / 17094) | same |
| 4 | Red Line R2/R3 | Kiryat Arye (stop 36307) → Ben Gurion, Bnei Brak (stop 20717) | GTFS via Open Bus Stride — **scheduled** |
| 5 | Red Line R2/R3 | Ben Gurion (20717) → Kiryat Arye (36307) | same — **scheduled** |

## Deploy

1. Create a GitHub repo and push this folder to `main`.
2. Repo → **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The workflow in `.github/workflows/deploy.yml` publishes `site/` on every push to `main`
   (it stamps the commit SHA into `sw.js` so installed copies update).
4. On the iPhone: open `https://<user>.github.io/<repo>/` in Safari → Share → **Add to Home Screen**.

All paths are relative, so the repo sub-path works as is.

## Research findings (December 2026)

### Israel Railways — `https://rail-api.rail.co.il`
- No official public API. The website itself calls an Azure API-Management endpoint with a
  subscription key that is shipped in rail.co.il's frontend bundle. Open-source clients
  (Better Rail, `israel-rail-api` on PyPI, `israel-rail-mcp`) use the same key.
- Endpoint used: `POST /rjpa/api/v1/timetable/searchTrainForMobile` with
  `{methodName:"searchTrainLuzForDateTime", fromStation, toStation, date, hour, systemType:"1", scheduleType:"ByDeparture", languageId}`.
  Fallback: legacy `GET /rjpa/api/v1/timetable/searchTrainLuzForDateTime`.
- Returns the whole service day. Platform: `originPlatform`. Since December 2026 the live delay is in
  `etaDiffTimes[].difMin` (per station) instead of `trainPosition.calcDiffMinutes`; the app reads both.
  Trains with no delay entry are treated as **schedule only** (no "live" badge).
- Cancellations: the public response has no reliable cancellation field. The app shows "בוטל" only when an
  explicit flag (`isCancelled`, or `cancelled` on the boarding stop) is present — it never guesses.
- A Cloudflare WAF sits in front of it (a request without a User-Agent gets an HTML challenge; browsers always send one).
- **Confirmed on the deployed site (2026-12-18): the live API refuses cross-origin calls (CORS).**
  The app therefore shows the official GTFS timetable for the train sections (via Open Bus Stride, same as
  the light rail), re-probes the live API every 5 minutes, and switches to live data automatically if it ever
  becomes reachable (or a relay is configured).
  Rail GTFS: rides are matched by joining the origin and destination stop calls on `gtfs_ride_id` and requiring
  origin `stop_sequence` < destination `stop_sequence` (trains on this line run e.g. Herzliya ↔ Be'er Sheva via
  Rosh HaAyin, so route names don't reveal direction). The chip shows the terminus city.
- (Previously:) **Not verified: CORS for a `github.io` origin.** The calls from this sandbox were blocked, so the
  browser-side behaviour could not be tested. If the API refuses cross-origin calls, the three rail sections
  show "אין גישה לשרת מהדפדפן (CORS / רשת)" — no invented data. A relay can then be plugged in without
  redeploying: open the app once with `?railProxy=https://your-relay/?url=` (saved on the device).
- If the key rotates: open the app once with `?railKey=NEWKEY`.

### Light rail (Red Line, operator Tevel, MOT operator_ref 22)
- Real-time **ETA** feed: the Ministry of Transport SIRI API requires a registered key **and** an
  allow-listed server IP — impossible from a browser/GitHub Pages.
- **Open Bus Stride API** (Hasadna, free, no key, `allow_origins='*'` in its source) exposes the daily GTFS:
  `GET /gtfs_ride_stops/list?gtfs_stop__code=…&arrival_time_from=…&arrival_time_to=…`.
  Verified on 2026-12-18: R3 = line_refs 34449/34450 (`קרית אריה<->אליפלט`), R2 = 34446 (`הקוממיות<->קרית אריה`),
  R1 (Petah Tikva Central) also stops at Ben Gurion and is filtered out. Direction is taken from the route's
  long name, so line_ref changes don't break it.
- Stride also stores SIRI vehicle positions, but they arrive **~5–6 minutes late** — too old for honest
  departure predictions, so they are not used. Light-rail times are labelled "לפי לוח זמנים".
- Scheduled data is re-downloaded every 2 minutes (it doesn't change faster); countdowns tick every second locally.

## Behaviour
- Refresh cycle every 10 s (rail: 3 requests; light rail: re-download when due). No overlapping requests;
  15 s timeout; 429 → 60 s back-off; polling pauses when the app is in the background and refreshes instantly on return.
- Last good data is kept in `localStorage` and shown immediately on launch; sections older than 45 s (rail)
  are dimmed and tagged "שמור · לפני X".
- Tags per section: **זמן אמת** (live delay data present), **לפי לוח זמנים** (schedule), **שמור** (stale), **שגיאה**.
- Service worker: cache-first app shell for instant start and offline launch; API calls are never cached by the SW.
- All times in Asia/Jerusalem.

## Layout
Each section grows in proportion to its number of departure rows, so every row on screen has the same height.
Tested in Chrome at 390×763 (iPhone 13 installed), 390×664 (iPhone 13 Safari tab), 430×839 and 375×548:
no page scroll in any of them.
