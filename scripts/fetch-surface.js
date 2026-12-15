#!/usr/bin/env node
// ---------------------------------------------------------------------------
// fetch-surface.js
// Surface weather for every map, computed by us from NOAA GFS (15 Dec 2026, asked for by Kurt: "as many free and
// open weather sources as possible, for every map"). One world grid, so every area draws the same data:
//   pressure      isobars of the mean sea level pressure every 4 hPa, and the highs and lows
//   visibility    cells with low visibility: class 1 below 1500 m, class 2 below 550 m
//   gusts         cells with strong surface gusts: class 1 from 35 kt, class 2 from 50 kt
//   snow          cells with snow (class 1) or freezing rain (class 2) falling at the time
//   freezing      height of the 0 °C level as a flight level (FL = hundreds of feet above sea level)
// Every snapshot says "MODEL-DERIVED": these are model fields, no observation and no official chart.
//
// Days, all valid 12Z:
//   past week   the 6-hour forecast of the 06Z cycle of each day of the reporting window (the analysis itself has no
//               precipitation type; six hours is as close to an analysis as these fields get)
//   week ahead  7 days from the latest complete GFS cycle (the same days as fetch-sigwx-model.js). Pressure, gusts,
//               snow and the freezing level on all 7 days; low visibility only up to +72 h, because a fog forecast
//               beyond that looks precise and is not.
//
// Output: isobars as lines (0.1°), everything else on a 2° grid (58S–78N, from 170W round the globe); each cell
// summarises the 25 GFS 0.5° points within ±1°: a class when at least 5 of them reach it, the freezing level as
// their median.
//
// Sources, anonymous, no key, NOAA/NWS public domain (https://www.weather.gov/disclaimer; derived data must not be
// presented as official or NOAA-endorsed; the snapshot says so):
//   NOMADS grib filter 0.5°  https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p50.pl   one request per day, paced at 1.1 s
//   AWS open data            https://noaa-gfs-bdp-pds.s3.amazonaws.com                 the same files: the .idx inventory,
//               then HTTP Range for the needed messages. Used when NOMADS fails or no longer has the cycle.
//   HTTP 403 or 429 from either host stops asking it for the rest of the run.
// Map layer only: the digest goes to the log, never to the prompt (the same rule as for contrails).
// ---------------------------------------------------------------------------
'use strict';

const U = require('./fetch-util.js');
const WX = require('./fetch-wxoutlook.js');      // decodeGrib2, getBuffer, getRange, pool (shared, read-only)
const LY = require('./wx-layers.js');         // the weather layer registry: producer stamp (ADR-001)
const D = require('./sigwx-diag.js');            // crop, blockGrid, kthHighest, rleEncode, flB64, cycles, nomadsUrl, idx

const NAME = 'fetch-surface', DIR = 'surface';
const LABEL = 'MODEL-DERIVED · NOT AN OBSERVATION';
const SOURCE = 'NOAA GFS 0.5° (surface fields), processed by the LSY WX Relay';
const ATTRIBUTION = 'Fronts: NOAA/NWS Weather Prediction Center analysis. Data: NOAA/NCEP GFS (public domain). Pressure, visibility, gusts, snow and freezing level derived by the LSY WX Relay; not an official chart.';
const PAGES = { gfs: 'https://www.nco.ncep.noaa.gov/pmb/products/gfs/', nomads: 'https://nomads.ncep.noaa.gov/', aws: 'https://registry.opendata.aws/noaa-gfs-bdp-pds/', disclaimer: 'https://www.weather.gov/disclaimer' };
const NOMADS = 'https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p50.pl', BUCKET = 'https://noaa-gfs-bdp-pds.s3.amazonaws.com';
const HOST = { nomads: 'nomads.ncep.noaa.gov', aws: 'noaa-gfs-bdp-pds.s3.amazonaws.com' };

// The work grid (0.5°) and the output grid (2°). The download is the whole globe; the grid starts at the cut of the
// world sheet (170W) and runs east past 180, so nothing is split at the date line.
const WORK = { s: -60, n: 80, w: -172, e: 190 }, DL = { s: -60, n: 80, w: -180, e: 179.5 }, GFS_RES = 0.5;
const GRID = { res: 2, lat0: -58, lon0: -170, nlat: 69, nlon: 180 }, HALF = 1, MIN_PTS = 5;
// The freezing level changes slowly and the map prints it as numbers some degrees apart: a 4° grid is enough.
const GRID_FRZ = { res: 4, lat0: -58, lon0: -170, nlat: 35, nlon: 90 }, HALF_FRZ = 2, OBS_CACHE_VERSION = 1;
const ISO_STEP = 4, ISO_GRID = 2, ISO_MIN_PTS = 6, ISO_TOL = 0.6, ISO_MIN_SPAN = 6, CENTRE_R = 8, CENTRE_MAX = 36;
const VIS_M = [1500, 550], GUST_KT = [35, 50], VIS_MAX_H = 72;
const NOMADS_MAX_AGE_H = 8 * 24, NOMADS_GAP_MS = 1100, AWS_PARALLEL = 4, LAG_H = 5, SOFT_DEADLINE_S = 150, TIMEOUT_MS = 45000;

const r1 = x => Math.round(x * 10) / 10;
const daysOf = (from, to) => { const out = []; for (let d = from; d <= to; d = U.addDays(d, 1)) out.push(d); return out; };
const blockedErr = e => /HTTP (403|429)/.exec(String((e && e.message) || e));

// ---- what each file must deliver ----------------------------------------------------------------
const VARS = ['PRMSL', 'VIS', 'GUST', 'HGT', 'CSNOW', 'CFRZR'], LEVS = ['mean_sea_level', 'surface', '0C_isotherm'];
const KEYS = ['PRMSL', 'VIS', 'GUST', 'FRZ', 'CSNOW', 'CFRZR'];
// GRIB2 discipline 0: PRMSL 3.1 (mean sea level, 101), VIS 19.0, GUST 2.22, CSNOW 1.195, CFRZR 1.193 (surface, 1),
// HGT 3.5 at the 0 °C isotherm (4). The categorical fields come as an instant value and as a six-hour mean: the first
// message of each key is kept, which is the instant one.
function keyOf(m) {
  if (m.discipline !== 0) return null;
  const p = m.cat + '.' + m.num;
  if (p === '3.1' && m.surfType === 101) return 'PRMSL';
  if (p === '3.5' && m.surfType === 4) return 'FRZ';
  if (m.surfType !== 1) return null;
  if (p === '19.0') return 'VIS';
  if (p === '2.22') return 'GUST';
  if (p === '1.195') return m.pdtn === 8 ? null : 'CSNOW';
  if (p === '1.193') return m.pdtn === 8 ? null : 'CFRZR';
  return null;
}
const idxWanted = r => (r.v === 'PRMSL' && r.lev === 'mean sea level') || (r.v === 'HGT' && r.lev === '0C isotherm') ||
  (r.lev === 'surface' && (r.v === 'VIS' || r.v === 'GUST' || ((r.v === 'CSNOW' || r.v === 'CFRZR') && !/ave/.test(r.desc))));
function fieldsOf(msgs) {
  const f = {};
  for (const m of msgs) { const k = keyOf(m); if (k && !f[k]) f[k] = D.crop(m, WORK, GFS_RES); }
  return f;
}

// ---- pure functions: fields → products ------------------------------------------------------------
// A coarser copy of a field: every `step`-th point, each the mean of the (2·step−1)² points around it.
function coarse(g, step) {
  const nlat = Math.floor((g.nlat - 1) / step) + 1, nlon = Math.floor((g.nlon - 1) / step) + 1, v = new Float32Array(nlat * nlon), h = step - 1;
  for (let j = 0; j < nlat; j++) for (let i = 0; i < nlon; i++) {
    let s = 0, n = 0;
    for (let dj = -h; dj <= h; dj++) for (let di = -h; di <= h; di++) {
      const jj = j * step + dj, ii = i * step + di; if (jj < 0 || jj >= g.nlat || ii < 0 || ii >= g.nlon) continue;
      const x = g.v[jj * g.nlon + ii]; if (isFinite(x)) { s += x; n++; }
    }
    v[j * nlon + i] = n ? s / n : NaN;
  }
  return { v, nlat, nlon, d: g.d * step, s: g.s, w: g.w };
}
// Contour lines of one value on a regular grid (marching squares with linear interpolation), joined into polylines.
// Points are [lat, lon]. A saddle cell is split by the mean of its corners.
function contours(g, level) {
  // A grid value that is exactly the level is lifted a little, so a line never runs through a grid point (it would fork there).
  const { nlat, nlon, d, s, w } = g, segs = [], v = Float64Array.from(g.v, x => (x === level ? x + 1e-6 : x));
  const P = (j, i, j2, i2) => { const a = v[j * nlon + i], b = v[j2 * nlon + i2], t = (level - a) / (b - a); return [s + (j + (j2 - j) * t) * d, w + (i + (i2 - i) * t) * d]; };
  for (let j = 0; j + 1 < nlat; j++) for (let i = 0; i + 1 < nlon; i++) {
    const a = v[j * nlon + i], b = v[j * nlon + i + 1], c = v[(j + 1) * nlon + i + 1], e = v[(j + 1) * nlon + i];
    if (!isFinite(a) || !isFinite(b) || !isFinite(c) || !isFinite(e)) continue;
    const k = (a >= level ? 1 : 0) | (b >= level ? 2 : 0) | (c >= level ? 4 : 0) | (e >= level ? 8 : 0);
    if (k === 0 || k === 15) continue;
    const B = () => P(j, i, j, i + 1), R = () => P(j, i + 1, j + 1, i + 1), T = () => P(j + 1, i, j + 1, i + 1), L = () => P(j, i, j + 1, i);
    const add = (p, q) => segs.push([p, q]);
    if (k === 1 || k === 14) add(L(), B()); else if (k === 2 || k === 13) add(B(), R()); else if (k === 4 || k === 11) add(R(), T()); else if (k === 8 || k === 7) add(T(), L());
    else if (k === 3 || k === 12) add(L(), R()); else if (k === 6 || k === 9) add(B(), T());
    else { const hi = (a + b + c + e) / 4 >= level; if ((k === 5) === hi) { add(L(), T()); add(B(), R()); } else { add(L(), B()); add(R(), T()); } }
  }
  // join the segments end to end
  const key = p => p[0] + ',' + p[1];   // exact: two cells compute the point on their shared edge the same way
  const ends = new Map(), used = new Uint8Array(segs.length), lines = [];
  segs.forEach((sg, n) => sg.forEach(p => { const k = key(p); if (!ends.has(k)) ends.set(k, []); ends.get(k).push(n); }));
  const grow = (line, atEnd) => {
    for (;;) {
      const p = atEnd ? line[line.length - 1] : line[0], n = (ends.get(key(p)) || []).find(x => !used[x]);
      if (n == null) return;
      used[n] = 1; const sg = segs[n], q = key(sg[0]) === key(p) ? sg[1] : sg[0];
      if (atEnd) line.push(q); else line.unshift(q);
    }
  };
  segs.forEach((sg, n) => { if (used[n]) return; used[n] = 1; const line = [sg[0], sg[1]]; grow(line, true); grow(line, false); lines.push(line); });
  return lines;
}
// Douglas-Peucker in degrees, then 0.1°.
function simplify(line, tol) {
  const keep = new Uint8Array(line.length); keep[0] = keep[line.length - 1] = 1;
  const stack = [[0, line.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let far = -1, dm = tol;
    const [y1, x1] = line[a], [y2, x2] = line[b], dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);   // a closed ring: both ends are one point
    for (let i = a + 1; i < b; i++) { const dd = len < 1e-9 ? Math.hypot(line[i][1] - x1, line[i][0] - y1) : Math.abs(dy * (line[i][1] - x1) - dx * (line[i][0] - y1)) / len; if (dd > dm) { dm = dd; far = i; } }
    if (far > 0) { keep[far] = 1; stack.push([a, far], [far, b]); }
  }
  return line.filter((p, i) => keep[i]).map(p => [r1(p[0]), r1(p[1])]);
}
function isobarsOf(prmsl) {
  const g = coarse(prmsl, Math.round(ISO_GRID / prmsl.d)), hpa = { v: Float32Array.from(g.v, x => x / 100), nlat: g.nlat, nlon: g.nlon, d: g.d, s: g.s, w: g.w };
  let lo = Infinity, hi = -Infinity; hpa.v.forEach(x => { if (isFinite(x)) { if (x < lo) lo = x; if (x > hi) hi = x; } });
  const lines = [];
  for (let L = Math.ceil(lo / ISO_STEP) * ISO_STEP; L <= hi; L += ISO_STEP) {
    contours(hpa, L).forEach(ln => { if (ln.length < ISO_MIN_PTS) return; const sl = simplify(ln, ISO_TOL).filter(p => p[0] >= GRID.lat0 - 1 && p[0] <= GRID.lat0 + (GRID.nlat - 1) * GRID.res + 1); if (sl.length < 3) return; const la = sl.map(p => p[0]), lo = sl.map(p => p[1]);
      if (Math.max(Math.max(...la) - Math.min(...la), Math.max(...lo) - Math.min(...lo)) >= ISO_MIN_SPAN) lines.push({ v: L, l: [].concat(...sl.map(p => [Math.round(p[0] * 10), Math.round(p[1] * 10)])) }); });   // a ring of a few degrees is noise at this scale
  }
  // highs and lows: the extreme of a window of ±CENTRE_R degrees, at least 3 hPa from the window's mean
  const R = Math.round(CENTRE_R / hpa.d), cs = [];
  for (let j = R; j < hpa.nlat - R; j++) for (let i = 0; i < hpa.nlon; i++) {
    const x = hpa.v[j * hpa.nlon + i]; if (!isFinite(x)) continue;
    let mn = true, mx = true, s = 0, n = 0;
    for (let dj = -R; dj <= R && (mn || mx); dj++) for (let di = -R; di <= R; di++) {
      const ii = i + di; if (ii < 0 || ii >= hpa.nlon || (!dj && !di)) continue;
      const y = hpa.v[(j + dj) * hpa.nlon + ii]; if (!isFinite(y)) continue;
      const first = dj < 0 || (dj === 0 && di < 0);   // two equal neighbours: the first one is the centre, not both and not none
      if (y < x || (y === x && first)) mn = false; if (y > x || (y === x && first)) mx = false; s += y; n++;
    }
    if ((!mn && !mx) || !n) continue;
    const dep = Math.abs(x - s / n); if (dep < 3) continue;
    const lat = hpa.s + j * hpa.d, lon = hpa.w + i * hpa.d;
    if (lat < GRID.lat0 || lat > GRID.lat0 + (GRID.nlat - 1) * GRID.res || lon < GRID.lon0 || lon >= GRID.lon0 + 360) continue;
    cs.push({ t: mn ? 'L' : 'H', lat: r1(lat), lon: r1(lon), hPa: Math.round(x), dep });
  }
  cs.sort((a, b) => b.dep - a.dep);
  return { lines, centres: cs.slice(0, CENTRE_MAX).map(c => ({ t: c.t, lat: c.lat, lon: c.lon, hPa: c.hPa })) };
}
const kth = list => Math.max(0, D.kthHighest(list, MIN_PTS) || 0);
function classGrid(g, cls) {
  const pts = new Float32Array(g.v.length); for (let i = 0; i < pts.length; i++) pts[i] = cls(g.v[i]);
  return Array.from(D.blockGrid(pts, g, GRID, HALF, kth), Math.round);
}
const median = list => { const a = list.filter(isFinite).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : NaN; };
// One file → the products of a day. `vis` false = no visibility classes (beyond +72 h).
function productsOf(f, vis) {
  const out = {};
  if (f.PRMSL) out.p = isobarsOf(f.PRMSL);
  if (f.VIS && vis) out.vis = D.rleEncode(classGrid(f.VIS, x => (x < VIS_M[1] ? 2 : x < VIS_M[0] ? 1 : 0)));
  if (f.GUST) out.gust = D.rleEncode(classGrid(f.GUST, x => { const kt = x * 1.943844; return kt >= GUST_KT[1] ? 2 : kt >= GUST_KT[0] ? 1 : 0; }));
  if (f.CSNOW) { const sn = classGrid(f.CSNOW, x => (x >= 0.5 ? 1 : 0)), fz = f.CFRZR ? classGrid(f.CFRZR, x => (x >= 0.5 ? 1 : 0)) : null; out.snow = D.rleEncode(sn.map((x, i) => (fz && fz[i] ? 2 : x))); }
  if (f.FRZ) out.frz = D.rleEncode(Array.from(D.blockGrid(f.FRZ.v, f.FRZ, GRID_FRZ, HALF_FRZ, median), m => (isFinite(m) ? Math.max(0, Math.round(m * 3.28084 / 1000)) : 0)));
  return out;
}

// ---- fronts: the coded surface analysis of the NOAA Weather Prediction Center (North America and the seas around it) ----
// An official analysis, not a model field, and for the past days only: there is no coded forecast of fronts. The bulletin
// (CODSUS) comes every three hours; the one valid 12Z is taken, else the nearest of that day. Past days are read from the
// archive of NWS text products at Iowa State University (IEM); NWS text is public domain.
const FRONTS_URL = 'https://mesonet.agron.iastate.edu/cgi-bin/afos/retrieve.py', FRONT_KINDS = { COLD: 'C', WARM: 'W', STNRY: 'S', OCFNT: 'O', TROF: 'T' };
const FRONTS_NOTE = 'Fronts: NOAA Weather Prediction Center surface analysis, North America and adjacent oceans, past days only.';
// One point: "4980536" = 49.8N 53.6W (tenths), "51122" or "5054" = 51N 122W, 50N 54W (whole degrees). Longitudes are west.
function frontPoint(tok) {
  if (!/^\d{4,7}$/.test(tok)) return null;
  const hi = tok.length === 7, lat = hi ? +tok.slice(0, 3) / 10 : +tok.slice(0, 2), lonW = hi ? +tok.slice(3) / 10 : +tok.slice(2);
  if (lat > 90 || lonW > 360) return null;
  const lon = lonW > 180 ? 360 - lonW : -lonW;
  return [Math.round(lat * 10), Math.round(lon * 10)];
}
// One bulletin → { month, day, hour, fronts: [{ t: 'C' | 'W' | 'S' | 'O' | 'T', l: [lat*10, lon*10, …] }] } or null.
function parseCodsus(text) {
  const v = /VALID\s+(\d\d)(\d\d)(\d\d)Z/.exec(text); if (!v) return null;
  const fronts = []; let cur = null;
  text.slice(v.index).split(/\r?\n/).slice(1).forEach(line => {
    const tk = line.trim().split(/\s+/).filter(Boolean); if (!tk.length) return;
    if (/^[A-Z]+$/.test(tk[0])) { cur = FRONT_KINDS[tk[0]] ? { t: FRONT_KINDS[tk[0]], l: [] } : null; if (cur) fronts.push(cur); tk.shift(); }
    if (cur) tk.forEach(t => { const p = frontPoint(t); if (p) cur.l.push(p[0], p[1]); });
  });
  return { month: +v[1], day: +v[2], hour: +v[3], fronts: fronts.filter(f => f.l.length >= 4) };
}
// All bulletins of a text → per date the fronts of the bulletin nearest to 12Z. The high-resolution bulletin wins.
function frontsByDay(text, dates) {
  const best = {};
  String(text || '').split(/(?=ASUS0[12] KWBC)/).forEach(part => {
    const b = parseCodsus(part); if (!b || !b.fronts.length) return;
    const date = dates.find(d => +d.slice(5, 7) === b.month && +d.slice(8, 10) === b.day); if (!date) return;
    const score = Math.abs(b.hour - 12) * 10 + (/^ASUS02/.test(part) ? 0 : 1);
    if (!best[date] || score < best[date].score) best[date] = { score, hour: b.hour, fronts: b.fronts };
  });
  return best;
}

const FRONTS_META = { source: 'NOAA/NWS Weather Prediction Center, coded surface frontal positions (official analysis)', area: 'North America and adjacent oceans', via: 'Iowa State University IEM archive of NWS text products', page: 'https://www.wpc.ncep.noaa.gov/html/sfc2.shtml' };
// One request for the bulletins of a window → { date: { hour, fronts } }. A failure is a note and a gap in this part only.
async function readFronts(from, to, notes) {
  try {
    const txt = await U.getText(FRONTS_URL + '?pil=CODSUS&sdate=' + from + 'T00:00Z&edate=' + U.addDays(to, 1) + 'T00:00Z&limit=9999&fmt=text', { retries: 1, timeoutMs: 30000 });
    const by = frontsByDay(txt, daysOf(from, to));
    if (!Object.keys(by).length) notes.push('Fronts: the archive answered without a bulletin for the window.');
    return by;
  } catch (e) { notes.push('Fronts not read (' + String(e.message || e).replace(/^https?:\/\/\S+:? /, '').slice(0, 60) + '): the pressure picture has no fronts.'); return {}; }
}
const stampOf = () => LY.stamp('surface', { grid: GRID, frzGrid: GRID_FRZ, half: [HALF, HALF_FRZ], minPts: MIN_PTS, vis: VIS_M, gust: GUST_KT, iso: [ISO_STEP, ISO_GRID, ISO_TOL, ISO_MIN_SPAN, ISO_MIN_PTS], centre: [CENTRE_R, CENTRE_MAX], visMaxH: VIS_MAX_H });

// ---- the plan -------------------------------------------------------------------------------------
// pastOnly (the relay's This-week part, fetchSurfaceObserved): analysis days only, `dates` = the days to read.
function planJobs({ from, to, nowMs, dates, pastOnly }) {
  const jobs = [], notes = [];
  (dates || daysOf(from, to)).forEach(d => {
    if (Date.parse(d + 'T06:00:00Z') + LAG_H * 36e5 > nowMs) { notes.push('Past week: the 06Z run of ' + d + ' was not yet published at run time.'); return; }
    jobs.push({ id: 'past ' + d, date: d, kind: 'analysis', cycle: D.cycleOf(Date.parse(d + 'T06:00:00Z')), fh: 6, vis: true });
  });
  const run = D.latestCycle(nowMs, LAG_H);
  if (!pastOnly) D.aheadPlan(run, to, 7, VIS_MAX_H).forEach(p => jobs.push({ id: 'fc ' + p.date, date: p.date, kind: 'forecast', cycle: run, fh: p.lead, vis: p.hazards }));
  return { jobs, notes, run };
}

// ---- fetching ---------------------------------------------------------------------------------------
async function fetchSurface({ from, to, nowMs: nowArg, dates, pastOnly, softDeadlineS }) {
  const t0 = Date.now(), nowMs = nowArg == null ? Date.now() : nowArg, plan = planJobs({ from, to, nowMs, dates, pastOnly }), notes = plan.notes, SOFT = softDeadlineS || SOFT_DEADLINE_S;
  const hits = { [HOST.nomads]: 0, [HOST.aws]: 0 }, bytes = { [HOST.nomads]: 0, [HOST.aws]: 0 }, dead = {}, nomadsErrors = [];
  const late = () => (Date.now() - t0) / 1000 > SOFT;
  const kill = (host, e, what) => { if (!dead[host]) { dead[host] = true; notes.push(host + ' answered ' + blockedErr(e)[0] + ' (' + what + '): not asked again in this run.'); } };
  let chain = Promise.resolve(), last = 0;
  const nomadsGet = url => {
    const p = chain.then(async () => {
      const wait = last + NOMADS_GAP_MS - Date.now(); if (wait > 0) await U.sleep(wait);
      last = Date.now();
      if (dead[HOST.nomads] || late()) throw new Error('skipped');
      hits[HOST.nomads]++;
      return WX.getBuffer(url, { timeoutMs: TIMEOUT_MS, retries: 0 });
    });
    chain = p.catch(() => {});
    return p;
  };
  async function viaNomads(job) {
    try {
      const b = await nomadsGet(D.nomadsUrl(NOMADS, job.cycle, job.fh, VARS, LEVS, DL));
      bytes[HOST.nomads] += b.length;
      if (b.toString('latin1', 0, 4) !== 'GRIB') throw new Error('no GRIB in the answer');
      return b;
    } catch (e) {
      if (blockedErr(e)) kill(HOST.nomads, e, job.id); else if (!/^skipped$/.test(e.message)) nomadsErrors.push(job.id + ': ' + String(e.message || e).replace(/^https?:\/\/\S+: /, '').slice(0, 50));
      return null;
    }
  }
  async function viaAws(job) {
    if (dead[HOST.aws]) throw new Error('archive host stopped earlier in this run');
    const file = D.awsFile(BUCKET, job.cycle, job.fh);
    let idx;
    try { hits[HOST.aws]++; idx = await U.getText(file + '.idx', { retries: 0, timeoutMs: 20000 }); bytes[HOST.aws] += idx.length; }
    catch (e) { if (blockedErr(e)) kill(HOST.aws, e, job.id); throw e; }
    const ranges = D.idxRanges(D.parseIdx(idx), idxWanted);
    if (!ranges.length) throw new Error('inventory lists none of the fields');
    const parts = [];
    for (const r of ranges) {
      if (dead[HOST.aws]) throw new Error('archive host stopped');
      try { hits[HOST.aws]++; const b = await WX.getRange(file, r.offset, r.length, { timeoutMs: TIMEOUT_MS, retries: 1 }); bytes[HOST.aws] += b.length; parts.push(b); }
      catch (e) { if (blockedErr(e)) kill(HOST.aws, e, job.id); throw e; }
    }
    return Buffer.concat(parts);
  }
  const results = {}, failed = [], via = { nomads: [], aws: [] };
  async function runJob(job) {
    if (late()) { failed.push(job.id + ' (time budget)'); return; }
    let buf = null, source = 'nomads';
    if (!dead[HOST.nomads] && (nowMs - job.cycle.ms) / 36e5 <= NOMADS_MAX_AGE_H) buf = await viaNomads(job);
    if (!buf) { source = 'aws'; try { buf = await viaAws(job); } catch (e) { failed.push(job.id + ' (' + String(e.message || e).replace(/^https?:\/\/\S+:? /, '').slice(0, 80) + ')'); return; } }
    let f;
    try { f = fieldsOf(WX.decodeGrib2(buf)); } catch (e) { failed.push(job.id + ' (decode: ' + String(e.message || e).slice(0, 60) + ')'); return; }
    if (!f.PRMSL) { failed.push(job.id + ' (no pressure field)'); return; }
    via[source].push(job.id);
    results[job.id] = { job, source, missing: KEYS.filter(k => !f[k]), prod: productsOf(f, job.vis) };
  }
  await WX.pool(plan.jobs, AWS_PARALLEL, runJob);
  // the fronts of the past days: one request for the whole window; a failure is a gap in this part only
  hits['mesonet.agron.iastate.edu'] = 1;
  const fronts = await readFronts(from, to, notes), frontsOk = Object.keys(fronts).length > 0;

  const days = [], missing = [], gaps = new Set();
  plan.jobs.forEach(job => {
    const r = results[job.id]; if (!r) { missing.push(job.date); return; }
    r.missing.forEach(k => gaps.add(k));
    const fr = job.kind === 'analysis' && fronts[job.date] ? { fr: fronts[job.date].fronts, frHour: fronts[job.date].hour } : {};
    days.push(Object.assign({ date: job.date, valid: job.date + 'T12:00Z', run: D.cycleLabel(job.cycle), lead: job.fh, kind: job.kind }, r.prod, fr));
  });
  if (!days.length) throw new Error('no GFS file read: ' + failed.slice(0, 3).join('; '));
  if (failed.length) notes.push('GFS files not read: ' + failed.join(', ') + '. A missing day is a gap in the data, not calm weather.');
  if (gaps.size) notes.push('Fields missing in at least one file: ' + [...gaps].join(', ') + '; that layer has a gap on that day.');
  if (via.aws.length) notes.push('Read from the NOAA GFS archive on AWS: ' + via.aws.join(', ') + '.' + (nomadsErrors.length ? ' NOMADS: ' + nomadsErrors.join('; ') + '.' : ''));
  if (frontsOk) notes.push(FRONTS_NOTE);
  notes.push('Low visibility: up to +' + VIS_MAX_H + ' h only. Pressure, gusts, snow and the freezing level on all days.');
  const out = {
    source: SOURCE, label: LABEL, attribution: ATTRIBUTION, pages: PAGES, model: 'GFS 0.5°', grid: GRID, frzGrid: GRID_FRZ, producer: stampOf(),
    layout: 'grid points lat0 + j*res, lon0 + i*res, row-major south→north, west→east (longitudes past 180 continue east); each point summarises the GFS 0.5° points within ±1° (25 points)',
    encoding: { p: 'lines [{ v: hPa, l: [lat*10, lon*10, lat*10, lon*10, …] }] every ' + ISO_STEP + ' hPa, tenths of a degree; centres [{ t: "H" | "L", lat, lon, hPa }]', vis: 'rle "v*n,v" of classes 0/1/2', gust: 'rle of classes 0/1/2', snow: 'rle: 0 none, 1 snow, 2 freezing rain', frz: 'rle on frzGrid (4°, the median of the points within ±2°), FL = v*10 (thousands of feet), 0 = at the surface or missing',
      fr: 'past days, North America only: [{ t: C cold | W warm | S stationary | O occluded | T trough, l: [lat*10, lon*10, …] }], frHour = the hour (UTC) of the analysis; the symbols of a front are drawn on the left of the line in the order of its points' },
    classes: { vis: { 1: 'visibility below ' + VIS_M[0] + ' m', 2: 'visibility below ' + VIS_M[1] + ' m' }, gust: { 1: 'gusts from ' + GUST_KT[0] + ' kt', 2: 'gusts from ' + GUST_KT[1] + ' kt' }, snow: { 1: 'snow', 2: 'freezing rain' },
               cell: 'class c when at least ' + MIN_PTS + ' of the 25 0.5° points reach it', visLeadMaxH: VIS_MAX_H },
    method: { pressure: 'GFS PRMSL averaged to ' + ISO_GRID + '°, contour lines every ' + ISO_STEP + ' hPa, lines shorter than ' + ISO_MIN_SPAN + '° left out; highs and lows = extremes within ±' + CENTRE_R + '°, at least 3 hPa from the mean around them',
              freezing: 'GFS height of the 0 °C isotherm, median of the cell, as hundreds of feet above sea level (not a pressure altitude)',
              time: 'past days: 6-hour forecast of the 06Z cycle, valid 12Z; ahead: the 12Z step of the latest cycle' },
    past: { from, to, hour: '12Z', kind: 'GFS 06Z + 6 h' }, ahead: { run: D.cycleLabel(plan.run) },
    fronts: frontsOk ? FRONTS_META : null,
    days, missing, requests: hits, megabytes: Math.round((bytes[HOST.nomads] + bytes[HOST.aws]) / 1048576 * 10) / 10, sources: { nomads: via.nomads.length, aws: via.aws.length }, notes,
  };
  out.seconds = Math.round((Date.now() - t0) / 1000);
  out.summary = [days.length + ' days (' + days.filter(d => d.kind === 'analysis').length + ' past, ' + days.filter(d => d.kind === 'forecast').length + ' ahead) · ' + out.megabytes + ' MB · ' + out.seconds + ' s · ' + LABEL];
  return out;
}

// ---- the relay's This-week part: the analysis days of a window, a day read before is not read again -------------------
// cache: { prev } in, { next, info } out (relay.js). A day is final once its GFS file was read: the 06Z run does not change.
// The fronts are asked for on every run (one small request): the bulletin of 12Z comes out later than the GFS file.
async function fetchSurfaceObserved({ from, to, cache, nowMs, softDeadlineS }) {
  const t0 = Date.now(), now = nowMs != null ? nowMs : Date.now(), all = daysOf(from, to), notes = [], got = {};
  const prev = cache && cache.prev && cache.prev.kind === 'surface' && cache.prev.version === OBS_CACHE_VERSION && cache.prev.params === stampOf().params ? cache.prev.days || {} : {};
  let dropped = 0; Object.keys(prev).forEach(d => { if (all.includes(d) && prev[d] && prev[d].date === d && prev[d].p) got[d] = prev[d]; else dropped++; });
  const reused = Object.keys(got).length, need = all.filter(d => !got[d] && Date.parse(d + 'T06:00:00Z') + LAG_H * 36e5 <= now);
  all.filter(d => !got[d] && !need.includes(d)).forEach(d => notes.push(d + ': the GFS 06Z run is not yet published (about 11Z).'));
  let r = null, fetched = 0;
  if (need.length) {
    try { r = await fetchSurface({ from, to, dates: need, pastOnly: true, nowMs: now, softDeadlineS }); }
    catch (e) { notes.push('Surface weather not read: ' + String(e.message || e).slice(0, 160)); }
  }
  let fronts = {};
  if (r) {
    fetched = Object.values(r.requests).reduce((a, n) => a + n, 0);
    r.days.forEach(d => { got[d.date] = d; });
    r.notes.filter(n => !/^(Low visibility:|Fronts: NOAA|Past week: .* not yet published)/.test(n)).forEach(n => notes.push(n));
  }
  const dates = all.filter(d => got[d]);
  if (!dates.length) throw new Error(notes.join('; ') || 'no GFS file for ' + from + ' .. ' + to);
  // days that came from the cache without fronts (or with an early bulletin) get the newest reading
  if (dates.some(d => !(got[d].fr && got[d].frHour === 12))) { fronts = await readFronts(from, to, notes); fetched++; }
  dates.forEach(d => { const f = fronts[d]; if (f && (!got[d].fr || Math.abs(f.hour - 12) <= Math.abs(got[d].frHour - 12))) got[d] = Object.assign({}, got[d], { fr: f.fronts, frHour: f.hour }); });
  if (cache) {
    const keep = {}; dates.forEach(d => { keep[d] = got[d]; });
    cache.next = { kind: 'surface', version: OBS_CACHE_VERSION, params: stampOf().params, days: keep };
    cache.info = { reused, fetched, dropped: dropped ? dropped + ' day(s) outside the window dropped' : null };
  }
  const hasFr = dates.some(d => got[d].fr);
  return { source: SOURCE, label: LABEL, attribution: ATTRIBUTION, pages: PAGES, model: 'GFS 0.5°', grid: GRID, frzGrid: GRID_FRZ, producer: stampOf(),
    past: { from, to, hour: '12Z', kind: 'GFS 06Z + 6 h' }, fronts: hasFr ? FRONTS_META : null,
    days: dates.map(d => got[d]), missing: all.filter(d => !got[d]), requests: r ? r.requests : {}, notes, seconds: Math.round((Date.now() - t0) / 1000) };
}

function digest(s) {
  const L = ['SURFACE WEATHER FROM GFS (' + (s.label || LABEL) + '; map layer only, nothing of it belongs in the written briefing)'];
  (s.days || []).forEach(d => { const lows = ((d.p && d.p.centres) || []).filter(c => c.t === 'L').sort((a, b) => a.hPa - b.hPa)[0];
    L.push('  ' + d.date + ' ' + d.kind + (d.lead ? ' +' + d.lead + ' h' : '') + ': ' + ((d.p && d.p.lines.length) || 0) + ' isobars' + (lows ? ', deepest low ' + lows.hPa + ' hPa at ' + lows.lat + ' / ' + lows.lon : '')); });
  if (s.notes && s.notes.length) L.push('  NOTES: ' + s.notes.join(' '));
  return L.join('\n');
}

module.exports = { NAME, DIR, LABEL, GRID, WORK, VIS_M, GUST_KT, ISO_STEP, VIS_MAX_H, keyOf, idxWanted, coarse, contours, simplify, isobarsOf, classGrid, productsOf, planJobs, frontPoint, parseCodsus, frontsByDay, readFronts, fetchSurfaceObserved, GRID_FRZ, fetchSurface, digest };
if (require.main === module) U.main(NAME, DIR, fetchSurface, digest);
