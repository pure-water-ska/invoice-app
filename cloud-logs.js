// cloud-logs.js — Batched, offline-safe multi-device log sync to Cloudflare D1
//
// Collects activity, login, and error logs from every PC/browser into the
// Cloudflare D1 `device_logs` table via the existing `wt-invoice-files` Worker
// so Admin can inspect all devices online in history.html (0 Firestore quota).
(function () {
  if (window.CloudLogs) return;

  const QUEUE_KEY = 'wt_cloud_log_queue';
  const QUOTA_SIG_KEY = 'wt_quota_sync_sig';
  const MAX_QUEUE = 500;
  const BATCH_SIZE = 50;
  const FLUSH_DEBOUNCE_MS = 15000;
  const FLUSH_NOW_THRESHOLD = 20;
  const QUOTA_THROTTLE_MS = 15 * 60 * 1000; // 15 min throttle for today's live upsert
  const DIAG_POLL_MS = 2 * 60 * 1000;       // 2 min poll for remote diagnostic tickets
  const DEFAULT_WORKER_URL = 'https://wt-invoice-files.pure-water-ska.workers.dev';
  const VALID_KINDS = new Set(['activity', 'login', 'error']);

  let _flushing = false;
  let _flushTimer = null;
  let _quotaSyncing = false;
  let _diagChecking = false;
  let _lastTodayQuotaSyncMs = 0;

  function _workerUrl() {
    try {
      if (window.R2 && typeof window.R2.workerUrl === 'function') return window.R2.workerUrl();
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
      if (window.R2 && typeof window.R2.orgId === 'function') return window.R2.orgId();
    } catch {}
    try {
      if (window.Sync && window.Sync._orgId) return String(window.Sync._orgId);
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
      if (window.R2 && typeof window.R2._getAuthToken === 'function') {
        const t = await window.R2._getAuthToken();
        if (t) return t;
      }
    } catch {}
    try {
      if (window.firebase && typeof window.firebase.auth === 'function') {
        const u = window.firebase.auth().currentUser;
        if (u && typeof u.getIdToken === 'function') return await u.getIdToken();
      }
    } catch {}
    return '';
  }

  function _deviceId() {
    try { if (window.Sync && window.Sync._deviceId) return String(window.Sync._deviceId); } catch {}
    try { return localStorage.getItem('wt_device_id') || ''; } catch { return ''; }
  }

  function _deviceName() {
    try {
      if (window.Sync && typeof window.Sync._deviceLabel === 'function') {
        const n = window.Sync._deviceLabel();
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

    // ── Device Health Snapshot ───────────────────────────────────────────────
    buildHealthSnapshot() {
      const appVersion = (typeof APP_VERSION !== 'undefined' && APP_VERSION && APP_VERSION.version)
        ? String(APP_VERSION.version) : '';
      const counts = {};
      if (typeof DB !== 'undefined') {
        try { counts.invoices     = (DB.getInvoices ? DB.getInvoices() : []).length; } catch {}
        try { counts.payments     = (DB.getPayments ? DB.getPayments() : []).length; } catch {}
        try { counts.customers    = (DB.getCustomers ? DB.getCustomers() : []).length; } catch {}
        try { counts.products     = (DB.getProducts ? DB.getProducts() : []).length; } catch {}
        try { counts.priceHistory = (DB.getPriceHistory ? DB.getPriceHistory() : []).length; } catch {}
        try { counts.errors       = (DB.getErrors ? DB.getErrors() : []).length; } catch {}
      }
      const queues = { cloudLogs: this.pendingCount() };
      try {
        const sp = JSON.parse(localStorage.getItem('wt_sync_pending') || '[]');
        queues.syncPending = Array.isArray(sp) ? sp.map(e => ({ key: e.key, attempts: e.attempts || 0, reason: e.reason || null })) : [];
      } catch { queues.syncPending = []; }
      try {
        const pd = JSON.parse(localStorage.getItem('wt_sync_pending_deletes') || '[]');
        queues.pendingDeletes = Array.isArray(pd) ? pd.length : 0;
      } catch { queues.pendingDeletes = 0; }
      try {
        const ph = JSON.parse(localStorage.getItem('wt_ph_d1_pending') || 'null');
        queues.priceHistoryD1 = (ph && Array.isArray(ph.items)) ? ph.items.length : 0;
      } catch { queues.priceHistoryD1 = 0; }
      let pcMirror = null;
      try {
        const mc = JSON.parse(localStorage.getItem('wt_pc_mirror_cfg') || 'null');
        if (mc && typeof mc === 'object') {
          pcMirror = {
            folderPath: mc.folderPath || '',
            autoDaily: !!mc.autoDaily,
            mirroredCount: Number(mc.mirroredCount || 0),
            lastSyncAt: mc.lastSyncAt || '',
            lastError: mc.lastError || '',
            lastErrorAt: mc.lastErrorAt || '',
          };
        }
      } catch {}
      return {
        appVersion,
        isTauri: !!(typeof window !== 'undefined' && window.IS_TAURI),
        deviceId: _deviceId(),
        deviceName: _deviceName(),
        persistence: (window.Sync && window.Sync._persistenceState) || 'unknown',
        counts,
        queues,
        pcMirror,
      };
    },

    // ── Per-PC Quota Stats Sync (D1 upsert per device/day — 0 Firestore writes) ─
    // Automatically catches up ALL unsynced past active days (handles PCs opened
    // irregularly, e.g. weeks apart) and upserts today on logout / 15-min throttle.
    async syncQuotaStats(opts = {}) {
      if (_quotaSyncing) return { ok: true, synced: 0, busy: true };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, synced: 0, error: 'offline' };
      }
      const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
      if (!fetchFn) return { ok: false, synced: 0, error: 'no-fetch' };

      // Flush buffered local counters before reading
      try { if (window.Sync && typeof window.Sync._flushWstatsNow === 'function') window.Sync._flushWstatsNow(); } catch {}
      try { if (window.Sync && typeof window.Sync._flushRstatsNow === 'function') window.Sync._flushRstatsNow(); } catch {}

      const wAll = (typeof DB !== 'undefined' && DB._getObj) ? (DB._getObj('wt_write_stats', {}) || {}) : {};
      const rAll = (typeof DB !== 'undefined' && DB._getObj) ? (DB._getObj('wt_read_stats', {}) || {}) : {};
      const today = (window.Sync && typeof window.Sync._wstatsToday === 'function')
        ? window.Sync._wstatsToday()
        : new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

      const allDays = Array.from(new Set([...Object.keys(wAll), ...Object.keys(rAll), today]))
        .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort()
        .slice(-14);

      let prevSigs = {};
      try { prevSigs = JSON.parse(localStorage.getItem(QUOTA_SIG_KEY) || '{}') || {}; } catch {}

      const deviceId = _deviceId() || ('dev_' + _deviceName().replace(/[^A-Za-z0-9._-]/g, '_'));
      const deviceName = _deviceName();
      const health = this.buildHealthSnapshot();
      const appVersion = health.appVersion || '';
      const now = Date.now();
      const allowToday = !!opts.force || (now - _lastTodayQuotaSyncMs >= QUOTA_THROTTLE_MS);

      const toUpload = [];
      const nextSigs = { ...prevSigs };

      for (const day of allDays) {
        const wObj = (wAll[day] && typeof wAll[day] === 'object') ? wAll[day] : {};
        const rObj = (rAll[day] && typeof rAll[day] === 'object') ? rAll[day] : {};
        const wTotal = Number(wObj._total || 0);
        const rTotal = Number(rObj._total || 0);
        if (day !== today && wTotal === 0 && rTotal === 0) continue;
        if (day === today && !allowToday) continue;

        const sig = `${wTotal}:${rTotal}:${appVersion}:${Object.keys(wObj).length}:${Object.keys(rObj).length}`;
        if (!opts.force && prevSigs[day] === sig) continue;

        const writes = {};
        for (const [k, v] of Object.entries(wObj)) { if (k !== '_total') writes[k] = v; }
        const reads = {};
        for (const [k, v] of Object.entries(rObj)) { if (k !== '_total') reads[k] = v; }

        toUpload.push({
          deviceId,
          deviceName,
          day,
          appVersion,
          writesTotal: wTotal,
          readsTotal: rTotal,
          writes,
          reads,
          health: day === today ? health : { appVersion, deviceName, isTauri: health.isTauri },
        });
        nextSigs[day] = sig;
      }

      if (!toUpload.length) return { ok: true, synced: 0 };

      const token = opts.token || await _getToken();
      if (!token) return { ok: false, synced: 0, error: 'no-auth' };

      _quotaSyncing = true;
      try {
        const endpoint = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/quota`;
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ items: toUpload }),
        });
        if (!res.ok) {
          const errTxt = await res.text().catch(() => '');
          return { ok: false, synced: 0, status: res.status, error: errTxt || `HTTP ${res.status}` };
        }
        // Prune sig map to last 20 days
        const keptDays = Object.keys(nextSigs).sort().slice(-20);
        const pruned = {};
        for (const d of keptDays) pruned[d] = nextSigs[d];
        try { localStorage.setItem(QUOTA_SIG_KEY, JSON.stringify(pruned)); } catch {}
        if (toUpload.some(x => x.day === today)) _lastTodayQuotaSyncMs = Date.now();
        return { ok: true, synced: toUpload.length, days: toUpload.map(x => x.day) };
      } catch (e) {
        return { ok: false, synced: 0, error: (e && e.message) || String(e) };
      } finally {
        _quotaSyncing = false;
      }
    },

    async queryQuota(params = {}, opts = {}) {
      const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
      if (!fetchFn) throw new Error('fetch ไม่พร้อมใช้งาน');
      const token = opts.token || await _getToken();
      if (!token) throw new Error('ยังไม่ได้เชื่อมต่อ Firebase Auth — กรุณารอสักครู่แล้วลองใหม่');

      const qs = new URLSearchParams();
      if (params.day)    qs.set('day', params.day);
      if (params.days)   qs.set('days', String(params.days));
      if (params.device) qs.set('device', params.device);

      const url = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/quota${qs.toString() ? '?' + qs.toString() : ''}`;
      const res = await fetchFn(url, { method: 'GET', headers: { 'Authorization': 'Bearer ' + token } });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { const j = await res.json(); if (j && j.error) msg = j.error; } catch {}
        throw new Error(msg);
      }
      return res.json();
    },

    // Paginate all matching D1 logs + quota_stats for instant offline-safe Admin export
    async exportAllLogs(params = {}, opts = {}) {
      const maxPages = Math.min(25, Math.max(1, opts.maxPages || 15));
      const allLogs = [];
      let beforeTs = 0;
      let devices = [];
      for (let page = 0; page < maxPages; page++) {
        const res = await this.query({ ...params, limit: 200, beforeTs }, opts);
        const batch = Array.isArray(res.logs) ? res.logs : [];
        if (Array.isArray(res.devices) && res.devices.length) devices = res.devices;
        allLogs.push(...batch);
        if (!res.hasMore || !batch.length || !res.nextBeforeTs) break;
        beforeTs = res.nextBeforeTs;
      }
      let quota = null;
      try {
        quota = await this.queryQuota({ days: 30, device: params.device || '' }, opts);
      } catch {}
      return {
        exportDate: new Date().toISOString(),
        exportType: 'd1_cloud_diagnostic',
        orgId: _orgId(),
        filters: params,
        devices,
        logCount: allLogs.length,
        logs: allLogs,
        quota: quota ? quota.rows : [],
      };
    },

    // ── Remote Diagnostic Request Tickets (Admin ↔ Target PC via D1 + R2) ────
    async createDiagRequest(payload = {}, opts = {}) {
      const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
      if (!fetchFn) throw new Error('fetch ไม่พร้อมใช้งาน');
      const token = opts.token || await _getToken();
      if (!token) throw new Error('ยังไม่ได้เชื่อมต่อ Firebase Auth');
      const url = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/diag-requests`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data.request;
    },

    async listDiagRequests(params = {}, opts = {}) {
      const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
      if (!fetchFn) throw new Error('fetch ไม่พร้อมใช้งาน');
      const token = opts.token || await _getToken();
      if (!token) throw new Error('ยังไม่ได้เชื่อมต่อ Firebase Auth');
      const qs = new URLSearchParams();
      if (params.device) qs.set('device', params.device);
      if (params.status) qs.set('status', params.status);
      if (params.limit)  qs.set('limit', String(params.limit));
      const url = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/diag-requests${qs.toString() ? '?' + qs.toString() : ''}`;
      const res = await fetchFn(url, { method: 'GET', headers: { 'Authorization': 'Bearer ' + token } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data.requests || [];
    },

    async updateDiagRequest(id, patch = {}, opts = {}) {
      const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
      if (!fetchFn) throw new Error('fetch ไม่พร้อมใช้งาน');
      const token = opts.token || await _getToken();
      if (!token) throw new Error('ยังไม่ได้เชื่อมต่อ Firebase Auth');
      const url = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/diag-requests/${encodeURIComponent(id)}`;
      const res = await fetchFn(url, {
        method: 'PATCH',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    },

    // Package this PC's local diagnostic bundle filtered to the requested period.
    buildLocalDiagnosticBundle({ fromDate = '', toDate = '', options = {} } = {}) {
      const incLogs  = options.logs !== false;
      const incQuota = options.quota !== false;
      const incQueue = options.queues !== false;
      const fromMs = fromDate ? Date.parse(fromDate + 'T00:00:00+07:00') : 0;
      const toMs   = toDate   ? Date.parse(toDate   + 'T23:59:59.999+07:00') : Infinity;
      const inRange = (ts) => {
        if (!fromMs && toMs === Infinity) return true;
        const ms = typeof ts === 'number' ? ts : Date.parse(ts || '');
        if (!Number.isFinite(ms)) return true;
        return ms >= fromMs && ms <= toMs;
      };

      const bundle = {
        exportDate: new Date().toISOString(),
        exportType: 'remote_pc_diagnostic',
        period: { fromDate, toDate },
        health: this.buildHealthSnapshot(),
      };

      if (incLogs && typeof DB !== 'undefined') {
        try { bundle.activity = (DB.getActivity ? DB.getActivity() : []).filter(a => inRange(a.timestamp || a.createdAt)); } catch { bundle.activity = []; }
        try { bundle.logins   = (DB.getLogins   ? DB.getLogins()   : []).filter(l => inRange(l.timestamp || l.createdAt)); } catch { bundle.logins = []; }
        try {
          const allErrs = DB.getErrors ? DB.getErrors() : [];
          bundle.errors = allErrs.filter(e => {
            if (!incQueue && e && e.type === 'INV-TRACE') return false;
            return inRange(e && (e.timestamp || e.createdAt));
          });
        } catch { bundle.errors = []; }
      }

      if (incQuota && typeof DB !== 'undefined' && DB._getObj) {
        try { if (window.Sync && typeof window.Sync._flushWstatsNow === 'function') window.Sync._flushWstatsNow(); } catch {}
        try { if (window.Sync && typeof window.Sync._flushRstatsNow === 'function') window.Sync._flushRstatsNow(); } catch {}
        try { bundle.writeStats = DB._getObj('wt_write_stats', {}); } catch { bundle.writeStats = {}; }
        try { bundle.readStats  = DB._getObj('wt_read_stats', {}); } catch { bundle.readStats = {}; }
      }

      if (incQueue) {
        try { bundle.syncPending    = JSON.parse(localStorage.getItem('wt_sync_pending') || '[]').map(e => ({ key: e.key, ts: e.ts, since: e.since, attempts: e.attempts, reason: e.reason, changedIds: e.changedIds })); } catch { bundle.syncPending = []; }
        try { bundle.pendingDeletes = JSON.parse(localStorage.getItem('wt_sync_pending_deletes') || '[]'); } catch { bundle.pendingDeletes = []; }
        try {
          const ph = JSON.parse(localStorage.getItem('wt_ph_d1_pending') || 'null');
          bundle.priceHistoryD1Pending = (ph && Array.isArray(ph.items)) ? { count: ph.items.length, reason: ph.reason || null } : { count: 0 };
        } catch { bundle.priceHistoryD1Pending = { count: 0 }; }
      }

      return bundle;
    },

    // Poll D1 for pending diagnostic tickets targeting THIS PC, upload bundle JSON to R2,
    // and mark ticket completed so Admin can download it in history.html.
    async checkAndFulfillDiagRequests(opts = {}) {
      if (_diagChecking) return { ok: true, fulfilled: 0, busy: true };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, fulfilled: 0 };
      const myName = _deviceName();
      if (!myName) return { ok: true, fulfilled: 0 };

      const token = opts.token || await _getToken();
      if (!token) return { ok: false, fulfilled: 0, error: 'no-auth' };

      _diagChecking = true;
      let fulfilled = 0;
      try {
        const pending = await this.listDiagRequests({ device: myName, status: 'pending', limit: 10 }, { ...opts, token });
        if (!pending.length) return { ok: true, fulfilled: 0 };

        const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(window) : null);
        const appVersion = (typeof APP_VERSION !== 'undefined' && APP_VERSION && APP_VERSION.version) ? String(APP_VERSION.version) : '';

        for (const req of pending) {
          try {
            const bundle = this.buildLocalDiagnosticBundle({
              fromDate: req.fromDate,
              toDate: req.toDate,
              options: req.options || {},
            });
            const jsonText = JSON.stringify(bundle, null, 2);
            const r2FileId = 'diag_' + String(req.id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
            const safeDev = myName.replace(/[^A-Za-z0-9._-]/g, '_');
            const filename = `diag_${safeDev}_${req.fromDate || 'all'}_${req.toDate || 'now'}.json`;

            const putUrl = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/files/${encodeURIComponent(r2FileId)}`;
            const putRes = await fetchFn(putUrl, {
              method: 'PUT',
              headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json',
                'X-File-Kind': 'backup',
                'X-File-Name': encodeURIComponent(filename),
              },
              body: jsonText,
            });
            const putData = await putRes.json().catch(() => ({}));
            if (!putRes.ok || !putData.ok) throw new Error(putData.error || `R2 upload HTTP ${putRes.status}`);

            await this.updateDiagRequest(req.id, {
              status: 'completed',
              r2FileId,
              fileSize: putData.size || jsonText.length,
              appVersion,
            }, { ...opts, token });
            fulfilled++;
          } catch (err) {
            try {
              await this.updateDiagRequest(req.id, {
                status: 'failed',
                appVersion,
                errorMsg: (err && err.message) ? err.message : String(err),
              }, { ...opts, token });
            } catch {}
          }
        }
        return { ok: true, fulfilled };
      } catch (e) {
        return { ok: false, fulfilled, error: (e && e.message) || String(e) };
      } finally {
        _diagChecking = false;
      }
    },
  };

  window.CloudLogs = CloudLogs;

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const _bgTasks = () => {
      CloudLogs.flush().catch(() => {});
      CloudLogs.syncQuotaStats().catch(() => {});
      CloudLogs.checkAndFulfillDiagRequests().catch(() => {});
    };
    window.addEventListener('online', _bgTasks);
    window.addEventListener('sync:ready', _bgTasks);
    window.addEventListener('pagehide', () => {
      CloudLogs.syncQuotaStats({ force: true }).catch(() => {});
    });
    if (typeof setInterval === 'function') {
      setInterval(() => {
        CloudLogs.syncQuotaStats().catch(() => {});
        CloudLogs.checkAndFulfillDiagRequests().catch(() => {});
      }, DIAG_POLL_MS);
    }
  }
})();
