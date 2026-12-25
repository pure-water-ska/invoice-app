// cloud-logs.js — Batched, offline-safe multi-device log sync to Cloudflare D1
//
// Collects activity, login, and error logs from every PC/browser into the
// Cloudflare D1 `device_logs` table via the existing `wt-invoice-files` Worker
// so Admin can inspect all devices online in history.html (0 Firestore quota).
(function () {
  if (window.CloudLogs) return;

  const QUEUE_KEY = 'wt_cloud_log_queue';
  const MAX_QUEUE = 500;
  const BATCH_SIZE = 50;
  const FLUSH_DEBOUNCE_MS = 15000;
  const FLUSH_NOW_THRESHOLD = 20;
  const DEFAULT_WORKER_URL = 'https://wt-invoice-files.pure-water-ska.workers.dev';
  const VALID_KINDS = new Set(['activity', 'login', 'error']);

  let _flushing = false;
  let _flushTimer = null;

  function _workerUrl() {
    try {
      if (window.R2 && typeof R2.workerUrl === 'function') return R2.workerUrl();
    } catch {}
    try {
      if (typeof FIREBASE_CONFIG !== 'undefined' && FIREBASE_CONFIG && FIREBASE_CONFIG.r2WorkerUrl) {
        return String(FIREBASE_CONFIG.r2WorkerUrl).replace(/\/+$/, '');
      }
    } catch {}
    return DEFAULT_WORKER_URL;
  }

  function _orgId() {
    try {
      if (window.R2 && typeof R2.orgId === 'function') return R2.orgId();
    } catch {}
    try {
      if (window.Sync && Sync._orgId) return String(Sync._orgId);
    } catch {}
    try {
      if (typeof FIREBASE_CONFIG !== 'undefined' && FIREBASE_CONFIG && FIREBASE_CONFIG.orgId) {
        return String(FIREBASE_CONFIG.orgId);
      }
    } catch {}
    return 'main';
  }

  async function _getToken() {
    try {
      if (window.R2 && typeof R2._getAuthToken === 'function') {
        const t = await R2._getAuthToken();
        if (t) return t;
      }
    } catch {}
    try {
      if (window.firebase && typeof firebase.auth === 'function') {
        const u = firebase.auth().currentUser;
        if (u && typeof u.getIdToken === 'function') return await u.getIdToken();
      }
    } catch {}
    return '';
  }

  function _deviceId() {
    try { if (window.Sync && Sync._deviceId) return String(Sync._deviceId); } catch {}
    try { return localStorage.getItem('wt_device_id') || ''; } catch { return ''; }
  }

  function _deviceName() {
    try {
      if (window.Sync && typeof Sync._deviceLabel === 'function') {
        const n = Sync._deviceLabel();
        if (n) return n;
      }
    } catch {}
    try {
      const n = localStorage.getItem('wt_device_label');
      if (n) return n;
    } catch {}
    if (window.IS_TAURI) return 'เครื่องเดสก์ท็อป';
    try { return (location.hostname || 'อุปกรณ์'); } catch { return 'อุปกรณ์'; }
  }

  function _currentPage() {
    try {
      return (location.pathname.split('/').pop() || '').replace(/\?.*$/, '');
    } catch { return ''; }
  }

  function _loadQueue() {
    try {
      const arr = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }

  function _saveQueue(arr) {
    try {
      if (!arr || !arr.length) localStorage.removeItem(QUEUE_KEY);
      else localStorage.setItem(QUEUE_KEY, JSON.stringify(arr));
    } catch {}
  }

  function _safeId(rawId, kind) {
    const clean = String(rawId || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
    if (clean) return kind[0] + '_' + clean;
    return kind[0] + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }

  function _normalize(kind, entry) {
    if (!VALID_KINDS.has(kind) || !entry || typeof entry !== 'object') return null;
    const tsRaw = entry.createdAt ?? entry.timestamp ?? entry.at;
    const createdAt = typeof tsRaw === 'number'
      ? tsRaw
      : (tsRaw && !isNaN(Date.parse(tsRaw)) ? Date.parse(tsRaw) : Date.now());

    if (kind === 'activity') {
      return {
        id: _safeId(entry.id, 'activity'),
        kind: 'activity',
        deviceId: entry.deviceId || _deviceId(),
        deviceName: entry.deviceName || _deviceName(),
        userId: String(entry.userId || ''),
        username: String(entry.username || ''),
        action: String(entry.action || ''),
        page: String(entry.page || _currentPage()),
        message: '',
        detail: entry.details || entry.detail || {},
        createdAt,
      };
    }

    if (kind === 'login') {
      const ok = !!entry.success;
      const loc = [entry.city, entry.region, entry.country].filter(Boolean).join(', ');
      const devStr = [entry.browser, entry.os, entry.device].filter(Boolean).join(' · ');
      const msg = [ok ? 'เข้าสู่ระบบสำเร็จ' : 'เข้าสู่ระบบล้มเหลว', devStr, entry.ip ? `(${entry.ip})` : '', loc].filter(Boolean).join(' · ');
      return {
        id: _safeId(entry.id, 'login'),
        kind: 'login',
        deviceId: entry.deviceId || _deviceId(),
        deviceName: entry.deviceName || _deviceName(),
        userId: String(entry.userId || ''),
        username: String(entry.username || ''),
        action: ok ? 'login_ok' : 'login_fail',
        page: 'index.html',
        message: msg,
        detail: {
          success: ok,
          ip: entry.ip || null,
          city: entry.city || null,
          region: entry.region || null,
          country: entry.country || null,
          browser: entry.browser || null,
          os: entry.os || null,
          device: entry.device || null,
        },
        createdAt,
      };
    }

    // kind === 'error'
    return {
      id: _safeId(entry.id, 'error'),
      kind: 'error',
      deviceId: entry.deviceId || _deviceId(),
      deviceName: entry.deviceName || _deviceName(),
      userId: String(entry.userId || ''),
      username: String(entry.username || entry.user || ''),
      action: String(entry.type || entry.action || 'ERROR'),
      page: String(entry.page || _currentPage()),
      message: String(entry.message || '').slice(0, 600),
      detail: entry.detail || {},
      createdAt,
    };
  }

  function _scheduleFlush(immediate) {
    if (_flushTimer) { clearTimeout(_flushTimer); _flushTimer = null; }
    if (immediate) {
      CloudLogs.flush().catch(() => {});
      return;
    }
    _flushTimer = setTimeout(() => {
      _flushTimer = null;
      CloudLogs.flush().catch(() => {});
    }, FLUSH_DEBOUNCE_MS);
  }

  const CloudLogs = {
    QUEUE_KEY,

    pendingCount() {
      return _loadQueue().length;
    },

    enqueue(kind, entry) {
      try {
        const rec = _normalize(kind, entry);
        if (!rec) return false;
        const q = _loadQueue();
        if (q.some(x => x && x.id === rec.id)) return false;
        q.push(rec);
        if (q.length > MAX_QUEUE) q.splice(0, q.length - MAX_QUEUE);
        _saveQueue(q);
        _scheduleFlush(q.length >= FLUSH_NOW_THRESHOLD);
        return true;
      } catch {
        return false;
      }
    },

    async flush(opts = {}) {
      if (_flushing) return { ok: true, flushed: 0, remaining: _loadQueue().length, busy: true };
      const initial = _loadQueue();
      if (!initial.length) return { ok: true, flushed: 0, remaining: 0 };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, flushed: 0, remaining: initial.length, error: 'offline' };
      }

      const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
      if (!fetchFn) return { ok: false, flushed: 0, remaining: initial.length, error: 'no-fetch' };

      const token = opts.token || await _getToken();
      if (!token) return { ok: false, flushed: 0, remaining: initial.length, error: 'no-auth' };

      _flushing = true;
      let flushed = 0;
      const endpoint = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/logs`;

      try {
        while (true) {
          const cur = _loadQueue();
          if (!cur.length) break;
          const chunk = cur.slice(0, BATCH_SIZE);
          const res = await fetchFn(endpoint, {
            method: 'POST',
            headers: {
              'Authorization': 'Bearer ' + token,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ logs: chunk }),
          });
          if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            return { ok: false, flushed, remaining: _loadQueue().length, status: res.status, error: errTxt || `HTTP ${res.status}` };
          }
          const doneIds = new Set(chunk.map(x => x.id));
          const left = _loadQueue().filter(x => x && !doneIds.has(x.id));
          _saveQueue(left);
          flushed += chunk.length;
        }
        return { ok: true, flushed, remaining: 0 };
      } catch (e) {
        return { ok: false, flushed, remaining: _loadQueue().length, error: (e && e.message) || String(e) };
      } finally {
        _flushing = false;
      }
    },

    async query(params = {}, opts = {}) {
      const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
      if (!fetchFn) throw new Error('fetch ไม่พร้อมใช้งาน');
      const token = opts.token || await _getToken();
      if (!token) throw new Error('ยังไม่ได้เชื่อมต่อ Firebase Auth — กรุณารอสักครู่แล้วลองใหม่');

      const qs = new URLSearchParams();
      if (params.kind)     qs.set('kind', params.kind);
      if (params.device)   qs.set('device', params.device);
      if (params.user)     qs.set('user', params.user);
      if (params.q)        qs.set('q', params.q);
      if (params.from)     qs.set('from', String(params.from));
      if (params.to)       qs.set('to', String(params.to));
      if (params.beforeTs) qs.set('beforeTs', String(params.beforeTs));
      if (params.limit)    qs.set('limit', String(params.limit));

      const url = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/logs${qs.toString() ? '?' + qs.toString() : ''}`;
      const res = await fetchFn(url, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + token },
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { const j = await res.json(); if (j && j.error) msg = j.error; } catch {}
        throw new Error(msg);
      }
      return res.json();
    },

    // Queue recent local activity/login/error entries from this PC so Admin can backfill
    // existing logs into D1 on demand (server INSERT OR IGNORE prevents duplicates).
    seedRecentLocal(maxPerKind = 50) {
      let added = 0;
      if (typeof DB === 'undefined') return 0;
      try {
        (DB.getActivity ? DB.getActivity() : []).slice(0, maxPerKind).forEach(a => {
          if (this.enqueue('activity', a)) added++;
        });
      } catch {}
      try {
        (DB.getLogins ? DB.getLogins() : []).slice(0, maxPerKind).forEach(l => {
          if (this.enqueue('login', l)) added++;
        });
      } catch {}
      try {
        (DB.getErrors ? DB.getErrors() : [])
          .filter(e => e && e.type !== 'INV-TRACE')
          .slice(0, maxPerKind)
          .forEach(e => {
            if (this.enqueue('error', e)) added++;
          });
      } catch {}
      return added;
    },
  };

  window.CloudLogs = CloudLogs;

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => { CloudLogs.flush().catch(() => {}); });
    window.addEventListener('sync:ready', () => { CloudLogs.flush().catch(() => {}); });
  }
})();
