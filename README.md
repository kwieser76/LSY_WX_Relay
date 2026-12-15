# LSY WX Relay

A small scheduled job that fetches **public weather model and forecast data for the coming seven days**,
**today's North Atlantic track message** and **the observed weather of the current week so far** (US
convective SIGMETs, US storm reports, satellite lightning over Europe and the Middle East, US radar storm
hours; and, over at least the last three days, the North Atlantic tracks of each day, the GFS jet stream at
FL300/340/390 with tropopause, max-wind and freezing level, the US weather traffic restrictions, the SIGWX of
each day and the model-derived contrail classes of each day) and publishes it as one compact JSON file. A
weather map uses that file for an explicit "refresh" button, so the map can show newer data than it was
built with.

> **Not for operational use.** This is model and forecast data, reformatted and partly derived by this
> relay. It is not a flight-planning, dispatch or pilot-briefing product and not an official
> meteorological service. For operations use the approved sources (WAFC charts via SADIS/WIFS, SIGMETs,
> national meteorological services). Model-derived layers are labelled as such; days 4–7 are low confidence.
> The observed weather is sampled and reduced (hours per 0.5° cell), and the track message is a copy for
> orientation only.

## How it works

```
GitHub Actions, 04:30, 10:30, 16:30 and 22:30 UTC, a backup slot 71 min after each (and on demand);
  a scheduled run, or one started from outside through the API, goes ahead only when no latest.json was
  published since the latest main slot; started by hand with "force" ticked it always runs
  branch "data" ──► cache/ (hours already read this week)
  relay.js ── public sources (list below) ──► out/latest.json + out/cache/ ── privacy check ──►
  branch "data": one commit holding latest.json and cache/, force-pushed each run
  https://raw.githubusercontent.com/kwieser76/LSY_WX_Relay/data/latest.json
```

- `main` holds the code: `relay.js`, the fetchers and decoders in `scripts/` (Node 20, no
  dependencies), `config.json`, `privacy-check.js` and the workflow `.github/workflows/wx-relay.yml`.
- `data` holds `latest.json` and `cache/lightning-<week>.json`, `cache/mrms-<week>.json`, `cache/gfs.json`,
  `cache/faa.json`, `cache/sigwx.json`, `cache/surface.json`, `cache/contrails.json`. Every run replaces the branch with a single new commit, so the repository does not grow
  and the URL always points at the newest file. The caches hold what earlier runs already read: the
  lightning frames and radar hours of the current ISO week (reduced to 0.5° cells), the reduced GFS analyses
  of the last days, and per FAA advisory (keyed by day and advisory number) the cause, period and airport
  position it gave, the SIGWX charts of the last days (official and model-derived) and the contrail classes
  of the last days. A run downloads only
  what is new; the week caches are dropped when the week changes, `gfs.json`, `faa.json`, `sigwx.json` and
  `contrails.json` keep the days of the current window only, and a missing or broken cache only
  means that run starts fresh.
- A run that fails completely (every source failed, or the privacy check found something) publishes
  nothing; the previous `latest.json` stays. A single source that fails becomes `null` in the file, with
  the reason in `status`.
- Every request carries the User-Agent `LSY-WX-Relay/1.0 (+https://github.com/kwieser76/LSY_WX_Relay)`.
  A server that answers HTTP 403 or 429 is not asked again in that run, and not in the runs of the next
  24 hours either: the refusal is kept in `cache/blocked.json` on the `data` branch (host, status, time), and
  the run shows as failed while such an entry is in force. Delete the entry to ask again earlier. Hosts are
  paced as their operators ask (NOMADS: one request a second; AWC: well under 100 a minute).
- GitHub may start scheduled runs late, and disables scheduled workflows in public repositories after
  60 days without repository activity; re-enable it in the Actions tab if that happens.

## The file: `latest.json` (schema `lsy-wx-relay/1`)

| Field | Content |
|---|---|
| `schema` | `"lsy-wx-relay/1"` |
| `generatedAt` | when the run started (UTC) |
| `relayRun` | `{ id, url }` of the GitHub Actions run |
| `window` | `{ from, to }`: the 7 forecast days, today (UTC) to today + 6 |
| `parts.wxoutlook` | GFS jets and flight levels (tropopause, max wind, freezing level), convective potential (GFS and ECMWF), GFS vs ECMWF by day, SPC day 1–8 outlook areas, NHC/CPHC and JTWC tropical cyclones, WPC/CPC hazards, SWPC space weather |
| `parts.sigwx` | official WAFS SIGWX (FL100–600) of the newest run: the 12Z charts up to T+48 |
| `parts.sigwxModel` | model-derived SIGWX from GFS for the 7 days: jets and tropopause; CAT potential and CB to +72 h |
| `parts.contrails` | model-derived contrail potential from GFS temperature and humidity for the 7 days: per 2° cell and flight level (FL300/340/390) the class 0 none, 1 short-lived contrail possible, 2 persistent contrail possible (Schmidt-Appleman criterion for a typical turbofan plus relative humidity over ice at or above 95 %); classes to +72 h, later days carry dates only. Not an official product |
| `parts.gefscat` | ensemble CAT probability, days 3–7: the share of the 31 GEFS members whose Ellrod index shows CAT potential |
| `parts.dust` | dust optical depth classes from GEFS-Aerosols, 5 days |
| `parts.nat` | today's North Atlantic track message: `{ fetchedAt, page, sets }`, one set per direction with its tracks (route, entry, latitude at 30/40/50W), TMI, split and remarks |
| `parts.since` | the observed weather of the current ISO week, Monday 00Z to the run: `{ window {from, to, asOf, week}, wxreview, lightning, mrms, nat, gfs, faa, sigwx, surface, contrails }` (each null when it failed; `nat`, `gfs`, `faa`, `sigwx` and `contrails` have a window of their own, see below) |
| `parts.since.wxreview` | US convective SIGMETs (counts, and a 1° grid over North America of how often a cell lay inside one at the 3-hourly sample moments) and SPC storm reports (per day and as points). Nothing else: no international SIGMETs, no pilot reports, no airport observations |
| `parts.since.lightning` | EUMETSAT MTG Lightning Imager: per day and 0.5° cell the hours whose sampled frame (one 5-minute frame per hour) showed lightning, Europe/North Atlantic and the Middle East |
| `parts.since.mrms` | NOAA MRMS: per day and 0.5° cell the hours with radar reflectivity ≥ 40 dBZ, and the day's radar-estimated hail, US |
| `parts.since.nat` | the North Atlantic tracks of every day of its window, both directions, with entry and exit points |
| `parts.since.gfs` | GFS 00Z analyses of every day of its window: jet at 300, 250 and 200 hPa (FL300/340/390), tropopause, max-wind and freezing level, three map frames |
| `parts.since.faa` | FAA Command Center weather restrictions per day and ARTCC; airports with weather programs as positions (no codes, no names) |
| `parts.since.sigwx` | SIGWX of every day of its window at 12Z: the official WAFS chart and the model-derived picture from the GFS 12Z analysis |
| `parts.since.surface` | surface weather of every day of its window, valid 12Z, from the GFS 06Z run +6 h: `grid` (2°), `frzGrid` (4°) and `days[]` with `p {lines[], centres[]}` (isobars every 4 hPa as flat `[lat*10, lon*10, …]`, highs and lows), `vis`, `gust`, `snow` (RLE classes per cell) and `frz` (RLE, FL = v*10); for North America also `fr[]`, the fronts of the NOAA Weather Prediction Center analysis nearest 12Z (`t` C cold, W warm, S stationary, O occluded, T trough). A model field, not an observation; the fronts are an official analysis. Cache `cache/surface.json`. Added 2026-12-15, schema unchanged |
| `parts.since.contrails` | the contrail classes of every day of its window from the GFS 12Z analysis, the same cells, levels and classes as `parts.contrails` |
| `status.<part>` | `{ ok, error?, seconds, requests, megabytes, hosts }`; the since sub-parts as `status["since.lightning"]` etc., with `cache { reused, fetched }` |
| `attribution` | the credit lines below; show them with the data |
| `disclaimer` | the "not for operational use" text |

Each part keeps its own model run, issue and valid times, label, attribution and notes. Grids are
base64 or run-length encoded as described inside each part. There are no airport-specific values in this
file.

### The last days: `since.nat`, `since.gfs`, `since.faa`, `since.sigwx`, `since.contrails` (added 2026-10-12, 2026-10-13 and 2026-10-21, schema unchanged)

A reader that knows only the parts above ignores these five; the schema name stays `lsy-wx-relay/1`.

- **Window.** Each of the five has `window { from, to, week, asOf, weekFrom, beforeWeek }`: `to` is the
  run's day, `weekFrom` the Monday of the ISO week (= `since.window.from`), `from` the Monday or `to − 2`,
  whichever is earlier, so the window never holds fewer than three days. `beforeWeek` lists the dates before
  the Monday (Monday: Saturday and Sunday; Tuesday: Sunday; otherwise `[]`). Dates are UTC.
- **`since.nat`** `{ configured, coordsEncoding, source { repo, branch, page, faa, capture }, days, missingDays,
  notes }`. `days[]`: `{ date, eastbound?, westbound? }`, only days with a set; the date is the UTC date the
  set's validity starts (eastbound Gander set 01–08Z, westbound Shanwick set 11:30–19Z). A set: `{ icao,
  from, to, tmi, north, south, splits[], remarks[], capturedAt, tracks[] }`; a track: `{ letter, route,
  coords, entry, exit, lat30 }`, `coords` = `"lat,lon lat,lon …"` (south and west negative), `entry` / `exit`
  = the named points before the first and after the last coordinate. `missingDays[]`: `{ date, missing:
  ['eastbound' | 'westbound'] }`.
- **`since.gfs`** `{ model, jetLevels: ['300', '250', '200'], jet, levels, archiveDays, notes }` (three levels since
  2026-10-13; before: 250 hPa only). `jet` and `levels` have the shape of the weekly review's GFS layers: `jet { res, lat0,
  lon0, nlat, nlon, encoding: 'base64-uint8', levels: ['300', '250', '200'], byLevel { 300, 200 } (each { days, max } on
  the same grid), days [{ date, valid, kt }], max [{ date, kt, lat, lon }], missing, areas { na,
  me } }`, knots at grid point `lat0 + j·res`, `lon0 + i·res` = byte `j·nlon + i` of `kt`; `levels { …same
  grid, days [{ date, valid, trop, maxw, frz }], ranges, label, method, areas { na, me } }`, flight level =
  byte × 5, 0 = missing, `frz` 1 = at or near the surface. Top level = Europe/North Atlantic (25–75N, 80W–40E),
  `areas.na` 14–72N 170W–50W, `areas.me` 4–46N 14E–82E, all 2°. A day whose 00Z analysis is not out yet
  (before about 04Z) is missing and named in `notes`.
- **`since.faa`** `{ source, licence, attribution, positions, ids, oconus, canada, canadaNote, days, airports,
  weather, notes }`. `days[]`: `{ date, complete, programs, centers, totals }`; `centers` per ARTCC id
  (`ZNY` …): `{ wx, programs, gs, gdp, afp, reroutes, swap, closure, rerouteHours?, unverified? }` = the
  restrictions the Command Center issued for weather; `programs` = weather ground stops and delay programs
  (airport-days); `complete: false` for today and for a day whose advisory pages are not all read yet.
  `airports[]`: `{ lat, lon, artcc, wxDays, hours, days { date: { gs, gdp, afp, wx: true, hours } } }`, the
  airports with a weather program, by position only. `weather.days[]`: `{ date, programs }`. Canada: no
  public data (not the same as no restrictions).
- **`since.sigwx`** (added 2026-10-13, same window) `{ official, model, notes }`, each half null when it
  failed. `official` = `{ label, attribution, disclaimer, issuer, issuerNote, pages, choice, areas, boxes, days,
  missing, notes }`, `days[]` one chart per day valid 12Z in the shape of `parts.sigwx.ahead[]` (`{ date, run,
  valid, lead, features, counts, score }`): the 06Z run +6 h where it is out, else 00Z +12 h, the previous day's
  18Z +18 h or 12Z +24 h. A stand-in for today or yesterday is asked for again on the next run. `model` = `{ label,
  disclaimer, attribution, model, res, encoding, cat, past, areas { na, atl, me }, missing, notes }`, the frames
  in the shape of `parts.sigwxModel.areas` with `kind: 'analysis'` days only (GFS 12Z analysis; CB from the 06Z
  cycle +6 h; CAT with the fixed thresholds). The 12Z analysis is out at about 17Z, so today joins on a late
  run; until then it is in `missing` and `notes` ("not yet published"). For today a reader can use the 12Z chart
  of `parts.sigwx.ahead` and the forecast day of `parts.sigwxModel`.

### Contrails: `parts.contrails` and `parts.since.contrails` (added 2026-10-21, schema unchanged)

Model-derived contrail potential, computed by this relay from NOAA GFS 0.5° temperature and humidity. Not an
official product; not issued or checked by any meteorological authority; not for flight planning or operational
use. Both parts have the shape of `parts.sigwxModel`: `{ source, label, disclaimer, attribution, pages, model, res: 2,
areaOrder, layout, encoding, bands { '300' | '250' | '200': { fl, hPa } }, contrail { criterion, persistence, params,
rhConvention, classes, cell, leadMaxH: 72, wording }, past, ahead, areas { na, atl, me }, missing, requests, notes,
producer }`. Each frame `areas.*` is `{ name, box, res, lat0, lon0, nlat, nlon, days }`; a day is `{ date, valid, run,
lead, kind, bands? }` with `bands['300' | '250' | '200'].ctr` the classes of the frame as run-length text `"v*n,v"`
(row-major, south to north, west to east; 0 no contrail, 1 short-lived contrail possible, 2 persistent contrail
possible, 255 no data). A cell takes class c when at least 5 of the 25 GFS points within ±1° reach it.

- `parts.contrails`: `kind: 'forecast'` days of the window, from the latest complete GFS cycle (`ahead.run`); days
  beyond +72 h keep `date`, `valid`, `run`, `lead` and `kind` and have no `bands` key.
- `parts.since.contrails`: `kind: 'analysis'` days of the window of the last days (same `window` fields as the four
  parts above), the GFS 12Z analysis of each day, cache `cache/contrails.json`. The 12Z analysis is out at about 17Z;
  until then today is in `missing` and a reader can use the forecast day of `parts.contrails`.
- The relay validates: three frames with a grid, days of the kind and window of the part, every `ctr` string of
  exactly `nlat × nlon` cells. "Persistent contrail possible" means air near ice saturation (GFS never reports
  humidity above ice saturation), never a forecast that a contrail will form.

### ECMWF ENS probabilities at neutral points: `parts.wxoutlook.ecmwf.ens.points` (added 2026-10-13)

`{ rule, grid { la1, lo1, di, dj, ni, nj, scan }, n, idx, encoding: 'base64-uint8', missing: 255, days [{ date,
gust15Pct, gust25Pct, tp20Pct }] }`: the ECMWF ENS probabilities (10 m gust >= 15 / 25 m/s, precipitation >= 20 mm in the
24 h from 00 UTC, percent of the 51 members) at the 0.25° grid points next to every airport that OurAirports types as
"large_airport" with scheduled service and a 4-letter ICAO code in Europe, North America and the Middle East (the
nearest grid point of its position and of the positions 0.05° north, south, east and west). `idx` = the grid indices
`j·ni + i`, ascending, as "first,delta,delta,…"; each day's field is one byte per index in that order, 255 = missing.
No airport code, name or position is in the file. To read a place: its nearest grid point as in the GRIB grid
(`j = round((lat − la1) / (dj · (scan & 0x40 ? 1 : −1)))`, `i = round(((lon − lo1) mod 360) / di)`), then the byte at
that index's position in `idx`.

## Sources and licences

| Source | Used for | Licence / terms |
|---|---|---|
| NOAA GFS 1° and 0.5° (NOMADS grib filter; NOAA open data on AWS as fallback) | jets, flight levels, convective potential, model-derived SIGWX, model-derived contrail classes (temperature and humidity at 300/250/200 hPa, forecasts and 12Z analyses) | public domain ([weather.gov/disclaimer](https://www.weather.gov/disclaimer)) |
| NOAA GEFS v12 0.5° (NOAA open data on AWS) | ensemble CAT probability | public domain |
| NOAA GEFS-Aerosols (NOAA open data on AWS) | dust | public domain |
| ECMWF IFS HRES open data ([data.ecmwf.int](https://data.ecmwf.int/forecasts)) | 250 hPa wind for the model comparison, convective potential | CC BY 4.0 — "Contains ECMWF Open Data"; values derived (modified) by this relay |
| NOAA SPC, NHC/CPHC, WPC, CPC (api.weather.gov), SWPC | outlooks, tropical cyclones, space weather | public domain |
| US Navy JTWC (RSS and warning texts) | tropical cyclones, West Pacific / Indian Ocean / Southern Hemisphere | US Government work |
| NOAA/NWS Aviation Weather Center, WAFS SIGWX GeoJSON | official SIGWX, up to T+48, and the 12Z chart of each day of the current week (the files are kept about 30 days) | the files name no issuing centre; clipped and simplified here, not an official chart |
| FAA NOTAM System, North Atlantic track message ([nms.aim.faa.gov/nat](https://nms.aim.faa.gov/nat)) | today's NAT tracks | US Government work (public domain); tracks issued by Shanwick and Gander |
| Iowa Environmental Mesonet (Iowa State University), SIGMET archive | US convective SIGMETs of the week | public domain ([disclaimer](https://mesonet.agron.iastate.edu/disclaimer.php)); the SIGMETs are NOAA/NWS products |
| NOAA SPC storm reports ([spc.noaa.gov/climo](https://www.spc.noaa.gov/climo/online/)) | tornado, wind and hail reports of the week (preliminary) | public domain |
| EUMETSAT MTG Lightning Imager, accumulated flash area via EUMETView WMS ([view.eumetsat.int](https://view.eumetsat.int/)) | lightning hours of the week | CC BY 4.0 under the EUMETSAT Data Policy — "Contains modified EUMETSAT Meteosat product <year>" |
| NOAA MRMS on the NOAA Open Data Dissemination program (noaa-mrms-pds on AWS) | radar storm hours and hail of the week | NOAA open data, attribution requested; modified data, not original NOAA data |
| North Atlantic track archive ([github.com/kwieser76/LSY_NAT_Track](https://github.com/kwieser76/LSY_NAT_Track)): the FAA NOTAM System track messages, captured twice a day | NAT tracks of the last days | US Government work (public domain) |
| NOAA GFS 1° analyses (NOMADS; NOAA open data on AWS as fallback) | jet at FL340 and flight levels of the last days | public domain |
| FAA ATCSCC Advisories Database ([fly.faa.gov](https://www.fly.faa.gov/adv/advAdvisoryForm)) | US weather restrictions of the last days | US Government work (public domain) |
| OurAirports airports.csv ([ourairports.com/data](https://ourairports.com/data/)) | positions of the airports with FAA weather programs (read at run time, not stored as a table) | public domain |

Credit lines carried in the file:

- Contains ECMWF Open Data (CC BY 4.0): based on data and products of the European Centre for
  Medium-Range Weather Forecasts (ECMWF), www.ecmwf.int; values derived (modified) by this relay. ECMWF
  accepts no liability for errors or omissions.
- NOAA/NWS data: public domain. Reformatted and derived by this relay; not an official NOAA/NWS product,
  not endorsed by NOAA.
- Contains modified EUMETSAT Meteosat product <year> (CC BY 4.0): MTG Lightning Imager accumulated flash
  area, one frame per hour reduced to hours with lightning per 0.5° cell by this relay. The year is the one
  in the file's credit line; show it wherever the lightning layer is shown.
- NOAA MRMS radar data via the NOAA Open Data Dissemination program: modified — reduced by this relay to
  hours ≥ 40 dBZ and daily radar-estimated hail per 0.5° cell; not original NOAA data.
- US convective SIGMETs via the Iowa Environmental Mesonet SIGMET archive; SPC storm reports (preliminary).
- North Atlantic track message: FAA NOTAM System; the tracks of the last days as captured in the public
  archive named in the file.
- US weather restrictions: FAA Air Traffic Control System Command Center advisories (public domain),
  reduced to counts per day and ARTCC. Airport positions: OurAirports (public domain).

## Run it yourself

```
node relay.js --out out --cache out/cache          # a few minutes; see below for the download
node privacy-check.js out/latest.json out/cache    # exit 1 on a finding
```

Options: `--parts wxoutlook,contrails,dust,nat,since` (a subset; `since.gfs` etc. for single sub-parts), `--cache DIR` (the caches of the previous run;
without it the observed week starts fresh), `--deny-file FILE` (hosts never to contact, first field of each
line; a 403/429 is appended), `--allow-host HOST`, `--blocked FILE` (the stop note, default `<cache>/blocked.json`;
`node relay.js --check-blocked FILE` exits 1 while an entry is in force).

Download per run: the week ahead about 800 requests and 230 MB. The observed week depends on the cache: a
run with the previous run's cache reads only the hours since then (a few lightning frames and radar files,
about 20 MB); a run without one reads the whole week so far, capped at 170 lightning frames and 110 radar
files (about 280 MB) per run — the next run fills the rest. The last days' parts add, with the previous
run's cache, the NAT archive files (about two a day, small, not cached), one FAA list per day, the FAA
advisories issued since the last run and at most one new GFS analysis. Without a cache, measured for three
days on 12 Oct 2026: 115 requests and 18 MB (the OurAirports file is 12.7 MB and is read only when an airport
with a weather program is not placed yet). The contrail parts (2026-10-21) read the GFS 0.5° temperature and
humidity fields of three levels: about 4 files for the week ahead (+0 to +72 h) and, with the cache, at most one
new 12Z analysis per run (about 1 MB a file). Whole-run time limit: 2885 s, under the job's 60 min.
