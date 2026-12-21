/* ==========================================================
   Circular Workout Tracker — application logic (vanilla JS)

   Sections:
     1. Constants & small helpers
     2. DateUtil   – local-date helpers (ISO "YYYY-MM-DD" strings)
     3. GistSync   – GitHub Gist read/write sync + local config
     4. Store      – data model, LocalStorage persistence, validation
     5. Geo        – SVG circle geometry helpers
     6. Views      – Daily / Monthly / Yearly SVG + toolbar + manager markup
     7. UI         – tooltips, toasts, render loop, event wiring
   ========================================================== */
(() => {
  'use strict';

  /* ---------- 1. Constants & helpers ---------- */

  const STORAGE_KEY = 'circularWorkoutTracker.v1';
  const GIST_META_KEY = 'circularWorkoutTracker.gist.v1';
  const GIST_FILENAME = 'circular-workout-tracker.json';
  const GIST_CONFIG = {
    gistId: '', // Optional default Gist ID (can also be set per-device)
    debounceMs: 1200,
  };

  const STATUSES = ['complete', 'missed', 'skipped'];
  const STATUS_META = {
    complete: { label: 'Complete', fill: 'url(#pat-complete)', solid: '#2563eb' },
    missed:   { label: 'Missed',   fill: 'url(#pat-missed)',   solid: '#dc2626' },
    skipped:  { label: 'Skipped',  fill: 'url(#pat-skipped)',  solid: '#ec4899' },
  };
  const PRIORITY_LABELS = { 1: '1x Normal', 2: '2x High', 3: '3x Critical' };
  const NEUTRAL = '#eef1f5';
  const NEUTRAL_Y = '#e6eaf0';
  const VIEWS = ['daily', 'monthly', 'yearly'];
  const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const MONTH_SHORT = MONTH_NAMES.map(n => n.slice(0, 3));
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const WEEKDAYS_SHORT = WEEKDAYS.map(n => n.slice(0, 3));
  const MONTH_COLORS = ['#3b82f6', '#6366f1', '#8b5cf6', '#d946ef', '#ec4899', '#f43f5e',
                        '#f97316', '#eab308', '#84cc16', '#10b981', '#06b6d4', '#0ea5e9'];
  const MIN_YEAR = 1900, MAX_YEAR = 2200;
  const BAD_KEYS = ['__proto__', 'constructor', 'prototype'];

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const f = n => Math.round(n * 100) / 100;
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const trunc = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)).trimEnd() + '…' : s);
  const normPriority = v => {
    const n = Number(v);
    return Number.isInteger(n) ? clamp(n, 1, 3) : 1;
  };

  /* ---------- 2. DateUtil ---------- */

  const DateUtil = {
    pad: n => String(n).padStart(2, '0'),
    iso(y, m, d) { return `${y}-${DateUtil.pad(m + 1)}-${DateUtil.pad(d)}`; },
    parse(s) {
      const mt = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof s === 'string' ? s : '');
      if (!mt) return null;
      const y = +mt[1], m = +mt[2] - 1, d = +mt[3];
      const dt = new Date(y, m, d);
      if (dt.getFullYear() !== y || dt.getMonth() !== m || dt.getDate() !== d) return null;
      if (y < MIN_YEAR || y > MAX_YEAR) return null;
      return { y, m, d };
    },
    daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); },
    today() { const t = new Date(); return DateUtil.iso(t.getFullYear(), t.getMonth(), t.getDate()); },
    addDays(s, n) {
      const p = DateUtil.parse(s);
      const dt = new Date(p.y, p.m, p.d + n);
      if (dt.getFullYear() < MIN_YEAR || dt.getFullYear() > MAX_YEAR) return s;
      return DateUtil.iso(dt.getFullYear(), dt.getMonth(), dt.getDate());
    },
    weekday(y, m, d) { return new Date(y, m, d).getDay(); },
    short(s) { const p = DateUtil.parse(s); return `${WEEKDAYS_SHORT[DateUtil.weekday(p.y, p.m, p.d)]} ${p.d} ${MONTH_SHORT[p.m]} ${p.y}`; },
    long(s) { const p = DateUtil.parse(s); return `${WEEKDAYS[DateUtil.weekday(p.y, p.m, p.d)]}, ${p.d} ${MONTH_NAMES[p.m]} ${p.y}`; },
  };

  /* ---------- 3. GistSync ---------- */

  const GistSync = (() => {
    let meta = {
      gistId: GIST_CONFIG.gistId,
      token: '',
      lastSyncedAt: null,
      remoteUpdatedAt: null,
      status: 'idle',
      lastError: '',
    };
    let pushTimer = null;
    let inFlight = false;
    let queuedPush = false;
    let onStatusChange = () => {};
    let onRemoteData = null;

    function loadMeta() {
      try {
        const raw = JSON.parse(localStorage.getItem(GIST_META_KEY) || 'null');
        if (raw && typeof raw === 'object') {
          meta.gistId = typeof raw.gistId === 'string' && raw.gistId.trim() ? raw.gistId.trim() : GIST_CONFIG.gistId;
          meta.token = typeof raw.token === 'string' ? raw.token.trim() : '';
          meta.lastSyncedAt = typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : null;
          meta.remoteUpdatedAt = typeof raw.remoteUpdatedAt === 'string' ? raw.remoteUpdatedAt : null;
        }
      } catch (_) { /* ignore */ }
      return getConfig();
    }

    function saveConfig({ gistId, token }) {
      meta.gistId = String(gistId || '').trim();
      meta.token = String(token || '').trim();
      meta.lastError = '';
      try {
        localStorage.setItem(GIST_META_KEY, JSON.stringify({
          gistId: meta.gistId,
          token: meta.token,
          lastSyncedAt: meta.lastSyncedAt,
          remoteUpdatedAt: meta.remoteUpdatedAt,
        }));
      } catch (_) { /* ignore */ }
      emit();
    }

    function getConfig() {
      return {
        gistId: meta.gistId,
        token: meta.token,
        lastSyncedAt: meta.lastSyncedAt,
        remoteUpdatedAt: meta.remoteUpdatedAt,
        status: meta.status,
        lastError: meta.lastError,
        configured: Boolean(meta.gistId && meta.token),
      };
    }

    function emit() { onStatusChange(getConfig()); }

    function headers(includeJson = false) {
      const h = { Accept: 'application/vnd.github+json' };
      if (meta.token) h.Authorization = `Bearer ${meta.token}`;
      if (includeJson) h['Content-Type'] = 'application/json';
      return h;
    }

    function extractPayload(gistJson) {
      const files = gistJson && gistJson.files;
      if (!files || typeof files !== 'object') return null;
      const target = files[GIST_FILENAME] || Object.values(files).find(fObj => fObj && typeof fObj.content === 'string');
      if (!target || typeof target.content !== 'string') return null;
      try {
        return JSON.parse(target.content);
      } catch (_) {
        throw new Error('Gist file does not contain valid JSON.');
      }
    }

    async function pull({ apply = true } = {}) {
      if (!meta.gistId) return { ok: false, reason: 'missing-gist-id' };
      meta.status = 'syncing';
      meta.lastError = '';
      emit();
      try {
        const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(meta.gistId)}?t=${Date.now()}`, {
          method: 'GET',
          headers: headers(false),
          cache: 'no-store',
        });
        if (!res.ok) throw new Error(`GitHub GET failed (${res.status})`);
        const gistJson = await res.json();
        const payload = extractPayload(gistJson);
        meta.remoteUpdatedAt = gistJson.updated_at || meta.remoteUpdatedAt;
        meta.lastSyncedAt = new Date().toISOString();
        meta.status = 'synced';
        saveConfig({ gistId: meta.gistId, token: meta.token });
        if (apply && payload && typeof onRemoteData === 'function') {
          onRemoteData(payload);
        }
        return { ok: true, payload, updatedAt: gistJson.updated_at };
      } catch (err) {
        meta.status = 'error';
        meta.lastError = err.message || 'Failed to read Gist.';
        emit();
        return { ok: false, error: meta.lastError };
      }
    }

    async function pushNow(payloadObj) {
      if (!meta.gistId || !meta.token) return { ok: false, reason: 'not-configured' };
      if (inFlight) { queuedPush = true; return { ok: true, queued: true }; }

      inFlight = true;
      meta.status = 'syncing';
      meta.lastError = '';
      emit();

      try {
        const body = {
          files: {
            [GIST_FILENAME]: {
              content: JSON.stringify(payloadObj, null, 2),
            },
          },
        };
        const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(meta.gistId)}`, {
          method: 'PATCH',
          headers: headers(true),
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`GitHub PATCH failed (${res.status})`);
        const gistJson = await res.json();
        meta.remoteUpdatedAt = gistJson.updated_at || new Date().toISOString();
        meta.lastSyncedAt = new Date().toISOString();
        meta.status = 'synced';
        saveConfig({ gistId: meta.gistId, token: meta.token });
        return { ok: true, updatedAt: gistJson.updated_at };
      } catch (err) {
        meta.status = 'error';
        meta.lastError = err.message || 'Failed to write Gist.';
        emit();
        return { ok: false, error: meta.lastError };
      } finally {
        inFlight = false;
        if (queuedPush) {
          queuedPush = false;
          schedulePush(() => payloadObj, 200);
        }
      }
    }

    function schedulePush(getPayload, delay = GIST_CONFIG.debounceMs) {
      if (!meta.gistId || !meta.token) return;
      clearTimeout(pushTimer);
      pushTimer = setTimeout(() => {
        pushNow(getPayload());
      }, delay);
    }

    return {
      loadMeta,
      saveConfig,
      getConfig,
      pull,
      pushNow,
      schedulePush,
      set onStatusChange(fn) { onStatusChange = fn; },
      set onRemoteData(fn) { onRemoteData = fn; },
    };
  })();

  /* ---------- 4. Store ---------- */

  const Store = (() => {
    let state = null;
    let seq = 0;
    let loadWarning = null;
    let saveErrorShown = false;
    let onSaveError = () => {};
    let onMutate = () => {};

    const uid = () => 'w' + Date.now().toString(36) + (seq++).toString(36) + Math.random().toString(36).slice(2, 5);

    function defaults() {
      const today = DateUtil.today();
      const p = DateUtil.parse(today);
      const names = ['Morning Run', 'Strength Training', 'Yoga & Stretching', 'Core Workout', 'Cycling'];
      return {
        version: 1,
        workouts: names.map(name => ({ id: uid(), name, priority: 1 })),
        records: {},
        prefs: { view: 'daily', date: today, viewYear: p.y, viewMonth: p.m, status: 'complete' },
      };
    }

    function sanitize(raw) {
      const d = defaults();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;

      let workouts;
      if (Array.isArray(raw.workouts)) {
        const seen = new Set();
        workouts = [];
        raw.workouts.forEach(w => {
          if (!w || typeof w !== 'object') return;
          const id = typeof w.id === 'string' ? w.id.trim() : '';
          const name = typeof w.name === 'string' ? w.name.trim().slice(0, 60) : '';
          if (!id || !name || seen.has(id) || BAD_KEYS.includes(id)) return;
          seen.add(id);
          workouts.push({ id, name, priority: normPriority(w.priority) });
        });
      } else {
        workouts = d.workouts;
      }
      const ids = new Set(workouts.map(w => w.id));

      const records = {};
      if (raw.records && typeof raw.records === 'object' && !Array.isArray(raw.records)) {
        Object.keys(raw.records).forEach(date => {
          const val = raw.records[date];
          if (!DateUtil.parse(date) || !val || typeof val !== 'object') return;
          const out = {};
          Object.keys(val).forEach(wid => {
            if (!ids.has(wid)) return;
            const s = val[wid];
            if (s === null || STATUSES.includes(s)) out[wid] = s;
          });
          if (Object.keys(out).length) records[date] = out;
        });
      }

      const p = raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {};
      const date = DateUtil.parse(p.date) ? p.date : d.prefs.date;
      const dp = DateUtil.parse(date);
      const prefs = {
        view: VIEWS.includes(p.view) ? p.view : 'daily',
        date,
        viewYear: Number.isInteger(p.viewYear) && p.viewYear >= MIN_YEAR && p.viewYear <= MAX_YEAR ? p.viewYear : dp.y,
        viewMonth: Number.isInteger(p.viewMonth) && p.viewMonth >= 0 && p.viewMonth <= 11 ? p.viewMonth : dp.m,
        status: STATUSES.includes(p.status) ? p.status : 'complete',
      };
      return { version: 1, workouts, records, prefs };
    }

    function readRaw() {
      let txt = null;
      try { txt = localStorage.getItem(STORAGE_KEY); } catch (e) { return { raw: null, warning: 'Browser storage is unavailable, so changes will not be kept after you close this page.' }; }
      if (!txt) return { raw: null, warning: null };
      try {
        return { raw: JSON.parse(txt), warning: null };
      } catch (e) {
        try { localStorage.setItem(STORAGE_KEY + '.corrupt', txt); } catch (e2) { /* ignore */ }
        return { raw: null, warning: 'Saved data could not be read, so the tracker started fresh. A copy of the old data was kept in browser storage.' };
      }
    }

    function load() {
      const { raw, warning } = readRaw();
      state = sanitize(raw);
      loadWarning = warning;
      return state;
    }

    function reloadData() {
      const { raw } = readRaw();
      if (!raw) return;
      const next = sanitize(raw);
      state.workouts = next.workouts;
      state.records = next.records;
    }

    function save({ sync = false } = {}) {
      let ok = false;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        ok = true;
      } catch (e) {
        if (!saveErrorShown) { saveErrorShown = true; onSaveError(); }
      }
      if (ok && sync) onMutate();
      return ok;
    }

    function dataPayload() {
      return {
        app: 'circular-workout-tracker',
        version: 1,
        updatedAt: new Date().toISOString(),
        workouts: state.workouts,
        records: state.records,
      };
    }

    function applyRemoteData(raw) {
      const next = sanitize(raw);
      state.workouts = next.workouts;
      state.records = next.records;
      save({ sync: false });
    }

    function getStatus(date, wid) {
      const r = state.records[date];
      const s = r ? r[wid] : null;
      return STATUSES.includes(s) ? s : null;
    }

    function setStatus(date, wid, status) {
      if (!DateUtil.parse(date) || !state.workouts.some(w => w.id === wid)) return;
      if (status !== null && !STATUSES.includes(status)) return;
      if (!state.records[date]) state.records[date] = {};
      state.records[date][wid] = status;
      save({ sync: true });
    }

    function addWorkout(name, priority = 1) {
      const clean = String(name).trim().slice(0, 60);
      if (!clean) return null;
      const w = { id: uid(), name: clean, priority: normPriority(priority) };
      state.workouts.push(w);
      save({ sync: true });
      return w;
    }

    function renameWorkout(id, name) {
      const w = state.workouts.find(x => x.id === id);
      const clean = String(name).trim().slice(0, 60);
      if (!w || !clean) return false;
      w.name = clean;
      save({ sync: true });
      return true;
    }

    function setPriority(id, priority) {
      const w = state.workouts.find(x => x.id === id);
      if (!w) return false;
      w.priority = normPriority(priority);
      save({ sync: true });
      return true;
    }

    function moveWorkout(id, dir) {
      const i = state.workouts.findIndex(w => w.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= state.workouts.length) return;
      [state.workouts[i], state.workouts[j]] = [state.workouts[j], state.workouts[i]];
      save({ sync: true });
    }

    function removeWorkout(id) {
      state.workouts = state.workouts.filter(w => w.id !== id);
      Object.keys(state.records).forEach(date => {
        delete state.records[date][id];
        if (!Object.keys(state.records[date]).length) delete state.records[date];
      });
      save({ sync: true });
    }

    function replaceAll(next) { state = sanitize(next); save({ sync: true }); }
    function reset() { state = defaults(); save({ sync: true }); }
    function exportJSON() {
      return JSON.stringify({ app: 'circular-workout-tracker', exportedAt: new Date().toISOString(), ...state }, null, 2);
    }

    return {
      get state() { return state; },
      get loadWarning() { return loadWarning; },
      set onSaveError(fn) { onSaveError = fn; },
      set onMutate(fn) { onMutate = fn; },
      load, reloadData, save, sanitize, dataPayload, applyRemoteData,
      getStatus, setStatus, addWorkout, renameWorkout, setPriority, moveWorkout, removeWorkout,
      replaceAll, reset, exportJSON,
    };
  })();

  /* ---------- Derived data shared by several views ---------- */

  function dayAgg(iso) {
    const { workouts } = Store.state;
    const counts = { complete: 0, missed: 0, skipped: 0 };
    const scores = { complete: 0, missed: 0, skipped: 0 };
    let totalWeight = 0;

    workouts.forEach(w => {
      const p = normPriority(w.priority);
      totalWeight += p;
      const s = Store.getStatus(iso, w.id);
      if (!s) return;
      counts[s]++;
      if (s === 'complete') {
        scores.complete += p;
      } else if (s === 'missed') {
        scores.missed += p * 1.35;
      } else if (s === 'skipped') {
        // High-priority skips push red weight harder than lower-priority misses
        scores.skipped += p;
        scores.missed += p * (p >= 2 ? 1.5 : 0.6);
      }
    });

    const marked = counts.complete + counts.missed + counts.skipped;
    if (!marked) return { status: null, alpha: 1, counts, total: workouts.length };

    let dom = 'complete';
    STATUSES.forEach(s => { if (scores[s] > scores[dom]) dom = s; });

    const denom = totalWeight || 1;
    const alpha = clamp(0.55 + 0.45 * (scores[dom] / denom), 0.55, 1);
    return { status: dom, alpha, counts, total: workouts.length };
  }
  const countsText = c => `${c.complete} complete · ${c.missed} missed · ${c.skipped} skipped`;
  const statusLabel = s => (s ? STATUS_META[s].label : 'Not marked');

  /* ---------- 5. Geo ---------- */

  const Geo = {
    pt(cx, cy, r, deg) { const a = deg * Math.PI / 180; return [cx + r * Math.sin(a), cy - r * Math.cos(a)]; },
    sector(cx, cy, rIn, rOut, a0, a1) {
      const [x1, y1] = Geo.pt(cx, cy, rOut, a0), [x2, y2] = Geo.pt(cx, cy, rOut, a1);
      const [x3, y3] = Geo.pt(cx, cy, rIn, a1), [x4, y4] = Geo.pt(cx, cy, rIn, a0);
      const large = (a1 - a0) > 180 ? 1 : 0;
      return `M${f(x1)} ${f(y1)}A${f(rOut)} ${f(rOut)} 0 ${large} 1 ${f(x2)} ${f(y2)}` +
             `L${f(x3)} ${f(y3)}A${f(rIn)} ${f(rIn)} 0 ${large} 0 ${f(x4)} ${f(y4)}Z`;
    },
    arc(cx, cy, r, a0, a1, clockwise) {
      const [x1, y1] = Geo.pt(cx, cy, r, clockwise ? a0 : a1);
      const [x2, y2] = Geo.pt(cx, cy, r, clockwise ? a1 : a0);
      return `M${f(x1)} ${f(y1)}A${f(r)} ${f(r)} 0 0 ${clockwise ? 1 : 0} ${f(x2)} ${f(y2)}`;
    },
  };

  const paint = s => (s ? STATUS_META[s].fill : NEUTRAL);

  function boost() {
    const stage = $('#stage');
    const w = (stage && stage.clientWidth) || 900;
    const h = (stage && stage.clientHeight > 50 && stage.clientHeight) || 700;
    const daily = Store.state && Store.state.prefs.view === 'daily';
    const size = Math.min(daily ? Math.min(w, h * 1.7) : Math.min(w, h), 800);
    return clamp(640 / size, 1, 1.8);
  }

  /* ---------- 6. Views ---------- */

  function dailyMarkup() {
    const { workouts, prefs } = Store.state;
    const date = prefs.date;
    const p = DateUtil.parse(date);
    const n = workouts.length;
    const b = boost();
    const r0 = 64;
    const band = n ? Math.min(64, Math.max(24, 320 / n)) : 64;
    const R = r0 + Math.max(n, 1) * band;
    const stageW = ($('#stage') && $('#stage').clientWidth) || 900;
    const L = stageW < 600 ? 262 : 310;
    const vbX = -L, vbY = -R - 6, vbW = L + R + 8, vbH = R + 12;
    const fs = Math.max(9, Math.min(band * 0.55, (stageW < 600 ? 13.5 : 16) * b));
    const maxChars = Math.floor((L - 30) / (fs * 0.58));

    let s = `<svg class="circle-svg daily-svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" role="group" aria-label="Workout sector for ${esc(DateUtil.long(date))}">`;

    if (!n) {
      s += `<path class="cell" style="cursor:default" d="${Geo.sector(0, 0, r0, R, 0, 90)}" fill="${NEUTRAL}"/>`;
      s += `<g class="wname" data-action="open-manage" data-tip="Add workouts" tabindex="0" role="button" aria-label="Add workouts">` +
           `<rect class="hit" x="${-L}" y="${f(-R * 0.5 - 30)}" width="${L + r0}" height="60"/>` +
           `<text class="empty-link" x="-12" y="${f(-R * 0.5)}" text-anchor="end" font-size="${f(fs * 1.1)}">Add a workout</text></g>`;
    }

    workouts.forEach((w, i) => {
      const rOut = R - i * band, rIn = rOut - band;
      const st = Store.getStatus(date, w.id);
      const tip = `${w.name} (${PRIORITY_LABELS[normPriority(w.priority)]})\n${DateUtil.short(date)} — ${statusLabel(st)}`;
      s += `<path class="cell" d="${Geo.sector(0, 0, rIn, rOut, 0, 90)}" fill="${paint(st)}" data-action="mark" data-wid="${esc(w.id)}" ` +
           `data-tip="${esc(tip)}" tabindex="0" role="button" aria-label="${esc(w.name + ': ' + statusLabel(st) + '. Activate to apply ' + STATUS_META[prefs.status].label)}"/>`;
    });

    workouts.forEach((w, i) => {
      const rOut = R - i * band, rIn = rOut - band;
      const st = Store.getStatus(date, w.id);
      const ym = -(rIn + band / 2);
      s += `<g class="wname" data-action="open-manage" data-wid="${esc(w.id)}" data-tip="${esc('Edit “' + w.name + '” or manage workouts')}" tabindex="0" role="button" aria-label="Manage workout ${esc(w.name)}">` +
           `<rect class="hit" x="${-L}" y="${f(ym - band / 2)}" width="${L}" height="${f(band)}"/>` +
           `<line class="guide" x1="0" y1="${f(ym)}" x2="${-L + 10}" y2="${f(ym)}"/>` +
           `<circle class="guide-dot" cx="0" cy="${f(ym)}" r="3"/>` +
           `<text class="wlabel" x="-12" y="${f(ym - 5)}" text-anchor="end" font-size="${f(fs)}">${esc(trunc(w.name, maxChars))}</text>`;
      if (band >= fs * 2.7) {
        s += `<text class="wstatus st-${st || 'none'}" x="-12" y="${f(ym + fs * 0.95 + 2)}" text-anchor="end" font-size="${f(fs * 0.8)}">${statusLabel(st)}</text>`;
      }
      s += `</g>`;
    });

    s += `<g class="day-center" data-action="open-month-of-day" data-tip="${esc('Back to ' + MONTH_NAMES[p.m] + ' ' + p.y)}" tabindex="0" role="button" aria-label="Back to ${MONTH_NAMES[p.m]} ${p.y}">` +
         `<path class="inner-disc" d="${Geo.sector(0, 0, 0, r0 - 4, 0, 90)}"/>` +
         `<text class="inner-day" x="24" y="-33" text-anchor="middle" dominant-baseline="central" font-size="28">${p.d}</text>` +
         `<text class="inner-mon" x="24" y="-13" text-anchor="middle" dominant-baseline="central" font-size="12">${MONTH_SHORT[p.m].toUpperCase()}</text></g>`;

    s += `<path class="outline" d="${Geo.sector(0, 0, r0, R, 0, 90)}"/>`;
    s += `<path class="hover-outline" d=""/></svg>`;
    return s;
  }

  function monthlyMarkup() {
    const { workouts, prefs } = Store.state;
    const y = prefs.viewYear, m = prefs.viewMonth;
    const dim = DateUtil.daysInMonth(y, m);
    const n = workouts.length, rows = Math.max(n, 1);
    const C = 400, R = 326, r0 = 112;
    const band = (R - r0) / rows;
    const step = 270 / 31;
    const b = boost();
    const today = DateUtil.today();
    const dayFs = 11 * b;
    const numR = R + 10 + 9 * b;
    const fs = Math.max(8, Math.min(14 * b, band * 0.62));
    const maxChars = Math.floor(300 / (fs * 0.58));

    let s = `<svg class="circle-svg monthly-svg" viewBox="24 24 752 752" role="group" aria-label="${MONTH_NAMES[m]} ${y} tracker">`;

    if (dim < 31) s += `<path class="inactive" d="${Geo.sector(C, C, r0, R, dim * step, 270)}"/>`;

    for (let d = 1; d <= dim; d++) {
      const iso = DateUtil.iso(y, m, d);
      const a0 = (d - 1) * step, a1 = d * step;
      for (let k = 0; k < rows; k++) {
        const rOut = R - k * band, rIn = rOut - band;
        const w = workouts[k];
        const st = w ? Store.getStatus(iso, w.id) : null;
        const tip = w ? `${w.name}\n${DateUtil.short(iso)} — ${statusLabel(st)}` : `${DateUtil.short(iso)}\nNo workouts yet`;
        s += `<path class="cell" d="${Geo.sector(C, C, rIn, rOut, a0, a1)}" fill="${paint(st)}" data-action="open-day" data-date="${iso}" data-tip="${esc(tip)}"/>`;
      }
    }

    workouts.forEach((w, k) => {
      const rMid = R - k * band - band / 2;
      const y0 = C - rMid;
      s += `<line class="guide" x1="${C}" y1="${f(y0)}" x2="${C - R - 10}" y2="${f(y0)}"/>`;
      s += `<circle class="guide-dot" cx="${C}" cy="${f(y0)}" r="3"/>`;
      s += `<text class="wlabel" x="${C - 12}" y="${f(y0 - 4)}" text-anchor="end" font-size="${f(fs)}">${esc(trunc(w.name, maxChars))}</text>`;
    });
    if (!n) s += `<text class="empty-msg" x="${C - 12}" y="${C - R / 2}" text-anchor="end">Add workouts in the Daily view</text>`;

    const sp = DateUtil.parse(prefs.date);
    if (sp && sp.y === y && sp.m === m) {
      s += `<path class="sel-outline" d="${Geo.sector(C, C, r0, R, (sp.d - 1) * step, sp.d * step)}"/>`;
    }

    for (let d = 1; d <= dim; d++) {
      const iso = DateUtil.iso(y, m, d);
      const [x, yy] = Geo.pt(C, C, numR, (d - 0.5) * step);
      const cls = 'daynum' + (iso === today ? ' is-today' : '') + (iso === prefs.date ? ' is-selected' : '');
      const agg = dayAgg(iso);
      const tip = `${DateUtil.short(iso)}\n${agg.status ? countsText(agg.counts) : 'Nothing recorded'}`;
      s += `<g class="${cls}" data-action="open-day" data-date="${iso}" data-tip="${esc(tip)}" tabindex="0" role="button" aria-label="Open ${esc(DateUtil.long(iso))}">` +
           `<circle cx="${f(x)}" cy="${f(yy)}" r="${f(dayFs * 0.95)}"/>` +
           `<text x="${f(x)}" y="${f(yy)}" text-anchor="middle" dominant-baseline="central" font-size="${f(dayFs)}">${d}</text></g>`;
    }

    s += `<g class="center-link" data-action="open-year" data-tip="${esc('Open the ' + y + ' overview')}" tabindex="0" role="button" aria-label="Open yearly view for ${y}">` +
         `<circle cx="${C}" cy="${C}" r="${r0 - 10}"/>` +
         `<text class="center-month" x="${C}" y="${C - 8}" text-anchor="middle" dominant-baseline="central" font-size="30">${MONTH_NAMES[m]}</text>` +
         `<text class="center-year" x="${C}" y="${C + 24}" text-anchor="middle" dominant-baseline="central" font-size="19">${y}</text>` +
         `<text class="center-hint" x="${C}" y="${C + 50}" text-anchor="middle" dominant-baseline="central" font-size="12">all months &#8250;</text></g>`;

    s += `<path class="hover-outline" d=""/></svg>`;
    return s;
  }

  function yearlyMarkup() {
    const { prefs } = Store.state;
    const y = prefs.viewYear;
    const b = boost();
    const labelFs = Math.min(17 * b, 25);
    const rBgIn = 250, rBgOut = 432, rLabIn = 438, rLabOut = 474, rHeatOut = 424, rowH = 28;
    const now = DateUtil.parse(DateUtil.today());
    const totals = { complete: 0, missed: 0, skipped: 0 };
    let defs = '', body = '';

    for (let m = 0; m < 12; m++) {
      const a0 = m * 30 + 1.5, a1 = m * 30 + 28.5, mid = m * 30 + 15;
      const dim = DateUtil.daysInMonth(y, m);
      const first = (new Date(y, m, 1).getDay() + 6) % 7;
      const colW = (a1 - a0 - 3) / 7;
      const mt = { complete: 0, missed: 0, skipped: 0 };
      let cells = '';

      for (let d = 1; d <= dim; d++) {
        const iso = DateUtil.iso(y, m, d);
        const agg = dayAgg(iso);
        STATUSES.forEach(st => { mt[st] += agg.counts[st]; totals[st] += agg.counts[st]; });
        const idx = first + d - 1, col = idx % 7, row = Math.floor(idx / 7);
        const rOut = rHeatOut - row * rowH, rIn = rOut - rowH;
        const ca0 = a0 + 1.5 + col * colW, ca1 = ca0 + colW;
        const fill = agg.status ? STATUS_META[agg.status].solid : NEUTRAL_Y;
        const op = agg.status ? agg.alpha : 1;
        const tip = `${DateUtil.short(iso)}\n${agg.status ? countsText(agg.counts) : 'Nothing recorded'}`;
        cells += `<path class="ycell" d="${Geo.sector(0, 0, rIn, rOut, ca0, ca1)}" fill="${fill}" fill-opacity="${f(op)}" data-tip="${esc(tip)}"/>`;
      }

      const bottom = mid > 90 && mid < 270;
      const rMidLabel = (rLabIn + rLabOut) / 2;
      const rBase = bottom ? rMidLabel + labelFs * 0.35 : rMidLabel - labelFs * 0.35;
      defs += `<path id="arc-m${m}" d="${Geo.arc(0, 0, rBase, a0, a1, !bottom)}"/>`;

      const isCurrent = now.y === y && now.m === m;
      const tip = `${MONTH_NAMES[m]} ${y}\n${countsText(mt)}`;
      body += `<g class="month${isCurrent ? ' is-current' : ''}" data-action="open-month" data-month="${m}" data-tip="${esc(tip)}" tabindex="0" role="button" aria-label="Open ${MONTH_NAMES[m]} ${y}">` +
              `<path class="month-bg" d="${Geo.sector(0, 0, rBgIn, rBgOut, a0, a1)}"/>` +
              cells +
              `<path class="month-label" d="${Geo.sector(0, 0, rLabIn, rLabOut, a0, a1)}" fill="${MONTH_COLORS[m]}"/>` +
              `<text class="month-label-text" font-size="${f(labelFs)}"><textPath href="#arc-m${m}" startOffset="50%" text-anchor="middle">${MONTH_NAMES[m]}</textPath></text>` +
              `</g>`;
    }

    const centre =
      `<text class="y-year" x="0" y="-18" text-anchor="middle" dominant-baseline="central" font-size="84">${y}</text>` +
      `<text class="y-stat" x="0" y="42" text-anchor="middle" dominant-baseline="central" font-size="24">${totals.complete} complete</text>` +
      `<text class="y-sub" x="0" y="76" text-anchor="middle" dominant-baseline="central" font-size="17">${totals.missed} missed · ${totals.skipped} skipped</text>`;

    return `<svg class="circle-svg yearly-svg" viewBox="-482 -482 964 964" role="group" aria-label="${y} overview"><defs>${defs}</defs>${body}${centre}</svg>`;
  }

  function toolbarMarkup() {
    const { prefs } = Store.state;
    if (prefs.view === 'daily') return '';
    if (prefs.view === 'monthly') {
      return `<div class="toolbar-inner">
        <button type="button" class="icon-btn" data-act="prev" aria-label="Previous month">&lsaquo;</button>
        <div class="date-block"><div class="weekday">Month</div><div class="fulldate">${MONTH_NAMES[prefs.viewMonth]} ${prefs.viewYear}</div></div>
        <button type="button" class="icon-btn" data-act="next" aria-label="Next month">&rsaquo;</button>
        <button type="button" class="ghost" data-act="today">This month</button>
      </div>`;
    }
    return `<div class="toolbar-inner">
      <button type="button" class="icon-btn" data-act="prev" aria-label="Previous year">&lsaquo;</button>
      <div class="date-block"><div class="weekday">Year</div><div class="fulldate">${prefs.viewYear}</div></div>
      <button type="button" class="icon-btn" data-act="next" aria-label="Next year">&rsaquo;</button>
      <button type="button" class="ghost" data-act="today">This year</button>
    </div>`;
  }

  function priorityOptions(selected) {
    const cur = normPriority(selected);
    return [1, 2, 3].map(p =>
      `<option value="${p}"${p === cur ? ' selected' : ''}>${PRIORITY_LABELS[p]}</option>`
    ).join('');
  }

  function managerListMarkup() {
    const { workouts, prefs } = Store.state;
    if (!workouts.length) return '<li class="empty">No workouts yet. Add your first one above.</li>';
    return workouts.map((w, i) => {
      const st = Store.getStatus(prefs.date, w.id);
      const chip = st
        ? `<span class="chip chip-${st}"><i class="dot"></i>${STATUS_META[st].label}</span>`
        : `<span class="chip">Not marked</span>`;
      return `<li data-id="${esc(w.id)}">
        <span class="idx">${i + 1}</span>
        <input class="name-input" type="text" value="${esc(w.name)}" maxlength="60" aria-label="Workout name">
        <select class="prio-select" aria-label="Priority for ${esc(w.name)}">${priorityOptions(w.priority)}</select>
        ${chip}
        <span class="row-actions">
          <button type="button" data-act="clear" ${st ? '' : 'disabled'} aria-label="Clear status for ${esc(w.name)}">Clear</button>
          <button type="button" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(w.name)} up">&uarr;</button>
          <button type="button" data-act="down" ${i === workouts.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(w.name)} down">&darr;</button>
          <button type="button" class="del" data-act="delete" aria-label="Delete ${esc(w.name)}">Delete</button>
        </span>
      </li>`;
    }).join('');
  }

  /* ---------- 7. UI ---------- */

  const els = {};
  let lastBoost = 1;
  let managing = false;
  let pendingFocus = null;

  function persist({ sync = false } = {}) { Store.save({ sync }); }

  function toast(msg, isError) {
    const t = els.toast;
    t.textContent = msg;
    t.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show'), isError ? 5000 : 2600);
  }

  function ensurePriorityControl() {
    if (!els.addForm || $('#newWorkoutPriority')) return;
    const sel = document.createElement('select');
    sel.id = 'newWorkoutPriority';
    sel.setAttribute('aria-label', 'New workout priority');
    sel.style.cssText = 'font:inherit;padding:10px 10px;border:1px solid var(--line);border-radius:10px;background:#fff;';
    sel.innerHTML = priorityOptions(1);
    const submitBtn = els.addForm.querySelector('button[type="submit"]');
    els.addForm.insertBefore(sel, submitBtn || null);
  }

  function ensureDailySyncButton() {
    if (!els.header || $('#dailyPushBtn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'dailyPushBtn';
    btn.className = 'ghost';
    btn.textContent = 'Push Gist';
    btn.title = 'Manually push current workouts and records to GitHub Gist';
    btn.style.cssText = 'margin-left:10px;white-space:nowrap;align-self:center;';

    let row = els.header.querySelector('.header-row');
    if (!row) {
      row = document.createElement('div');
      row.className = 'header-row';
      row.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%;';
      while (els.header.firstChild) row.appendChild(els.header.firstChild);
      els.header.appendChild(row);
    }
    row.appendChild(btn);
  }

  function ensureGistPanel() {
    if (!els.manager || $('#gistSyncPanel')) return;
    const cfg = GistSync.getConfig();
    const box = document.createElement('div');
    box.id = 'gistSyncPanel';
    box.style.cssText = 'margin-top:18px;padding-top:14px;border-top:1px solid var(--line);display:grid;gap:10px;';
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong>GitHub Gist Sync</strong>
        <span id="gistStatusText" style="font-size:.85rem;color:var(--muted);">Not configured</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;">
        <input id="gistIdInput" type="text" placeholder="Gist ID" value="${esc(cfg.gistId)}" style="font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:#fff;">
        <input id="gistTokenInput" type="password" placeholder="GitHub Token (gist scope)" value="${esc(cfg.token)}" style="font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:#fff;">
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="ghost" id="saveGistCfgBtn">Save config</button>
        <button type="button" class="ghost" id="pullGistBtn">Pull from Gist</button>
        <button type="button" class="ghost" id="pushGistBtn">Push to Gist</button>
      </div>
    `;
    els.manager.appendChild(box);
  }

  function renderGistStatus(cfg = GistSync.getConfig()) {
    const el = $('#gistStatusText');
    if (el) {
      if (cfg.status === 'syncing') el.textContent = 'Syncing…';
      else if (cfg.status === 'error') el.textContent = `Error: ${cfg.lastError}`;
      else if (cfg.lastSyncedAt) el.textContent = `Synced ${new Date(cfg.lastSyncedAt).toLocaleTimeString()}`;
      else if (cfg.gistId) el.textContent = 'Gist ID set (read-only until token saved)';
      else el.textContent = 'Not configured';
    }
    const dailyBtn = $('#dailyPushBtn');
    if (dailyBtn) {
      dailyBtn.disabled = cfg.status === 'syncing';
      dailyBtn.textContent = cfg.status === 'syncing' ? 'Pushing…' : 'Push Gist';
    }
  }

  function showTip(text, x, y) {
    els.tip.textContent = text;
    els.tip.classList.add('show');
    placeTip(x, y);
  }
  function placeTip(x, y) {
    const r = els.tip.getBoundingClientRect();
    const pad = 14;
    let left = x + pad, top = y + pad;
    if (left + r.width > window.innerWidth - 8) left = x - r.width - pad;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - pad;
    els.tip.style.left = Math.max(8, left) + 'px';
    els.tip.style.top = Math.max(8, top) + 'px';
  }
  function hideTip() { els.tip.classList.remove('show'); }
  function setHover(cell) {
    const svg = els.stage.querySelector('svg');
    const o = svg && svg.querySelector('.hover-outline');
    if (o) o.setAttribute('d', cell ? cell.getAttribute('d') : '');
  }

  function syncViewToDate() {
    const p = DateUtil.parse(Store.state.prefs.date);
    Store.state.prefs.viewYear = p.y;
    Store.state.prefs.viewMonth = p.m;
  }

  function go(view) {
    const prefs = Store.state.prefs;
    const changed = view !== prefs.view;
    prefs.view = view;
    persist({ sync: false });
    render({ animate: changed });
  }

  function shift(dir) {
    const prefs = Store.state.prefs;
    if (prefs.view === 'daily') {
      prefs.date = DateUtil.addDays(prefs.date, dir);
      syncViewToDate();
    } else if (prefs.view === 'monthly') {
      let m = prefs.viewMonth + dir, yr = prefs.viewYear;
      if (m < 0) { m = 11; yr--; }
      if (m > 11) { m = 0; yr++; }
      prefs.viewMonth = m;
      prefs.viewYear = clamp(yr, MIN_YEAR, MAX_YEAR);
    } else {
      prefs.viewYear = clamp(prefs.viewYear + dir, MIN_YEAR, MAX_YEAR);
    }
    persist({ sync: false });
    render();
  }

  function jumpToday() {
    const prefs = Store.state.prefs;
    const t = DateUtil.today();
    const p = DateUtil.parse(t);
    if (prefs.view === 'daily') { prefs.date = t; syncViewToDate(); }
    else if (prefs.view === 'monthly') { prefs.viewYear = p.y; prefs.viewMonth = p.m; }
    else { prefs.viewYear = p.y; }
    persist({ sync: false });
    render();
  }

  function activate(el, viaKeyboard) {
    const prefs = Store.state.prefs;
    const action = el.dataset.action;

    if (action === 'mark') {
      const wid = el.dataset.wid;
      const cur = Store.getStatus(prefs.date, wid);
      Store.setStatus(prefs.date, wid, cur === prefs.status ? null : prefs.status);
      render();
      if (viaKeyboard) {
        const again = [...els.stage.querySelectorAll('[data-wid]')].find(n => n.dataset.wid === wid);
        if (again) again.focus();
      }
    } else if (action === 'open-day') {
      prefs.date = el.dataset.date;
      go('daily');
    } else if (action === 'open-manage') {
      managing = true;
      pendingFocus = el.dataset.wid || null;
      render({ animate: true });
    } else if (action === 'open-month-of-day') {
      syncViewToDate();
      go('monthly');
    } else if (action === 'open-year') {
      go('yearly');
    } else if (action === 'open-month') {
      prefs.viewMonth = +el.dataset.month;
      go('monthly');
    }
  }

  function render({ animate = false } = {}) {
    const { prefs } = Store.state;
    const v = prefs.view;
    if (v !== 'daily') managing = false;
    document.body.dataset.view = v;
    document.body.dataset.page = managing ? 'manage' : v;

    els.header.hidden = managing || v !== 'daily';
    if (!els.header.hidden) ensureDailySyncButton();
    els.statusBtns.forEach(b => b.setAttribute('aria-checked', b.dataset.status === prefs.status ? 'true' : 'false'));
    els.manager.hidden = !managing;
    els.stage.hidden = managing;

    els.toolbar.innerHTML = managing ? '' : toolbarMarkup();
    if (managing) {
      ensurePriorityControl();
      els.hint.textContent = `Statuses shown are for ${DateUtil.short(prefs.date)}. Rename, set priority, reorder, clear or delete here; changes update every view.`;
      els.list.innerHTML = managerListMarkup();
      els.stage.innerHTML = '';
      ensureGistPanel();
      renderGistStatus();
      if (pendingFocus) {
        const li = [...els.list.children].find(n => n.dataset.id === pendingFocus);
        const inp = li && li.querySelector('.name-input');
        if (inp) { inp.focus(); inp.select(); }
      }
      pendingFocus = null;
      window.scrollTo(0, 0);
    } else {
      lastBoost = boost();
      els.stage.innerHTML = v === 'daily' ? dailyMarkup() : v === 'monthly' ? monthlyMarkup() : yearlyMarkup();
      renderGistStatus();
    }

    hideTip();
    if (animate) {
      const target = managing ? els.manager : els.stage;
      target.classList.remove('view-enter');
      void target.offsetWidth;
      target.classList.add('view-enter');
    }
  }

  function wire() {
    els.header.addEventListener('click', async e => {
      const btn = e.target.closest('#dailyPushBtn');
      if (!btn) return;
      const cfg = GistSync.getConfig();
      if (!cfg.gistId || !cfg.token) {
        toast('Set Gist ID and Token in Workouts → GitHub Gist Sync first.', true);
        return;
      }
      const res = await GistSync.pushNow(Store.dataPayload());
      if (res.ok) toast('Pushed latest changes to Gist.');
      else toast(res.error || 'Could not push to Gist.', true);
    });

    els.statusBar.addEventListener('click', e => {
      const btn = e.target.closest('.status-btn');
      if (!btn) return;
      Store.state.prefs.status = btn.dataset.status;
      persist({ sync: false });
      render();
    });
    els.statusBar.addEventListener('keydown', e => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const i = STATUSES.indexOf(Store.state.prefs.status);
      const next = STATUSES[(i + (e.key === 'ArrowRight' ? 1 : STATUSES.length - 1)) % STATUSES.length];
      Store.state.prefs.status = next;
      persist({ sync: false });
      render();
      els.statusBtns.find(b => b.dataset.status === next).focus();
    });

    els.toolbar.addEventListener('click', e => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'prev') shift(-1);
      else if (btn.dataset.act === 'next') shift(1);
      else if (btn.dataset.act === 'today') jumpToday();
    });

    els.stage.addEventListener('click', e => {
      const el = e.target.closest('[data-action]');
      if (el) activate(el, false);
    });
    els.stage.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const el = e.target.closest('[data-action]');
      if (!el) return;
      e.preventDefault();
      activate(el, true);
    });
    els.stage.addEventListener('contextmenu', e => {
      const el = e.target.closest('[data-action="mark"]');
      if (!el) return;
      e.preventDefault();
      Store.setStatus(Store.state.prefs.date, el.dataset.wid, null);
      render();
    });

    els.stage.addEventListener('mouseover', e => {
      const t = e.target.closest('[data-tip]');
      if (t) showTip(t.dataset.tip, e.clientX, e.clientY); else hideTip();
      const cell = e.target.closest('.cell');
      setHover(cell && cell.getAttribute('d') ? cell : null);
    });
    els.stage.addEventListener('mousemove', e => { if (els.tip.classList.contains('show')) placeTip(e.clientX, e.clientY); });
    els.stage.addEventListener('mouseleave', () => { hideTip(); setHover(null); });
    els.stage.addEventListener('focusin', e => {
      const t = e.target.closest('[data-tip]');
      if (!t || !t.matches(':focus-visible')) return;
      const r = t.getBoundingClientRect();
      showTip(t.dataset.tip, r.left + r.width / 2, r.top + r.height / 2);
      if (t.classList.contains('cell')) setHover(t);
    });
    els.stage.addEventListener('focusout', () => { hideTip(); setHover(null); });

    $('#doneBtn').addEventListener('click', () => { managing = false; render({ animate: true }); });
    els.addForm.addEventListener('submit', e => {
      e.preventDefault();
      const name = els.newWorkout.value.trim();
      if (!name) { els.newWorkout.focus(); return; }
      const prioEl = $('#newWorkoutPriority');
      Store.addWorkout(name, prioEl ? prioEl.value : 1);
      els.newWorkout.value = '';
      if (prioEl) prioEl.value = '1';
      render();
      els.newWorkout.focus();
    });
    els.list.addEventListener('click', e => {
      const btn = e.target.closest('button[data-act]');
      const li = e.target.closest('li[data-id]');
      if (!btn || !li) return;
      const id = li.dataset.id;
      const w = Store.state.workouts.find(x => x.id === id);
      if (!w) return;
      const act = btn.dataset.act;
      if (act === 'clear') Store.setStatus(Store.state.prefs.date, id, null);
      else if (act === 'up') Store.moveWorkout(id, -1);
      else if (act === 'down') Store.moveWorkout(id, 1);
      else if (act === 'delete') {
        if (!window.confirm(`Delete “${w.name}”?\n\nIts recorded history will be permanently removed too.`)) return;
        Store.removeWorkout(id);
      }
      render();
    });
    els.list.addEventListener('change', e => {
      const li = e.target.closest('li[data-id]');
      if (!li) return;
      if (e.target.classList.contains('name-input')) {
        Store.renameWorkout(li.dataset.id, e.target.value);
        render();
      } else if (e.target.classList.contains('prio-select')) {
        Store.setPriority(li.dataset.id, e.target.value);
        render();
      }
    });
    els.list.addEventListener('keydown', e => {
      if (!e.target.classList.contains('name-input')) return;
      if (e.key === 'Enter') e.target.blur();
      if (e.key === 'Escape') { render(); }
    });

    els.manager.addEventListener('click', async e => {
      if (e.target.id === 'saveGistCfgBtn') {
        const gistId = ($('#gistIdInput') && $('#gistIdInput').value) || '';
        const token = ($('#gistTokenInput') && $('#gistTokenInput').value) || '';
        GistSync.saveConfig({ gistId, token });
        toast('Gist sync settings saved on this device.');
      } else if (e.target.id === 'pullGistBtn') {
        const res = await GistSync.pull({ apply: true });
        if (res.ok) { render(); toast('Pulled latest data from Gist.'); }
        else toast(res.error || 'Could not pull from Gist.', true);
      } else if (e.target.id === 'pushGistBtn') {
        const res = await GistSync.pushNow(Store.dataPayload());
        if (res.ok) toast('Pushed local data to Gist.');
        else toast(res.error || 'Could not push to Gist.', true);
      }
    });

    let touchX = null;
    els.stage.addEventListener('touchstart', e => { touchX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
    els.stage.addEventListener('touchend', e => {
      if (touchX === null || Store.state.prefs.view !== 'daily') return;
      const dx = e.changedTouches[0].clientX - touchX;
      touchX = null;
      if (Math.abs(dx) > 70) shift(dx < 0 ? 1 : -1);
    }, { passive: true });

    document.addEventListener('keydown', e => {
      if (Store.state.prefs.view !== 'daily' || managing) return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target.closest('input, textarea, select, [role="radio"], summary')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); shift(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); shift(1); }
    });

    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (Math.abs(boost() - lastBoost) > 0.04) render(); }, 150);
    });

    window.addEventListener('storage', e => {
      if (e.key !== STORAGE_KEY) return;
      Store.reloadData();
      render();
    });
  }

  function init() {
    els.header = $('#appHeader');
    els.statusBar = $('#statusBar');
    els.statusBtns = [...document.querySelectorAll('.status-btn')];
    els.toolbar = $('#toolbar');
    els.stage = $('#stage');
    els.manager = $('#manager');
    els.addForm = $('#addForm');
    els.newWorkout = $('#newWorkout');
    els.list = $('#workoutList');
    els.hint = $('#managerHint');
    els.tip = $('#tooltip');
    els.toast = $('#toast');

    GistSync.loadMeta();
    GistSync.onStatusChange = cfg => renderGistStatus(cfg);
    GistSync.onRemoteData = payload => {
      Store.applyRemoteData(payload);
      render();
    };
    Store.onMutate = () => GistSync.schedulePush(() => Store.dataPayload());
    Store.onSaveError = () => toast('Could not save to browser storage. Export a backup to keep your data.', true);

    Store.load();
    wire();
    render();

    if (Store.loadWarning) toast(Store.loadWarning, true);
    if (GistSync.getConfig().gistId) {
      GistSync.pull({ apply: true }).then(res => {
        if (!res.ok && res.error) toast(`Gist sync: ${res.error}`, true);
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();