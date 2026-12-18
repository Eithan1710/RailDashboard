/* Israel Rail + Light Rail departures dashboard. No dependencies, no build step. */
'use strict';
(() => {
  // ───────────────────────── configuration ─────────────────────────
  const CONFIG = {
    refreshMs: 10_000,         // data refresh cycle
    windowMin: 60,             // show departures in the next N minutes
    rail: {
      base: 'https://rail-api.rail.co.il',
      // Public subscription key shipped in rail.co.il's own website bundle. Unofficial; it can rotate.
      // Override without redeploying: open the app once with ?railKey=NEWKEY (saved on the device).
      key: '5e64d66cf03f4547bcac5de2de06b566',
      // Optional CORS relay prefix, e.g. 'https://my-relay.example/?url='. Empty = call the API directly.
      // Override with ?railProxy=... (saved on the device). Use ?railProxy= (empty) to clear.
      proxy: '',
      timeoutMs: 15_000,
      staleMs: 45_000,
    },
    stride: {
      base: 'https://open-bus-stride-api.hasadna.org.il',
      refetchMs: 120_000,      // scheduled (GTFS) data — no need to re-download every 10 s
      aheadMin: 150,
      timeoutMs: 12_000,
      staleMs: 6 * 60_000,
    },
    rateLimitBackoffMs: 60_000,
  };

  const KA = 'קרית אריה'; // GTFS spelling (normalised, see norm())
  const GROUPS = [
    { id: 'g1', kind: 'rail', from: 4100, to: 8800, a: 'בני ברק', b: 'ראש העין צפון' },
    { id: 'g2', kind: 'rail', from: 8800, to: 4170, a: 'ראש העין צפון', b: 'קריית אריה' },
    { id: 'g3', kind: 'rail', from: 4170, to: 8800, a: 'קריית אריה', b: 'ראש העין צפון' },
    // Red Line stops (GTFS stop codes): Kiryat Arye 36307 (R2/R3 terminus), Ben Gurion (Bnei Brak) 20717.
    // Direction is taken from the route's long name "ORIGIN<->DESTINATION-dir".
    { id: 'g4', kind: 'lrt', stop: 36307, a: 'קריית אריה', b: 'בן גוריון',
      want: (r) => routeEnd(r, 0).startsWith(KA) && r.pickup_type !== 1 },
    { id: 'g5', kind: 'lrt', stop: 20717, a: 'בן גוריון', b: 'קריית אריה',
      want: (r) => routeEnd(r, 1).startsWith(KA) && r.pickup_type !== 1 },
  ];

  // Device-level overrides (?railKey= / ?railProxy=), persisted in localStorage.
  try {
    const p = new URLSearchParams(location.search);
    const ov = JSON.parse(localStorage.getItem('dash:cfg') || '{}');
    let changed = false;
    if (p.has('railKey')) { ov.key = p.get('railKey'); changed = true; }
    if (p.has('railProxy')) { ov.proxy = p.get('railProxy'); changed = true; }
    if (changed) {
      localStorage.setItem('dash:cfg', JSON.stringify(ov));
      history.replaceState(null, '', location.pathname);
    }
    if (ov.key) CONFIG.rail.key = ov.key;
    if (typeof ov.proxy === 'string') CONFIG.rail.proxy = ov.proxy;
  } catch (_) { /* storage unavailable */ }

  // ───────────────────────── time helpers (Asia/Jerusalem) ─────────────────────────
  const TZ = 'Asia/Jerusalem';
  const partsFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const hmFmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const hmsFmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  function tzParts(ms) {
    const o = {};
    for (const p of partsFmt.formatToParts(ms)) o[p.type] = p.value;
    return o;
  }
  function tzOffset(ms) {
    const p = tzParts(ms);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
  }
  /** Naive Israel wall-clock string → epoch ms. Accepts "YYYY-MM-DDTHH:mm[:ss]" and "DD/MM/YYYY HH:mm[:ss]". */
  function israelEpoch(s) {
    if (typeof s !== 'string') return NaN;
    let m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
    let y, mo, d, h, mi, se;
    if (m) [, y, mo, d, h, mi, se] = m;
    else if ((m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})(?::(\d{2}))?/.exec(s))) [, d, mo, y, h, mi, se] = m;
    else return NaN;
    const guess = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(se || 0));
    const first = guess - tzOffset(guess);
    return guess - tzOffset(first);
  }
  const israelDate = (ms) => { const p = tzParts(ms); return `${p.year}-${p.month}-${p.day}`; };
  const israelHM = (ms) => { const p = tzParts(ms); return `${p.hour}:${p.minute}`; };
  const fmtHM = (ms) => hmFmt.format(ms);
  const fmtHMS = (ms) => hmsFmt.format(ms);

  // ───────────────────────── errors ─────────────────────────
  class FetchError extends Error {
    constructor(kind, status) { super(kind); this.kind = kind; this.status = status; }
  }
  const ERR_TEXT = {
    offline: 'אין חיבור לרשת',
    blocked: 'אין גישה לשרת מהדפדפן (CORS / רשת)',
    timeout: 'השרת לא הגיב בזמן',
    rate: 'הגבלת קצב מהשרת — ממתין דקה',
    waf: 'חומת האש של השרת חסמה את הבקשה',
    invalid: 'התקבלה תשובה לא תקינה',
    mismatch: 'התחנות בתשובה לא תואמות',
    http: 'שגיאת שרת',
  };
  const errText = (e) => (ERR_TEXT[e.kind] || ERR_TEXT.http) + (e.kind === 'http' && e.status ? ` (${e.status})` : '');

  async function getJSON(url, init, timeoutMs) {
    if (!navigator.onLine) throw new FetchError('offline');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, { ...init, signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
    } catch (e) {
      throw new FetchError(e && e.name === 'AbortError' ? 'timeout' : (navigator.onLine ? 'blocked' : 'offline'));
    } finally { clearTimeout(timer); }
    if (res.status === 429) throw new FetchError('rate', 429);
    const text = await res.text();
    if (!res.ok) throw new FetchError(text.trimStart().startsWith('<') ? 'waf' : 'http', res.status);
    if (text.trimStart().startsWith('<')) throw new FetchError('waf', res.status);
    try { return JSON.parse(text); } catch (_) { throw new FetchError('invalid', res.status); }
  }

  // ───────────────────────── Israel Railways ─────────────────────────
  let railMode = 'post'; // 'post' = searchTrainForMobile (current), 'get' = legacy searchTrainLuzForDateTime
  function railUrl(path) {
    const full = CONFIG.rail.base + path;
    return CONFIG.rail.proxy ? CONFIG.rail.proxy + encodeURIComponent(full) : full;
  }
  function railHeaders(json) {
    const h = { Accept: 'application/json', 'Ocp-Apim-Subscription-Key': CONFIG.rail.key };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }
  async function railSearch(from, to, date, hour) {
    if (railMode === 'post') {
      try {
        return await getJSON(railUrl('/rjpa/api/v1/timetable/searchTrainForMobile'), {
          method: 'POST', headers: railHeaders(true),
          body: JSON.stringify({ methodName: 'searchTrainLuzForDateTime', fromStation: from, toStation: to,
            date, hour, systemType: '1', scheduleType: 'ByDeparture', languageId: 'Hebrew' }),
        }, CONFIG.rail.timeoutMs);
      } catch (e) {
        if (!(e.kind === 'http' && (e.status === 404 || e.status === 405))) throw e;
        railMode = 'get';
      }
    }
    const q = new URLSearchParams({ fromStation: from, toStation: to, date, hour,
      scheduleType: '1', systemType: '2', languageId: 'Hebrew' });
    return getJSON(railUrl('/rjpa/api/v1/timetable/searchTrainLuzForDateTime?' + q),
      { method: 'GET', headers: railHeaders(false) }, CONFIG.rail.timeoutMs);
  }
  /** Live delay (minutes) at the boarding station, or null when the API gives none (= schedule only). */
  function delayAtOrigin(train) {
    const pos = train.trainPosition && train.trainPosition.calcDiffMinutes;
    if (typeof pos === 'number' && isFinite(pos)) return Math.round(pos);
    const eta = train.etaDiffTimes;
    if (!Array.isArray(eta) || !eta.length) return null;
    const run = (train.routeStations || []).map((s) => +s.stationId);
    const at = run.indexOf(+train.orignStation);
    const order = [+train.orignStation, ...run.slice(0, Math.max(at, 0)).reverse(), ...run.slice(at + 1)];
    for (const id of order) {
      const hit = eta.find((x) => x && +x.stationId === id);
      if (hit && typeof hit.difMin === 'number' && isFinite(hit.difMin)) return Math.round(hit.difMin);
    }
    return null;
  }
  function stopCancelled(train, stationId) {
    const lists = [train.stopStations, train.routeStations];
    return lists.some((l) => Array.isArray(l) && l.some((s) => +s.stationId === stationId && s.cancelled === true));
  }
  function normRail(json, g) {
    const travels = json && json.result && json.result.travels;
    if (!Array.isArray(travels)) throw new FetchError('invalid');
    const out = [];
    let mismatch = 0;
    for (const t of travels) {
      const legs = t && Array.isArray(t.trains) ? t.trains : [];
      if (!legs.length) continue;
      const f = legs[0], l = legs[legs.length - 1];
      if (+f.orignStation !== g.from || +l.destinationStation !== g.to) { mismatch++; continue; }
      const sched = israelEpoch(f.departureTime || t.departureTime);
      if (!isFinite(sched)) continue;
      out.push({
        k: `${f.trainNumber}|${sched}`, t: sched, d: delayAtOrigin(f),
        p: f.originPlatform || null, n: f.trainNumber || null, x: legs.length - 1,
        c: f.isCancelled === true || stopCancelled(f, g.from),
      });
    }
    if (travels.length && !out.length && mismatch) throw new FetchError('mismatch');
    return out;
  }
  function railHour(date, now) {
    if (date !== israelDate(now)) return '00:00';
    const hm = israelHM(now);
    // The API returns the whole service day; it caches answers per coarse hour, and "12:00" is the commonly
    // cached one. Before 04:00 the hour matters (it includes the previous service day), so send it as is.
    return hm < '04:00' ? hm : '12:00';
  }
  async function fetchRail(g, now) {
    const dates = [israelDate(now)];
    const end = israelDate(now + (CONFIG.windowMin + 1) * 60_000);
    if (end !== dates[0]) dates.push(end);
    const seen = new Map();
    for (const date of dates) {
      for (const it of normRail(await railSearch(g.from, g.to, date, railHour(date, now)), g)) seen.set(it.k, it);
    }
    return { items: [...seen.values()].sort((a, b) => a.t - b.t), live: true };
  }

  // ───────────────────────── Light rail (GTFS via Open Bus Stride) ─────────────────────────
  const norm = (s) => String(s || '').replace(/קריית/g, 'קרית').trim();
  function routeEnd(r, i) { return norm(String(r.gtfs_route__route_long_name || '').split('<->')[i]); }
  async function fetchLrtGroup(g, now) {
    const q = new URLSearchParams({
      limit: '120', gtfs_stop__code: String(g.stop),
      arrival_time_from: new Date(now - 3 * 60_000).toISOString(),
      arrival_time_to: new Date(now + CONFIG.stride.aheadMin * 60_000).toISOString(),
      order_by: 'arrival_time asc',
    });
    const rows = await getJSON(`${CONFIG.stride.base}/gtfs_ride_stops/list?${q}`, { method: 'GET' }, CONFIG.stride.timeoutMs);
    if (!Array.isArray(rows)) throw new FetchError('invalid');
    const out = [];
    for (const r of rows) {
      if (!r || +r.gtfs_stop__code !== g.stop || !g.want(r)) continue;
      const t = Date.parse(r.departure_time || r.arrival_time);
      if (!isFinite(t)) continue;
      const short = String(r.gtfs_route__route_short_name || '').replace(/^R/i, '');
      out.push({ k: `${r.gtfs_ride_id}`, t, d: null, ln: short ? `R${short}` : '' });
    }
    out.sort((a, b) => a.t - b.t);
    return { items: out, live: false };
  }

  // ───────────────────────── state & persistence ─────────────────────────
  const S = {};
  for (const g of GROUPS) S[g.id] = { items: [], fetchedAt: 0, failing: false, err: null, live: false, sig: '' };
  const backoff = { rail: 0, stride: 0 };
  let lrtNextFetch = 0;
  let lastCycleOk = null; // null = no cycle yet; true/false = last cycle result
  let lastOkAt = 0;

  function persist() {
    try {
      const now = Date.now(), groups = {};
      for (const g of GROUPS) {
        const s = S[g.id];
        if (!s.fetchedAt) continue;
        groups[g.id] = { fetchedAt: s.fetchedAt, live: s.live,
          items: s.items.filter((it) => it.t + (it.d || 0) * 60_000 > now - 60_000).slice(0, 60) };
      }
      localStorage.setItem('dash:data:v1', JSON.stringify({ lastOkAt, groups }));
    } catch (_) { /* quota / private mode */ }
  }
  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem('dash:data:v1') || 'null');
      if (!saved || !saved.groups) return;
      lastOkAt = saved.lastOkAt || 0;
      for (const g of GROUPS) {
        const v = saved.groups[g.id];
        if (v && Array.isArray(v.items)) Object.assign(S[g.id], { items: v.items, fetchedAt: v.fetchedAt || 0, live: !!v.live });
      }
    } catch (_) { /* ignore corrupt cache */ }
  }

  // ───────────────────────── fetching cycle ─────────────────────────
  let busy = false;
  async function runGroup(g, src, job) {
    const s = S[g.id];
    try {
      const r = await job();
      Object.assign(s, { items: r.items, live: r.live, fetchedAt: Date.now(), failing: false, err: null });
      return true;
    } catch (e) {
      const err = e instanceof FetchError ? e : new FetchError('invalid');
      if (err.kind === 'rate') backoff[src] = Date.now() + CONFIG.rateLimitBackoffMs;
      Object.assign(s, { failing: true, err });
      return false;
    }
  }
  async function cycle(force) {
    if (busy || (document.hidden && !force)) return;
    busy = true;
    const now = Date.now();
    const jobs = [];
    if (now >= backoff.rail) {
      for (const g of GROUPS) if (g.kind === 'rail') jobs.push(runGroup(g, 'rail', () => fetchRail(g, now)));
    }
    const lrtDue = force || now >= lrtNextFetch || GROUPS.some((g) => g.kind === 'lrt' && S[g.id].failing);
    if (lrtDue && now >= backoff.stride) {
      lrtNextFetch = now + CONFIG.stride.refetchMs;
      for (const g of GROUPS) if (g.kind === 'lrt') jobs.push(runGroup(g, 'stride', () => fetchLrtGroup(g, now)));
    }
    try {
      if (jobs.length) {
        const res = await Promise.all(jobs);
        const okCount = res.filter(Boolean).length;
        lastCycleOk = okCount === res.length ? true : okCount ? 'partial' : false;
        if (okCount) lastOkAt = Date.now();
        persist();
      }
    } finally {
      busy = false;
      render();
    }
  }

  // ───────────────────────── rendering ─────────────────────────
  const $board = document.getElementById('board');
  const $clock = document.getElementById('clock');
  const $status = document.getElementById('status');
  const els = {};

  function buildBoard() {
    const frag = document.createDocumentFragment();
    for (const g of GROUPS) {
      const sec = document.createElement('section');
      sec.className = `sec ${g.kind}`;
      sec.setAttribute('aria-label', `${g.a} אל ${g.b}`);
      sec.innerHTML =
        `<div class="hd"><span class="mode">${g.kind === 'rail' ? 'רכבת' : 'רכבת קלה'}</span>` +
        `<span class="route">${g.a}<span class="arr">←</span>${g.b}</span>` +
        `<span class="tag"><span class="dot"></span><span class="tt">טוען…</span></span></div>` +
        `<div class="deps"></div>`;
      frag.appendChild(sec);
      els[g.id] = { sec, deps: sec.querySelector('.deps'), tag: sec.querySelector('.tag'), tt: sec.querySelector('.tt'), chips: [] };
    }
    $board.appendChild(frag);
  }

  const expectedAt = (it) => it.t + (it.c ? 0 : (it.d || 0) * 60_000);
  function cdText(ms) {
    const s = Math.round(ms / 1000);
    if (s <= 30) return 'עכשיו';
    if (s < 600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    return `${Math.floor(s / 60)}<span class="u">דק׳</span>`;
  }
  function ageText(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s} שנ׳`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m} דק׳` : `${Math.round(m / 60)} שע׳`;
  }
  function gridCols(el) {
    const v = getComputedStyle(el).gridTemplateColumns;
    return v && v !== 'none' ? v.split(' ').length : 4;
  }

  function chipHtml(g, it, now) {
    const exp = expectedAt(it);
    let cls = 'dep', tm = fmtHM(exp), extra = '';
    if (it.c) {
      cls += ' cancel';
      return `<div class="${cls}" data-t="${exp}" data-c="1"><div class="cd">בוטל</div><div class="tm">${fmtHM(it.t)}</div>` +
        (g.kind === 'rail' ? `<div class="meta">${it.n ? `<span>${it.n}</span>` : ''}</div>` : '') + '</div>';
    }
    if (typeof it.d === 'number' && it.d !== 0) {
      cls += it.d > 0 ? ' late' : '';
      extra = ` <span class="dl${it.d < 0 ? ' early' : ''}">${it.d > 0 ? '+' : '−'}${Math.abs(it.d)}</span>`;
    }
    if (exp - now < 5 * 60_000) cls += ' soon';
    const cd = `<div class="cd">${cdText(exp - now)}</div>`;
    if (g.kind === 'rail') {
      const meta = [];
      if (it.p) meta.push(`<b>רציף ${it.p}</b>`);
      if (it.x > 0) meta.push('<span>החלפה</span>');
      else if (it.n) meta.push(`<span>${it.n}</span>`);
      return `<div class="${cls}" data-t="${exp}">${cd}<div class="tm">${tm}${extra}</div><div class="meta">${meta.join('')}</div></div>`;
    }
    return `<div class="${cls}" data-t="${exp}">${cd}<div class="tm">${tm}</div><div class="ln">${it.ln}</div></div>`;
  }

  function renderGroup(g, now) {
    const s = S[g.id], e = els[g.id];
    const horizon = now + CONFIG.windowMin * 60_000;
    const vis = s.items.filter((it) => { const x = expectedAt(it); return x >= now - 20_000 && x <= horizon; });
    const later = s.items.find((it) => !it.c && expectedAt(it) > horizon);
    const staleMs = g.kind === 'rail' ? CONFIG.rail.staleMs : CONFIG.stride.staleMs;
    const hasData = s.fetchedAt > 0;
    const age = now - s.fetchedAt;
    const stale = hasData && (s.failing || age > staleMs);

    // header tag
    let tagCls = 'tag', tagTxt;
    if (!hasData) { tagCls += s.err ? ' err' : ''; tagTxt = s.err ? 'שגיאה' : 'טוען…'; }
    else if (stale) { tagCls += ' stale'; tagTxt = `שמור · לפני ${ageText(age)}`; }
    else if (g.kind === 'rail' && vis.some((it) => typeof it.d === 'number')) { tagCls += ' live'; tagTxt = 'זמן אמת'; }
    else tagTxt = 'לפי לוח זמנים';
    if (e.tag.className !== tagCls) e.tag.className = tagCls;
    if (e.tt.textContent !== tagTxt) e.tt.textContent = tagTxt;
    e.sec.classList.toggle('isstale', stale);

    const cols = gridCols(e.deps);
    const sig = [vis.map((it) => `${it.k}:${it.d}:${it.p}:${it.c ? 1 : 0}`).join(','), hasData, s.err && s.err.kind,
      later && later.k, cols, Math.floor((now) / 60_000) * (vis.length ? 0 : 1)].join('|');
    if (sig === s.sig) return;
    s.sig = sig;

    let html = '', rows = 1;
    if (!hasData) {
      html = s.err
        ? `<div class="empty err">${errText(s.err)}<small>מנסה שוב אוטומטית</small></div>`
        : '<div class="empty"><small>טוען נתונים…</small></div>';
    } else if (!vis.length) {
      const nxt = later ? `הבאה: ${fmtHM(expectedAt(later))}` :
        (g.kind === 'rail' ? 'אין רכבות נוספות היום' : 'אין נסיעות מתוכננות בשעתיים הקרובות');
      html = `<div class="empty">אין יציאות בשעה הקרובה<small>${nxt}</small></div>`;
      if (s.err) html = `<div class="empty">אין יציאות בשעה הקרובה<small>${errText(s.err)}</small></div>`;
    } else {
      // Fit everything in: one row normally; more rows (denser) when needed. Never silently drop.
      let list = vis;
      const maxRows = g.kind === 'rail' ? 2 : 3;
      const cap = cols * maxRows;
      let more = 0;
      if (list.length > cap) { more = list.length - (cap - 1); list = list.slice(0, cap - 1); }
      html = list.map((it) => chipHtml(g, it, now)).join('') + (more ? `<div class="dep more">+${more}</div>` : '');
      rows = Math.ceil((list.length + (more ? 1 : 0)) / cols);
    }
    // Every chip row on the screen gets the same height: sections grow in proportion to their rows.
    e.deps.style.gridTemplateRows = `repeat(${rows}, minmax(0,1fr))`;
    e.sec.style.setProperty('--rows', String(rows));
    e.sec.classList.toggle('dense', rows > 1);
    e.deps.innerHTML = html;
    e.chips = [...e.deps.querySelectorAll('.dep[data-t]:not([data-c])')].map((el) => ({
      el, cd: el.firstElementChild, t: +el.dataset.t, last: '',
    }));
  }

  function renderStatus(now) {
    let cls = 'dot', txt;
    if (!navigator.onLine) { cls += ' bad'; txt = lastOkAt ? `לא מקוון · ${fmtHMS(lastOkAt)}` : 'לא מקוון'; }
    else if (lastCycleOk === null) { txt = 'מתחבר…'; }
    else {
      const failing = GROUPS.filter((g) => S[g.id].failing).length;
      if (!failing) { cls += ' ok'; txt = `עודכן ${fmtHMS(lastOkAt)}`; }
      else if (failing < GROUPS.length) { cls += ' warn'; txt = `חלקי · ${fmtHMS(lastOkAt)}`; }
      else { cls += ' bad'; txt = lastOkAt ? `שגיאה · ${fmtHMS(lastOkAt)}` : 'שגיאת חיבור'; }
    }
    const html = `<span class="${cls}"></span><span>${txt}</span>`;
    if ($status.innerHTML !== html) $status.innerHTML = html;
  }

  function render() {
    const now = Date.now();
    for (const g of GROUPS) renderGroup(g, now);
    renderStatus(now);
  }

  function tick() {
    const now = Date.now();
    const p = tzParts(now);
    const clock = `${p.hour}:${p.minute}<small>:${p.second}</small>`;
    if ($clock.innerHTML !== clock) $clock.innerHTML = clock;
    for (const g of GROUPS) {
      renderGroup(g, now); // cheap: rebuilds only when the visible set changes
      for (const c of els[g.id].chips) {
        const txt = cdText(c.t - now);
        if (txt !== c.last) {
          c.cd.innerHTML = txt; c.last = txt;
          c.el.classList.toggle('soon', c.t - now < 5 * 60_000);
        }
      }
    }
    renderStatus(now);
  }

  // ───────────────────────── boot ─────────────────────────
  buildBoard();
  restore();
  tick();
  cycle(true);
  setInterval(() => cycle(false), CONFIG.refreshMs);
  // Align the 1 s ticker to wall-clock seconds so countdowns change together with the clock.
  setTimeout(() => { tick(); setInterval(tick, 1000); }, 1000 - (Date.now() % 1000) + 5);

  document.addEventListener('visibilitychange', () => { if (!document.hidden) { tick(); cycle(true); } });
  window.addEventListener('online', () => cycle(true));
  window.addEventListener('offline', () => render());
  window.addEventListener('pageshow', (e) => { if (e.persisted) { tick(); cycle(true); } });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
  }
})();
