// customer-sync.js — self-contained, single-source-of-truth customer sync.
//
// WHY THIS EXISTS
// ----------------
// Customers used to be synced through the general sync.js machinery (first as a
// whole-array DOCUMENT, then as a COLLECTION).  Both carried a stack of competing
// safeguards — tombstones, _serverIds, _pullIds, union merges, fingerprint diffs,
// an on-open reconcile with known-ids + recency.  Those mechanisms fought each
// other: deletes were re-created by a reconcile/union running on stale data, and
// idle devices re-uploaded unchanged records (phantom "edited" toasts).
//
// THE CLEAN MODEL (this file)
// ---------------------------
// • Firestore collection `customers_v2`, one doc per customer (doc id = customer.id).
// • The Firestore SNAPSHOT is the single source of truth for the local copy.
//   With offline persistence enabled, the snapshot ALREADY includes this device's
//   own un-acknowledged writes (snap.metadata.hasPendingWrites), so it is correct
//   even offline — no separate "keep my un-pushed local adds" union is needed.
// • Local writes (add/edit/delete via DB) are diffed against the previous local
//   state and pushed per-record: changed/new → set(merge), removed → delete.
//   Because the local copy is kept equal to the server by the listener, "missing
//   from the new array" reliably means the user deleted it — so deletes are exact.
// • No tombstones, no _serverIds, no reconcile, no known-ids. The server is truth.
//
// Loaded by nav.js right after sync.js (everywhere), guarded against double-load.

if (!window.CustomerSync) window.CustomerSync = {
  COL:          'customers_v2',
  _ready:       false,
  _seeded:      false,        // first snapshot processed (suppresses startup toasts)
  _unsub:       null,
  _pending:     [],           // [ [prevArr, nextArr], … ] local diffs queued before ready
  _PEND_KEY:    'wt_cust_unacked',   // sessionStorage: ids written locally but not yet confirmed on the server
  _unacked:     null,         // Set<id> — local adds/edits awaiting server acknowledgement
  _serverFp:    new Map(),    // id → JSON fingerprint of what the SERVER currently holds. Local
                              // changes are diffed against THIS (not db's prev), because addCustomer
                              // mutates the cached array in place, making db's prev === next.
  _log:         [],           // diagnostic ring buffer (see diagnose())

  _stripMeta(r) { const { _by, _byName, _ts, ...rec } = r || {}; return rec; },
  _fp(r) { return JSON.stringify(this._stripMeta(r)); },
  _col() { return Sync._orgRef().collection(this.COL); },

  // ── Time-boxed trust window ─────────────────────────────────────────────
  // See the identical block in collection-sync.js for the full rationale: a
  // fresh onSnapshot() attach re-reads (and re-bills) every document, and
  // nav.js loads this module on every page, so re-attaching on every
  // navigation was billing a full customers_v2 re-read per page load. If a
  // listener attached earlier this session is still within _TRUST_MS, reuse
  // its cached server fingerprint instead of attaching again.
  _TRUST_MS: 60000,
  _trustKey() { return 'wt_cs_trust_' + this.COL; },
  _fpCacheKey() { return 'wt_cs_fp_' + this.COL; },
  _markAttachTime() { try { sessionStorage.setItem(this._trustKey(), String(Date.now())); } catch {} },
  _withinTrustWindow() {
    try {
      const t = parseInt(sessionStorage.getItem(this._trustKey()) || '0', 10);
      return !!t && (Date.now() - t) < this._TRUST_MS;
    } catch { return false; }
  },
  _saveCachedFp() {
    try {
      const obj = {};
      for (const [id, fp] of this._serverFp) obj[id] = fp;
      sessionStorage.setItem(this._fpCacheKey(), JSON.stringify(obj));
    } catch {}
  },
  _loadCachedFp() {
    try {
      const raw = sessionStorage.getItem(this._fpCacheKey());
      if (raw == null) return null;
      return new Map(Object.entries(JSON.parse(raw)));
    } catch { return null; }
  },

  _logLine(msg) {
    const line = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + '  ' + msg;
    this._log.push(line);
    if (this._log.length > 40) this._log.shift();
    console.log('[CustomerSync]', msg);
  },

  // On-screen diagnostic (DevTools is disabled in release Tauri builds). Returns a
  // text report including a LIVE server count so we can see whether pushes land.
  async diagnose() {
    const L = [];
    L.push('CustomerSync._ready : ' + this._ready);
    L.push('Sync defined        : ' + (typeof Sync !== 'undefined'));
    L.push('Sync.ready          : ' + (window.Sync && Sync.ready));
    L.push('Sync._db            : ' + !!(window.Sync && Sync._db));
    L.push('Sync._orgId         : ' + (window.Sync && Sync._orgId));
    L.push('deviceId            : ' + this._deviceId);
    L.push('un-acked ids        : ' + [...this._loadUnacked()].length);
    L.push('local customers     : ' + ((((typeof DB !== "undefined") ? DB.getCustomers() : []) || []).length));
    L.push('listener attached   : ' + !!this._unsub + (this._unsub ? '' : (this._withinTrustWindow() ? ' (trust window active — reusing cached fingerprint)' : '')));
    // Read-path probe: compare raw cache vs what _get / getCustomers return.
    try {
      const ck = DB.K.CUSTOMERS;
      const cacheArr = DB._cache ? DB._cache[ck] : undefined;
      L.push('cache[CUST]         : ' + (Array.isArray(cacheArr) ? cacheArr.length : ('not-array:' + typeof cacheArr)));
      let g; try { g = DB._get(ck); } catch (e) { g = 'throw:' + e.message; }
      L.push('_get(CUST)          : ' + (Array.isArray(g) ? g.length : ('not-array:' + (g && g.slice ? g.slice(0,40) : typeof g))));
      L.push('getCustomers type   : ' + (() => { const r = DB.getCustomers(); return Array.isArray(r) ? ('array len ' + r.length) : (typeof r + ' = ' + JSON.stringify(r).slice(0,40)); })());
      L.push('_get src            : ' + DB._get.toString().replace(/\s+/g, ' ').slice(0, 170));
    } catch (e) { L.push('probe error: ' + (e.message || e)); }
    try {
      const snap = await this._col().get();
      L.push('SERVER customers    : ' + snap.size + '  (live get from customers_v2)');
    } catch (e) {
      L.push('SERVER get ERROR    : ' + (e.code || '') + ' ' + (e.message || e));
    }
    L.push('— recent activity —');
    L.push(...(this._log.length ? this._log.slice(-18) : ['(no activity logged)']));
    return L.join('\n');
  },

  // ── Un-acked local writes ─────────────────────────────────────────────────
  // A record we wrote locally is "un-acked" until a server snapshot confirms it.
  // The set is persisted to sessionStorage so it survives a page refresh (in the
  // Tauri WebView sessionStorage survives F5; on the web it survives same-tab
  // reloads).  This is what stops a just-added customer from vanishing when the
  // listener's first snapshot — delivered before our write is acknowledged, or
  // from a cache that didn't persist the write — arrives without that record.
  _loadUnacked() {
    if (this._unacked) return this._unacked;
    try { this._unacked = new Set(JSON.parse(sessionStorage.getItem(this._PEND_KEY) || '[]')); }
    catch { this._unacked = new Set(); }
    return this._unacked;
  },
  _saveUnacked() {
    try { sessionStorage.setItem(this._PEND_KEY, JSON.stringify([...this._loadUnacked()])); } catch {}
  },

  // Called from nav.js / on sync:ready. Idempotent.
  init() {
    if (this._ready) return;
    if (typeof Sync === 'undefined' || !Sync.ready || !Sync._db || !window.firebase) return;
    this._db       = Sync._db;
    this._deviceId = Sync._deviceId;
    this._loadUnacked();
    this._ready = true;
    this._logLine('init: ready (orgId=' + Sync._orgId + ')');
    const cachedFp = this._withinTrustWindow() ? this._loadCachedFp() : null;
    if (cachedFp) {
      this._serverFp = cachedFp;
      this._logLine('init: within trust window — skip re-attach, reuse cached fingerprint (' + cachedFp.size + ' ids)');
    } else {
      this._attach();
    }
    // Flush any local changes that happened before we were ready (in order).
    const q = this._pending.splice(0);
    q.forEach(n => { this._pushLocal(n).catch(e => console.warn('[CustomerSync] queued push', e)); });
    // Re-push records written locally last session but never confirmed by the
    // server (sessionStorage un-acked set survives F5). Guarantees a just-added
    // customer actually reaches Firestore even if the prior attempt was interrupted.
    if (this._unacked.size) {
      const localNow = ((typeof DB !== "undefined") ? DB.getCustomers() : []) || [];
      const repush = localNow.filter(c => c && c.id && this._unacked.has(c.id));
      if (repush.length) {
        this._logLine('re-pushing ' + repush.length + ' un-acked local record(s)');
        this._commit(repush, []).catch(e => console.warn('[CustomerSync] re-push', e));
      }
    }
    console.log('[CustomerSync] ready');
  },

  // ── Live listener: snapshot → local copy (server is truth) ──────────────────
  _attach() {
    this._markAttachTime();
    this._attachedAt = Date.now();
    this._unsub = this._col().onSnapshot(
      { includeMetadataChanges: true },
      (snap) => {
        // EMPTY snapshot:
        //   • fromCache → the local Firestore cache may simply be cold (offline /
        //     first paint before the server reply). NOT a reliable "empty" signal —
        //     ignore it so we never wipe local customers on a cold start.
        //   • !fromCache → the SERVER genuinely has no customers (e.g. a purge, or a
        //     brand-new project). Apply emptiness locally. We do NOT auto-migrate
        //     local→server here: that would resurrect a deliberate purge.
        const unacked = this._loadUnacked();
        const fromCache = snap.metadata.fromCache;
        this._logLine(`snapshot: size=${snap.size} empty=${snap.empty} fromCache=${fromCache}`);

        if (snap.empty) {
          // Server genuinely empty (only trust a server snapshot, not a cold cache).
          // Still retain any un-acked local adds so a brand-new customer isn't wiped.
          if (!fromCache) {
            const extra = this._retainUnacked(new Set(), unacked);
            this._logLine(`SERVER EMPTY (!fromCache) → applying ${extra.length} (retained only)`);
            DB.setLocalOnly(DB.K.CUSTOMERS, extra);
            this._emit();
            this._saveCachedFp();   // (empty) — lets a trust-window page reuse this state too
          } else {
            this._logLine('empty fromCache → ignored (no wipe)');
          }
          // Only seed on a real SERVER snapshot — seeding on an empty cold cache
          // caused the server snapshot right after to toast every existing customer as "added".
          if (!fromCache) this._seeded = true;
          return;
        }

        // Build the canonical list from the snapshot, de-duplicating by name.
        // Duplicate uploads (same name, different doc id) are collapsed to the
        // smallest doc id — deterministic, so every device picks the same one —
        // and the extras are deleted from the server to stop them resyncing.
        const byName = new Map();
        const serverAckedIds = new Set();   // ids whose doc is confirmed BY THE SERVER (not a local pending write)
        snap.forEach(d => {
          const rec = this._stripMeta(d.data());
          rec.id = rec.id || d.id;
          // A doc with hasPendingWrites is only our own local write echoed back —
          // NOT server confirmation. Only count server-acked docs as "confirmed".
          if (!d.metadata.hasPendingWrites) serverAckedIds.add(rec.id);
          const key = rec.name != null ? 'n:' + String(rec.name) : 'i:' + d.id;
          if (!byName.has(key)) byName.set(key, []);
          byName.get(key).push({ docId: d.id, rec });
        });
        const list = [];
        const dupDel = [];
        for (const arr of byName.values()) {
          arr.sort((a, b) => (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
          list.push(arr[0].rec);
          for (let i = 1; i < arr.length; i++) dupDel.push(arr[i].docId);
        }
        const serverIds = new Set(list.map(c => c.id));

        // Confirm un-acked records ONLY once the SERVER has acknowledged them
        // (doc present without pendingWrites). Clearing on a pending/cached echo
        // was the bug: a refresh before the real server write lost the record.
        let unackedChanged = false;
        for (const id of [...unacked]) {
          if (serverAckedIds.has(id)) { unacked.delete(id); unackedChanged = true; }
        }
        // A server snapshot that explicitly removes a record clears its un-acked
        // flag too (it was deleted before it could be confirmed as an add).
        if (!fromCache) {
          snap.docChanges().forEach(ch => {
            if (ch.type === 'removed' && unacked.delete(ch.doc.id)) unackedChanged = true;
          });
        }
        if (unackedChanged) this._saveUnacked();

        // Maintain the server fingerprint map from genuine SERVER snapshots only
        // (not a cold cache). onLocalChange diffs against this to decide what to push.
        if (!fromCache) {
          const fp = new Map();
          for (const c of list) { if (c && c.id) fp.set(c.id, this._fp(c)); }
          this._serverFp = fp;
          this._saveCachedFp();
        }

        // Apply server truth + still-un-acked local adds, WITHOUT pushing back.
        const finalList = this._retainUnacked(serverIds, unacked, list);
        DB.setLocalOnly(DB.K.CUSTOMERS, finalList);
        const after = (((typeof DB !== "undefined") ? DB.getCustomers() : []) || []).length;
        const ck = DB.K.CUSTOMERS;
        const cacheLen = (DB._cache && DB._cache[ck]) ? DB._cache[ck].length : 'none';
        const inIdb = (DB._idbKeys && typeof DB._idbKeys.has === 'function') ? DB._idbKeys.has(ck) : '?';
        this._logLine(`applied: server=${list.length} final=${finalList.length} key=${ck} cache=${cacheLen} idb=${inIdb} → getCustomers=${after}`);
        this._emit();

        // Clean up duplicate server docs (idempotent; both devices delete the same ids).
        if (dupDel.length) this._deleteDocs(dupDel);

        // Activity toasts for changes made on OTHER devices (only after first SERVER snapshot).
        if (fromCache) return;
        if (!this._seeded) { this._seeded = true; return; }
        let shown = 0;
        for (const ch of snap.docChanges()) {
          if (shown >= 3) break;
          const r = ch.doc.data();
          if (!r || r._by === this._deviceId) continue;       // our own echo
          if (ch.doc.metadata.hasPendingWrites) continue;       // not yet server-acked
          const action = ch.type === 'added' ? 'add' : ch.type === 'removed' ? 'del' : 'edit';
          if (Sync._isFreshRemoteChange && !Sync._isFreshRemoteChange(r._ts, this._attachedAt, action)) continue;
          if (Sync._activityToast) {
            Sync._activityToast({ typeKey: 'customers_v2', action,
              name: Sync._recordName('customers_v2', r), byName: r._byName });
          }
          shown++;
        }
      },
      (err) => console.warn('[CustomerSync] listener error:', err.code, err.message)
    );
  },

  _emit() {
    window.dispatchEvent(new CustomEvent('sync:updated', { detail: { key: 'wt_customers' } }));
    window.dispatchEvent(new CustomEvent('sync:pulled'));
  },

  // Append still-un-acked local records (not present in serverIds) to a server
  // list, reading their current data from the local copy. Returns the merged list.
  _retainUnacked(serverIds, unacked, baseList) {
    const list = Array.isArray(baseList) ? baseList.slice() : [];
    if (!unacked || !unacked.size) return list;
    // ONLY retain records still awaiting server acknowledgement (precise). The set
    // is cleared the instant the server confirms OR removes a record, so this can
    // never resurrect a delete. (An earlier blanket "createdAt < 5min" rule caused
    // a ghost: a customer added then deleted within 5 min reappeared locally.)
    const localNow = ((typeof DB !== "undefined") ? DB.getCustomers() : []) || [];
    for (const c of localNow) {
      if (c && c.id && unacked.has(c.id) && !serverIds.has(c.id)) list.push(c);
    }
    return list;
  },

  async _deleteDocs(ids) {
    try {
      const col = this._col();
      let batch = this._db.batch(), ops = 0;
      for (const id of ids) {
        batch.delete(col.doc(id));
        if (++ops >= 450) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('customers_v2:dedup', ops); batch = this._db.batch(); ops = 0; }
      }
      if (ops > 0) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('customers_v2:dedup', ops); }
      console.log('[CustomerSync] removed', ids.length, 'duplicate server docs');
    } catch (e) { console.warn('[CustomerSync] dup cleanup failed', e); }
  },

  // ── Local change → Firestore (called by DB._set on every customer write) ────
  // We IGNORE db's `prev`: addCustomer/saveCustomers mutate the cached array in
  // place (a = getCustomers(); a.push(c); saveCustomers(a)), so by the time _set
  // runs, db's prev === next and a naive diff sees no change. Instead we diff the
  // new array against _serverFp (what the server actually holds), which is the
  // reliable source of "what changed".
  onLocalChange(prev, next) {
    const nn = Array.isArray(next) ? next.length : 0;
    this._logLine(`onLocalChange next=${nn} ready=${this._ready}`);
    this._pushLocal(next).catch(e => this._logLine('push REJECTED: ' + (e.code || '') + ' ' + (e.message || e)));
  },

  async _pushLocal(next) {
    if (!this._ready) { this._pending.push(next); this._logLine('not ready → queued'); return; }
    const nextArr  = Array.isArray(next) ? next : [];
    const nextById = new Map(nextArr.filter(r => r && r.id).map(r => [r.id, r]));
    const fp = this._serverFp || new Map();

    // Upsert: in the local array but the server has no copy / a different copy.
    const upserts = nextArr.filter(r => r && r.id && fp.get(r.id) !== this._fp(r));
    // Delete: the server has it but the local array no longer does.
    let deletes = [...fp.keys()].filter(id => !nextById.has(id));
    // v1.0.239: never let a device with an incomplete/seeded local wipe the
    // collection. Upserts still go; only the deletes are dropped.
    if (typeof Sync !== 'undefined' && Sync.massDeleteBlocked &&
        Sync.massDeleteBlocked('customers_v2', deletes.length, fp.size)) {
      this._logLine('BLOCKED ' + deletes.length + ' delete(s) of ' + fp.size + ' — local looks incomplete');
      deletes = [];
    }
    if (!upserts.length && !deletes.length) return;

    // Mark upserts un-acked (retained until the server confirms); clear on delete.
    const unacked = this._loadUnacked();
    upserts.forEach(r => unacked.add(r.id));
    deletes.forEach(id => unacked.delete(id));
    this._saveUnacked();

    await this._commit(upserts, deletes);
  },

  async _commit(upserts, deletes) {
    if (!upserts.length && !deletes.length) return;
    const col = this._col();
    const meta = () => ({
      _by: this._deviceId,
      _byName: Sync._deviceName(),
      _ts: firebase.firestore.FieldValue.serverTimestamp(),
    });
    let batch = this._db.batch(), ops = 0;
    const flush = async () => { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('customers_v2', ops); batch = this._db.batch(); ops = 0; };
    for (const r of upserts) {
      batch.set(col.doc(r.id), { ...this._stripMeta(r), ...meta() }, { merge: true });
      if (++ops >= 450) await flush();
    }
    for (const id of deletes) {
      batch.delete(col.doc(id));
      if (++ops >= 450) await flush();
    }
    if (ops > 0) {
      this._logLine(`committing ${upserts.length} upsert, ${deletes.length} delete …`);
      await batch.commit();
      if ((window.Sync && Sync.countWrite)) Sync.countWrite('customers_v2', ops);
      this._logLine(`commit OK (${upserts.length} upsert, ${deletes.length} delete)`);
    }
  },
};

// Auto-init once sync.js signals ready (Firestore handle available).
window.addEventListener('sync:ready', () => { try { CustomerSync.init(); } catch (e) { console.warn('[CustomerSync] init', e); } });
// In case sync was already ready before this script loaded.
if (typeof Sync !== 'undefined' && Sync.ready) { try { CustomerSync.init(); } catch {} }
