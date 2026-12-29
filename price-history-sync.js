// price-history-sync.js — Incremental Cloudflare D1 sync for wt_price_history
//
// Migrates price history off the single Firestore document (orgs/{orgId}/data/price_history),
// which exceeded Firestore's hard 1 MiB document size limit (>1,048,576 bytes).
//
// Design:
//   • Local UI/business logic (DB.getPriceAsOf, pricing.html, customers.html, backups)
//     continues reading synchronously from DB._cache['wt_price_history'] (HDD/localStorage).
//   • New price history entries are queued locally (wt_ph_d1_pending) and batch-pushed to
//     POST /orgs/:orgId/price-history (INSERT OR IGNORE, idempotent, 200 items/batch).
//   • Delta pulls via GET /orgs/:orgId/price-history?since=<ms>&afterId=<id>&limit=1000
//     merge remote entries by id without losing any local rows (0 Firestore reads/writes).
//   • One-time automatic seed (wt_ph_d1_seeded) uploads existing local history not yet in D1.
(function () {
  if (window.PriceHistorySync) return;

  const PENDING_KEY = 'wt_ph_d1_pending';
  const CURSOR_KEY  = 'wt_ph_d1_cursor';
  const SEEDED_KEY  = 'wt_ph_d1_seeded';
  const BATCH_SIZE  = 200;
  const PULL_LIMIT  = 1000;
  const FLUSH_DEBOUNCE_MS = 800;
  const DEFAULT_WORKER_URL = 'https://wt-invoice-files.pure-water-ska.workers.dev';
  const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

  let _applyingRemote = false;
  let _flushing = false;
  let _syncing = false;
  let _flushTimer = null;
  let _initStarted = false;
  let _memPending = null; // fallback if localStorage hits quota during a huge bulk import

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

  function _fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }

  // Ensure every entry has a stable, Worker-safe ID (deterministic for legacy rows lacking id).
  function _safeId(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const raw = String(entry.id || '').trim();
    if (raw && ID_RE.test(raw)) return raw;
    const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80);
    if (cleaned && ID_RE.test(cleaned)) return cleaned;
    const sig = [
      entry.productId || '',
      entry.customerId || '',
      entry.shippingMethod || '',
      entry.changedAt || '',
      entry.price != null ? String(entry.price) : '',
      entry.changedByUser || entry.changedBy || '',
    ].join('|');
    return 'ph_' + _fnv1a(sig) + '_' + _fnv1a(sig + '#2');
  }

  function _normalizeEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const id = _safeId(entry);
    if (!id) return null;
    return {
      ...entry,
      id,
      productId: String(entry.productId || ''),
      customerId: String(entry.customerId || ''),
      shippingMethod: String(entry.shippingMethod || ''),
      price: Number.isFinite(Number(entry.price)) ? Number(entry.price) : 0,
      changedAt: String(entry.changedAt || ''),
    };
  }

  function _loadPending() {
    if (_memPending) return _memPending;
    try {
      const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      if (raw && Array.isArray(raw.items)) {
        return {
          since: Number(raw.since || 0),
          ts: Number(raw.ts || 0),
          reason: raw.reason || null,
          items: raw.items,
        };
      }
      if (Array.isArray(raw)) {
        return { since: Date.now(), ts: Date.now(), reason: null, items: raw };
      }
    } catch {}
    return { since: 0, ts: 0, reason: null, items: [] };
  }

  function _savePending(state) {
    if (!state || !state.items || !state.items.length) {
      _memPending = null;
      try { localStorage.removeItem(PENDING_KEY); } catch {}
      return;
    }
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify(state));
      _memPending = null;
    } catch {
      // Huge bulk import may exceed localStorage quota — retain in memory so flush still completes.
      _memPending = state;
    }
  }

  function _loadCursor() {
    try {
      const raw = JSON.parse(localStorage.getItem(CURSOR_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        return {
          since: Math.max(0, Number(raw.since || 0) || 0),
          afterId: String(raw.afterId || ''),
        };
      }
    } catch {}
    return { since: 0, afterId: '' };
  }

  function _saveCursor(cursor) {
    try {
      localStorage.setItem(CURSOR_KEY, JSON.stringify({
        since: Math.max(0, Number(cursor.since || 0) || 0),
        afterId: String(cursor.afterId || ''),
      }));
    } catch {}
  }

  function _emitUploadState() {
    try {
      if (window.Sync && typeof window.Sync._emitUploadState === 'function') window.Sync._emitUploadState();
    } catch {}
  }

  function _mergeHistory(localList, remoteList) {
    const map = new Map();
    let added = 0;
    for (const raw of (Array.isArray(localList) ? localList : [])) {
      const n = _normalizeEntry(raw);
      if (n) map.set(n.id, n);
    }
    for (const raw of (Array.isArray(remoteList) ? remoteList : [])) {
      const n = _normalizeEntry(raw);
      if (!n) continue;
      if (!map.has(n.id)) added++;
      map.set(n.id, n);
    }
    const merged = Array.from(map.values()).sort((a, b) => {
      const ca = a.changedAt || '';
      const cb = b.changedAt || '';
      if (cb !== ca) return cb > ca ? 1 : -1;
      return (b.id || '') > (a.id || '') ? 1 : -1;
    });
    return { merged, added };
  }

  async function _postBatch(items, token) {
    const url = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/price-history`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items }),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error) msg = j.error;
      } catch {}
      const err = new Error(msg);
      err.status = res.status;
      err.code = 'd1-http-' + res.status;
      throw err;
    }
    return await res.json();
  }

  async function _fetchPage(since, afterId, limit, token) {
    const qs = new URLSearchParams({
      since: String(Math.max(0, since || 0)),
      limit: String(limit || PULL_LIMIT),
    });
    if (afterId) qs.set('afterId', afterId);
    const url = `${_workerUrl()}/orgs/${encodeURIComponent(_orgId())}/price-history?${qs.toString()}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + token },
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error) msg = j.error;
      } catch {}
      const err = new Error(msg);
      err.status = res.status;
      err.code = 'd1-http-' + res.status;
      throw err;
    }
    return await res.json();
  }

  const PriceHistorySync = {
    PENDING_KEY,
    CURSOR_KEY,
    SEEDED_KEY,
    BATCH_SIZE,

    _safeId,
    _normalizeEntry,
    _mergeHistory,

    // Called by DB._set('wt_price_history', val) when local code updates price history.
    onLocalChange(prev, next) {
      if (_applyingRemote) return;
      if (!Array.isArray(next) || !next.length) return;
      const prevIds = new Set();
      if (Array.isArray(prev)) {
        for (const p of prev) {
          const id = _safeId(p);
          if (id) prevIds.add(id);
        }
      }
      const added = [];
      for (const item of next) {
        const n = _normalizeEntry(item);
        if (n && !prevIds.has(n.id)) added.push(n);
      }
      if (!added.length) return;
      this.enqueue(added);
      this._scheduleFlush(FLUSH_DEBOUNCE_MS);
    },

    enqueue(items, reason) {
      const list = Array.isArray(items) ? items : (items ? [items] : []);
      if (!list.length) return 0;
      const state = _loadPending();
      const byId = new Map();
      for (const existing of state.items) {
        const n = _normalizeEntry(existing);
        if (n) byId.set(n.id, n);
      }
      let added = 0;
      for (const raw of list) {
        const n = _normalizeEntry(raw);
        if (!n) continue;
        if (!byId.has(n.id)) added++;
        byId.set(n.id, n);
      }
      const now = Date.now();
      const nextState = {
        since: state.since || now,
        ts: now,
        reason: reason || state.reason || (typeof navigator !== 'undefined' && navigator.onLine === false ? { kind: 'offline' } : null),
        items: Array.from(byId.values()),
      };
      _savePending(nextState);
      _emitUploadState();
      return added;
    },

    pendingSummary() {
      const state = _loadPending();
      if (!state.items.length) return null;
      return {
        key: 'wt_price_history',
        count: state.items.length,
        since: state.since || state.ts || Date.now(),
        ts: state.ts || Date.now(),
        reason: state.reason || null,
        flushing: _flushing,
      };
    },

    _scheduleFlush(delayMs) {
      if (_flushTimer) clearTimeout(_flushTimer);
      _flushTimer = setTimeout(() => {
        _flushTimer = null;
        this.flushPending().catch(() => {});
      }, delayMs || FLUSH_DEBOUNCE_MS);
    },

    async flushPending() {
      if (_flushing) return { ok: true, sent: 0, skipped: 'busy' };
      const initial = _loadPending();
      if (!initial.items.length) return { ok: true, sent: 0 };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        initial.reason = { kind: 'offline' };
        _savePending(initial);
        _emitUploadState();
        return { ok: false, sent: 0, reason: 'offline' };
      }

      const token = await _getToken();
      if (!token) {
        initial.reason = { kind: 'not-ready' };
        _savePending(initial);
        _emitUploadState();
        return { ok: false, sent: 0, reason: 'no-token' };
      }

      _flushing = true;
      _emitUploadState();
      let sent = 0;
      try {
        while (true) {
          const cur = _loadPending();
          if (!cur.items.length) break;
          const chunk = cur.items.slice(0, BATCH_SIZE);
          const sentIds = new Set(chunk.map(x => x.id));
          await _postBatch(chunk, token);
          sent += chunk.length;

          // Reload in case new items arrived while this batch was in flight.
          const after = _loadPending();
          const remaining = after.items.filter(x => !sentIds.has(x.id));
          if (!remaining.length) {
            _savePending({ since: 0, ts: 0, reason: null, items: [] });
            break;
          }
          _savePending({
            since: after.since || Date.now(),
            ts: Date.now(),
            reason: null,
            items: remaining,
          });
        }
        return { ok: true, sent };
      } catch (e) {
        const cur = _loadPending();
        if (cur.items.length) {
          cur.reason = {
            kind: 'error',
            code: String((e && e.code) || 'd1-error').slice(0, 80),
            message: String((e && e.message) || e || '').slice(0, 300),
            at: new Date(Date.now()).toISOString(),
          };
          _savePending(cur);
        }
        try {
          if (typeof DB !== 'undefined' && DB.logError) {
            DB.logError('PRICE-HISTORY-D1-FAIL',
              `[v${(typeof APP_VERSION !== 'undefined' && APP_VERSION.version) || '?'}] flush failed (${cur.items.length} left): ${(e && e.message) || e}`);
          }
        } catch {}
        return { ok: false, sent, error: e };
      } finally {
        _flushing = false;
        _emitUploadState();
      }
    },

    async pullDelta() {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, pulled: 0, added: 0, remoteIds: new Set(), reason: 'offline' };
      }
      const token = await _getToken();
      if (!token) {
        return { ok: false, pulled: 0, added: 0, remoteIds: new Set(), reason: 'no-token' };
      }

      let cursor = _loadCursor();
      const allRemote = [];
      const remoteIds = new Set();
      let safety = 0;

      while (safety < 100) {
        safety++;
        const data = await _fetchPage(cursor.since, cursor.afterId, PULL_LIMIT, token);
        const items = Array.isArray(data && data.items) ? data.items : [];
        for (const it of items) {
          allRemote.push(it);
          const id = _safeId(it);
          if (id) remoteIds.add(id);
        }
        if (items.length) {
          cursor = {
            since: Number(data.nextSince || cursor.since || 0),
            afterId: String(data.nextAfterId || ''),
          };
          _saveCursor(cursor);
        }
        if (!data || !data.hasMore || !items.length) break;
      }

      let added = 0;
      if (allRemote.length && typeof DB !== 'undefined') {
        const local = DB.getPriceHistory();
        const res = _mergeHistory(local, allRemote);
        added = res.added;
        if (added > 0 || res.merged.length !== local.length) {
          _applyingRemote = true;
          try {
            if (typeof DB.setLocalOnly === 'function') {
              DB.setLocalOnly(DB.K.PRICE_HISTORY, res.merged);
            } else {
              DB._cache[DB.K.PRICE_HISTORY] = res.merged;
            }
          } finally {
            _applyingRemote = false;
          }
          try {
            window.dispatchEvent(new CustomEvent('sync:updated', {
              detail: { key: 'wt_price_history', count: added },
            }));
          } catch {}
        }
      }

      return { ok: true, pulled: allRemote.length, added, remoteIds };
    },

    async seedIfNeeded(remoteIdsSeen) {
      try {
        if (localStorage.getItem(SEEDED_KEY) === '1') return { ok: true, seeded: 0, alreadySeeded: true };
      } catch {}
      if (typeof DB === 'undefined') return { ok: false, seeded: 0, reason: 'no-db' };
      const local = DB.getPriceHistory();
      if (!Array.isArray(local) || !local.length) {
        try { localStorage.setItem(SEEDED_KEY, '1'); } catch {}
        return { ok: true, seeded: 0 };
      }

      const token = await _getToken();
      if (!token) return { ok: false, seeded: 0, reason: 'no-token' };

      const seen = remoteIdsSeen instanceof Set ? remoteIdsSeen : new Set();
      const missing = [];
      const dedup = new Set();
      for (const raw of local) {
        const n = _normalizeEntry(raw);
        if (!n || seen.has(n.id) || dedup.has(n.id)) continue;
        dedup.add(n.id);
        missing.push(n);
      }

      let seeded = 0;
      for (let i = 0; i < missing.length; i += BATCH_SIZE) {
        const chunk = missing.slice(i, i + BATCH_SIZE);
        await _postBatch(chunk, token);
        seeded += chunk.length;
      }

      try { localStorage.setItem(SEEDED_KEY, '1'); } catch {}
      return { ok: true, seeded };
    },

    async syncNow() {
      if (_syncing) return { ok: true, skipped: 'busy' };
      _syncing = true;
      try {
        const hadCursor = _loadCursor().since > 0;
        const pullRes = await this.pullDelta();
        let seedRes = { ok: true, seeded: 0 };
        if (pullRes.ok) {
          // Only pass remoteIdsSeen when pull started from 0 (full view of D1).
          seedRes = await this.seedIfNeeded(hadCursor ? null : pullRes.remoteIds);
        }
        const flushRes = await this.flushPending();
        return { ok: pullRes.ok && seedRes.ok && flushRes.ok, pull: pullRes, seed: seedRes, flush: flushRes };
      } catch (e) {
        console.warn('[PriceHistorySync] syncNow error:', e && e.message);
        return { ok: false, error: e };
      } finally {
        _syncing = false;
      }
    },

    init() {
      if (_initStarted) return;
      _initStarted = true;
      const run = () => { this.syncNow().catch(() => {}); };

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('sync:ready', run);
        window.addEventListener('online', () => { this.syncNow().catch(() => {}); });
        window.addEventListener('pagehide', () => {
          if (_flushTimer) { clearTimeout(_flushTimer); _flushTimer = null; }
          this.flushPending().catch(() => {});
        });
      }

      // Kick off after DB.ready + short delay so Firebase Auth token is ready.
      const readyP = (typeof DB !== 'undefined' && DB.ready) ? DB.ready : Promise.resolve();
      readyP.then(() => {
        setTimeout(() => {
          this.syncNow().then(res => {
            // If Firebase Auth wasn't signed in yet, retry once a few seconds later.
            if (res && res.pull && res.pull.reason === 'no-token') {
              setTimeout(run, 4000);
            }
          }).catch(() => {});
        }, 600);
      }).catch(() => {});
    },
  };

  window.PriceHistorySync = PriceHistorySync;
  PriceHistorySync.init();
})();
