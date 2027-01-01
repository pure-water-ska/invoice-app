// sync.js — Real-time Firestore sync engine
// ─────────────────────────────────────────────────────────────────────────────
// โหลดหลัง firebase-config.js (inject โดย nav.js อัตโนมัติ)
// ถ้าไม่มี FIREBASE_CONFIG → ทำงานเป็น no-op, ไม่กระทบ localStorage เดิมเลย
// ─────────────────────────────────────────────────────────────────────────────

var Sync = {
  ready:          false,
  _db:            null,
  _orgId:         null,
  _uid:           null,
  // Per-device UUID — unique per browser instance, persisted in IndexedDB
  // (survives localStorage.clear()).  Loaded asynchronously by _initDeviceId()
  // at the very start of init() before any Firestore calls.
  // Used instead of _uid to detect "my own echo" vs "remote change" because
  // all devices share the same Firebase team account (same _uid everywhere).
  _deviceId:      null,
  _online:        navigator.onLine,
  _unsubscribers: [],
  _skipInitialMs: 800,        // ms to ignore incoming snapshots (= our own writes)
  _ignoreUntil:   {},         // { [lsKey]: epoch ms } — per-key ignore window
  _pendingLsKey:  'wt_sync_pending',
  _pendingDeletesKey: 'wt_sync_pending_deletes', // durable queue for explicit Firestore doc deletes (invoice edit / delete)
  _lastSyncKey:   'wt_sync_lastAt',
  _lastPulledKey: 'wt_sync_lastPulledAt', // set at end of every successful _pullAll(); used for delta optimisation
  _tombstoneKey:  'wt_sync_tombstones',  // persists deleted IDs across page loads
  _tombstoneTTL:  30 * 60 * 1000,        // 30 minutes — auto-expire if purge never ran
  _serverIds:     {},                    // { [colName]: Set<id> } cached from last _pullAll
  _pullIds:       {},                    // { [colName]: Set<id> } IDs seen at _pullAll time — used by listener to distinguish "new this session" vs "deleted on another device"
  _lastPushedIds: {},                    // { [colName]: Set<id> } IDs from the most recent push() call — used to detect same-debounce-window add→delete (where ADD is cancelled and _serverIds never gets the new ID)
  _pushDebounce:  {},                    // { [lsKey]: timeoutId } — debounce rapid collection writes
  _docDebounce:   {},                    // { [lsKey]: timeoutId } — debounce DOCUMENTS writes (opt ①)
  _pendingWrite:  {},                    // { [lsKey]: boolean } — true while a debounced write is in-flight; listener skips snapshots during this window to avoid overwriting just-modified local data (e.g. cancelled payment)
  _lastFromCache: undefined,             // last known snapshot.metadata.fromCache value — deduplicates sync:connectionstate events
  _lastDocJson:   {},                    // { [lsKey]: string } — JSON fingerprint of last written DOCUMENT; skip write if unchanged (opt ②)
  _lastDocIds:    {},                    // { [docName]: Set<id> } — IDs last seen for an array DOCUMENT; used to tombstone deletions so a pull/listener can't restore a deleted record (customers, products, …)
  _lastSyncedRecs:{},                    // { [colName]: Map<id,string> } — JSON fingerprint per record; diff to send only changed records (opt ③)
  _listenerSeeded:{},                   // { [colName]: boolean } — true after the initial onSnapshot delivery (all docs "added"); toasts suppressed until then
  ARCHIVE_MONTHS:    6,                  // invoices older than this are not fetched on page load (date-filtered _pullAll)
  _persistedSidsKey: 'wt_sync_sids',    // localStorage key for per-collection Set<id> that survives page reloads — enables tombstone-deletion of archived invoices outside the pull window

  // ── Large collections → one Firestore doc per record ──────────────────────
  // (avoids 1 MB Firestore document limit for busy businesses)
  COLLECTIONS: {
    'wt_invoices':  'invoices',
    'wt_payments':  'payments',
    // NOTE: wt_customers is intentionally NOT here. Customer sync is handled by a
    // dedicated, self-contained module (customer-sync.js) using the customers_v2
    // collection where the Firestore snapshot is the SINGLE source of truth — no
    // tombstones, no _serverIds, no reconcile/known-ids. The general sync.js
    // machinery (tombstones + union merge + _writeKey diff) fought itself for
    // customers and could neither delete reliably nor stop phantom re-uploads.
  },

  // ── Small/medium collections → one Firestore document holds the whole array ─
  DOCUMENTS: {
    // NOTE: wt_products & wt_pricing are intentionally NOT here. Like customers,
    // they are handled by dedicated single-source-of-truth modules
    // (product-sync.js / pricing-sync.js via collection-sync.js) using the
    // products_v2 / pricing_v2 collections. The old whole-array DOCUMENT sync
    // had the same in-place-mutation diff blindness that broke customer adds.
    'wt_settings':        'settings',
    // wt_users moved to its own single-source-of-truth module (user-sync.js,
    // users_v2). The old whole-array DOCUMENT sync shared the in-place-mutation
    // diff bug, so a newly added user didn't reliably reach other devices.
    'wt_returns':         'returns',
    'wt_versions':        'versions',
    'wt_pay_methods':          'pay_methods',
    'wt_transfer_accounts':    'transfer_accounts',
    'wt_cap_colors':      'cap_colors',
    'wt_cap_receipts':    'cap_receipts',
    'wt_cap_deductions':  'cap_deductions',
    // wt_price_history migrated to Cloudflare D1 (price-history-sync.js) after
    // exceeding Firestore's hard 1 MiB single-document limit (>1,048,576 bytes).
    'wt_inv_counter':     'inv_counter',
    'wt_activity':        'activity_log',   // activity log — local-only (see NO_SYNC)
    'wt_logins':          'login_log',      // login history — local-only (see NO_SYNC)
  },

  // ── Keys excluded from Firestore sync ─────────────────────────────────────
  // These stay in localStorage only — never pushed or pulled from Firestore.
  //
  // Rationale:
  //   wt_activity / wt_logins — append-only logs that grow without bound.
  //     Storing them as DOCUMENTS means every new log entry rewrites the ENTIRE
  //     growing array to Firestore.  After 3 months the payload can be 2,000+
  //     records per write.  No device needs to see another device's activity
  //     feed in real time, so the sync provides zero value.
  //   wt_errors — local debug log; no value syncing it.
  //
  // To re-enable sync for any key, remove it from this Set and add it back to
  // DOCUMENTS (and the corresponding Firestore doc comment).
  NO_SYNC: new Set([
    'wt_activity',
    'wt_logins',
    'wt_errors',
    // The write counter MUST stay here. It exists to measure Firestore writes, so
    // syncing it would make every measurement cause another write — circular, and
    // capable of burning a daily quota by itself.
    'wt_write_stats',
    'wt_read_stats',
    // The notification log records what arrived on THIS device. Syncing it would both
    // defeat its purpose and write once per change per device, on an account where
    // Firestore writes are already the resource running out.
    'wt_notifications',
    // Migrated to Cloudflare D1 (price-history-sync.js) — exceeded Firestore 1 MiB doc limit.
    'wt_price_history',
  ]),

  // ── Firestore write counter (v1.0.270) ──────────────────────────────────────
  // On 26 Nov 2026 the daily free write quota (20,000/day on Spark) ran out and the
  // atomic invoice-number reservation failed with resource-exhausted — so 251169-005 and
  // -006 went out on numbers that were checked free but never reserved, the exact shape
  // that duplicated four numbers once before. Reads still worked, which is why only the
  // write path failed.
  //
  // Modelling normal use gives TENS of writes a day, not 20,000, so reading the code was
  // never going to find where they went: the candidates all costed out cheap (pricing
  // batches 3,279 rules into ~32 product docs; delta sync seeds its fingerprints from the
  // whole local array, so it does not re-push). The Firebase console reports a daily
  // aggregate with no breakdown by collection, and does not attribute onSnapshot traffic
  // at all. So the count has to come from the client.
  //
  // Every commit site reports its op count here. Totals are kept per day, per label, in
  // a local-only key, and shown by ตรวจการเขียน in Settings.
  _wstats: null,
  _wstatsDirty: false,

  _wstatsToday() { return new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10); },

  _loadWstats() {
    if (this._wstats) return this._wstats;
    let v = null;
    // _getObj, not _get: the stats are an OBJECT keyed by day, and _get coerces a
    // missing or unparsable value to []. An earlier version called DB._getArray, which
    // does not exist on DB at all — it threw into the catch below, so _wstats started
    // EMPTY on every page load and each page overwrote the day's running total with
    // only its own writes. The counter shipped in v1.0.270 has therefore never
    // accumulated, and ตรวจการเขียน always reported "ยังไม่มีข้อมูล".
    try { v = (typeof DB !== 'undefined') ? DB._getObj('wt_write_stats', null) : null; } catch (e) {}
    this._wstats = (v && !Array.isArray(v)) ? v : {};
    return this._wstats;
  },

  // n is the number of Firestore WRITE OPERATIONS, not the number of commits: a batch of
  // 300 set() calls is 300 writes against the quota, which is the whole point of counting
  // here rather than counting commits.
  countWrite(label, n) {
    try {
      if (!n || n < 0) return;
      const all = this._loadWstats();
      const day = this._wstatsToday();
      const d = all[day] || (all[day] = {});
      d[label] = (d[label] || 0) + n;
      d._total = (d._total || 0) + n;
      // Keep a fortnight — enough to see a pattern, small enough to stay cheap.
      const days = Object.keys(all).sort();
      while (days.length > 14) delete all[days.shift()];
      this._wstatsDirty = true;
      if (!this._wstatsTimer) {
        this._wstatsTimer = setTimeout(() => {
          if (typeof this._flushWstatsNow === 'function') { this._flushWstatsNow(); return; }
          this._wstatsTimer = null;
          if (!this._wstatsDirty) return;
          this._wstatsDirty = false;
          try { if (typeof DB !== 'undefined') DB.setLocalOnly('wt_write_stats', this._wstats); } catch (e) {}
        }, 4000);
      }
    } catch (e) {}
  },

  _flushWstatsNow() {
    try {
      if (this._wstatsTimer) { clearTimeout(this._wstatsTimer); this._wstatsTimer = null; }
      if (!this._wstatsDirty || !this._wstats) return;
      this._wstatsDirty = false;
      // setLocalOnly: cache + HDD/localStorage, never a push. NO_SYNC covers the key
      // as well, so this is belt and braces on purpose.
      if (typeof DB !== 'undefined') DB.setLocalOnly('wt_write_stats', this._wstats);
    } catch (e) {}
  },

  // ── Firestore read counter (local-only, mirrors wt_write_stats) ────────────
  // Exact for .get() queries (snap.size) and close estimate for non-cached
  // onSnapshot() deliveries (!snap.metadata.fromCache). Synced to Cloudflare D1
  // quota_stats with 0 Firestore writes.
  _rstats: null,
  _rstatsDirty: false,
  _persistenceState: 'unknown',

  _loadRstats() {
    if (this._rstats) return this._rstats;
    let v = null;
    try { v = (typeof DB !== 'undefined') ? DB._getObj('wt_read_stats', null) : null; } catch (e) {}
    this._rstats = (v && !Array.isArray(v)) ? v : {};
    return this._rstats;
  },

  countRead(label, n) {
    try {
      if (!n || n < 0) return;
      const all = this._loadRstats();
      const day = this._wstatsToday();
      const d = all[day] || (all[day] = {});
      d[label] = (d[label] || 0) + n;
      d._total = (d._total || 0) + n;
      const days = Object.keys(all).sort();
      while (days.length > 14) delete all[days.shift()];
      this._rstatsDirty = true;
      if (!this._rstatsTimer) {
        this._rstatsTimer = setTimeout(() => {
          if (typeof this._flushRstatsNow === 'function') { this._flushRstatsNow(); return; }
          this._rstatsTimer = null;
          if (!this._rstatsDirty) return;
          this._rstatsDirty = false;
          try { if (typeof DB !== 'undefined') DB.setLocalOnly('wt_read_stats', this._rstats); } catch (e) {}
        }, 4000);
      }
    } catch (e) {}
  },

  _flushRstatsNow() {
    try {
      if (this._rstatsTimer) { clearTimeout(this._rstatsTimer); this._rstatsTimer = null; }
      if (!this._rstatsDirty || !this._rstats) return;
      this._rstatsDirty = false;
      if (typeof DB !== 'undefined') DB.setLocalOnly('wt_read_stats', this._rstats);
    } catch (e) {}
  },

  // ── Proportional mass-delete guard for the per-record sync modules (v1.0.239) ──
  // The >5 guard in _writeKey only covers COLLECTIONS (invoices/payments). Customers,
  // products, users and pricing are owned by collection-sync.js / customer-sync.js /
  // pricing-grouped-sync.js, which compute "delete = on the server, absent locally"
  // with no size limit at all. On 23 Sep 2026 a device came up with a seeded local
  // (1 customer "ร้านทดสอบ", 7 price rules), diffed it against the server fingerprint
  // and deleted 98 customers + ~3,270 price rules from Firestore; the listener then
  // propagated the empty state to every device.
  //
  // A FLAT threshold cannot work here: retiring ราคากลาง (v1.0.235) legitimately
  // deletes 59 rules in one savePricing. So the rule is proportional — a single push
  // may not delete more than _MASS_DEL_MIN records AND more than _MASS_DEL_FRAC of
  // what the server holds. The wipe (98/99 = 99%, 3,272/3,279 = 99.8%) is blocked;
  // the retirement (59/3,279 = 1.8%) and every ordinary delete pass through.
  //
  // Blocked pushes keep their upserts — only the deletes are dropped — so a device
  // with stale local still can't lose a genuine edit.
  _MASS_DEL_MIN: 20,
  _MASS_DEL_FRAC: 0.30,
  allowMassDelete: false,   // set true only by an admin tool that means it

  massDeleteBlocked(name, delCount, serverCount) {
    if (this.allowMassDelete) return false;
    if (!(delCount > this._MASS_DEL_MIN)) return false;
    if (!serverCount || !(delCount > serverCount * this._MASS_DEL_FRAC)) return false;
    const pct = serverCount ? Math.round(delCount / serverCount * 100) : 0;
    const msg = name + ': blocked a push that would delete ' + delCount + ' of ' +
                serverCount + ' records (' + pct + '%) — local looks incomplete';
    try { console.warn('[Sync] ' + msg); } catch {}
    // Throttle the log: while local stays incomplete this fires on every save, and
    // wt_errors only keeps the last 200 entries — unthrottled it would flush every
    // other diagnostic out of the ring buffer.
    this._massDelLogged = this._massDelLogged || {};
    const now = Date.now();
    if (!(this._massDelLogged[name] > now - 60000)) {
      this._massDelLogged[name] = now;
      try {
        if (typeof DB !== 'undefined' && DB.logError) {
          DB.logError('SYNC-DEL-BLOCKED', msg, { collection: name, deletes: delCount, server: serverCount, pct });
        }
      } catch {}
    }
    return true;
  },

  // ── Tombstones: persist deleted record IDs so _pullAll + listener won't restore them ──
  // ── Self-healing sweep for superseded invoice pages (v1.0.242) ──────────────
  // saveInvoiceEdit() deletes the pre-edit page docs with a bare batch.commit() that
  // is never retried, and the tombstone hiding them meanwhile expires after
  // _tombstoneTTL (30 min) — at which point _applyTombstones CLEARS the marker for
  // every device and RE-ADMITS the stale doc. So one missed commit leaves the old
  // page live forever. Measured: 10 of 26 ever-edited invoice numbers (47% of the
  // edits made since the explicit delete shipped in v1.0.185).
  //
  // This re-issues the delete for any page DB.findSupersededPages() identifies as
  // strictly superseded. It runs once per session and is idempotent, so a commit
  // that fails today is simply retried on the next session instead of being lost —
  // which is what the original fire-and-forget delete lacked.
  //
  // Deliberately NOT a fix for duplicate CREATES (two records, equal editCount):
  // findSupersededPages skips ties, because there is no safe automatic winner.
  _SWEEP_MAX: 25,
  _sweepKey: 'wt_sweep_pages_done',

  // Was DISABLED in v1.0.245 (emergency stop), RE-ENABLED in v1.0.246 once the rule
  // superseded purely by editCount, and a BRAND-NEW invoice has editCount 0. If it lands
  // on the same invoiceNumber+customerId+page as an existing EDITED invoice (editCount 1),
  // the new one is classified as the stale pre-edit page and deleted from Firestore. The
  // creating device keeps its local copy (the invoices listener is union-only and never
  // removes), so it looks saved there and is missing everywhere else — reported live on
  // 24 Sep 2026. Same outcome without any number collision: create then edit, and if the
  // new record's push has not landed when the sweep deletes the pre-edit doc, the server
  // is left with neither.
  // The repair itself was sound; the ORDERING rule was not. findSupersededPages now
  // requires TWO independent proofs before dropping anything — the record must be
  // genuinely OLDER than the one kept (decoded from the id timestamp), AND its total
  // must match a version the keeper actually records in editHistory[].previous.
  // Either alone rules out a brand-new invoice.
  _SWEEP_ENABLED: true,

  async sweepSupersededPages(force) {
    if (!this._SWEEP_ENABLED) return null;
    if (!this.ready || !this._db || typeof DB === 'undefined') return null;
    if (!force) {
      try { if (sessionStorage.getItem(this._sweepKey)) return null; } catch {}
    }
    let groups;
    try { groups = DB.findSupersededPages(); } catch (e) { return null; }
    if (!groups || !groups.length) {
      try { sessionStorage.setItem(this._sweepKey, '1'); } catch {}
      return { groups: 0, deleted: 0 };
    }

    const ids = groups.reduce((a, g) => a.concat(g.dropIds), []);

    // Same spirit as the _writeKey mass-delete guard: a sweep should clean up a
    // handful of stale pages. A large number means the local array is wrong (cold
    // cache, interrupted pull), not that 40 invoices were all edited — refuse and
    // say so rather than deleting invoice records on a bad read.
    if (ids.length > this._SWEEP_MAX) {
      try {
        DB.logError('PAGE-SWEEP-BLOCKED',
          `พบหน้าเก่าค้าง ${ids.length} รายการ (เกิน ${this._SWEEP_MAX}) — ไม่ลบอัตโนมัติ`,
          { groups: groups.length, ids: ids.slice(0, 40) });
      } catch {}
      return { groups: groups.length, deleted: 0, blocked: true };
    }

    // Hide them locally right away. setLocalOnly writes cache + HDD/localStorage
    // WITHOUT re-pushing, so this cannot echo back into Firestore as an edit.
    try {
      const keep = DB.getInvoices().filter(i => !(i && ids.includes(i.id)));
      DB.setLocalOnly(DB.K.INVOICES, keep);
    } catch {}

    // Tombstone (suppresses the doc until the server delete lands) then delete.
    try { this._addTombstones('invoices', ids); } catch {}
    try {
      const col = this._orgRef().collection('invoices');
      let batch = this._db.batch(), n = 0;
      for (const id of ids) {
        batch.delete(col.doc(id));
        if (++n >= 450) { await batch.commit(); this.countWrite('invoices:sweep-delete', n); batch = this._db.batch(); n = 0; }
      }
      if (n > 0) { await batch.commit(); this.countWrite('invoices:sweep-delete', n); }
      try { sessionStorage.setItem(this._sweepKey, '1'); } catch {}
      try {
        DB.logError('PAGE-SWEEP',
          `ลบหน้าเก่าที่ค้างจากการแก้ไข ${ids.length} รายการ จาก ${groups.length} ใบกำกับ`,
          { invoices: groups.map(g => g.invoiceNumber), ids });
      } catch {}
      return { groups: groups.length, deleted: ids.length };
    } catch (e) {
      // Left in the queue by omission: the session flag is NOT set, so the next
      // session sweeps again. This is the durability the original delete lacked.
      try {
        DB.logError('PAGE-SWEEP-FAILED',
          `ลบหน้าเก่าไม่สำเร็จ: ${(e && e.message) || e}`,
          { invoices: groups.map(g => g.invoiceNumber), ids });
      } catch {}
      return { groups: groups.length, deleted: 0, error: (e && e.message) || String(e) };
    }
  },

  _getTombstones(colName) {
    try {
      const all = JSON.parse(localStorage.getItem(this._tombstoneKey) || '{}');
      return all[colName] || {};
    } catch { return {}; }
  },

  _addTombstones(colName, ids) {
    try {
      const all = JSON.parse(localStorage.getItem(this._tombstoneKey) || '{}');
      if (!all[colName]) all[colName] = {};
      const now = Date.now();
      ids.forEach(id => { all[colName][id] = now; });
      localStorage.setItem(this._tombstoneKey, JSON.stringify(all));
    } catch {}
    // Propagate the deletion to other devices via Firestore
    this._fsPushDeletions(colName, ids);
  },

  _clearLocalTombstones(colName, ids) {
    try {
      const all = JSON.parse(localStorage.getItem(this._tombstoneKey) || '{}');
      if (!all[colName]) return;
      ids.forEach(id => delete all[colName][id]);
      if (!Object.keys(all[colName]).length) delete all[colName];
      if (!Object.keys(all).length) localStorage.removeItem(this._tombstoneKey);
      else localStorage.setItem(this._tombstoneKey, JSON.stringify(all));
    } catch {}
  },

  _clearTombstones(colName, ids) {
    this._clearLocalTombstones(colName, ids);
    // Propagate the un-delete to other devices
    this._fsClearDeletions(colName, ids);
  },

  // ── Firestore-propagated deletions ─────────────────────────────────────────
  // Array DOCUMENTS (customers, users, products…) are stored whole. When one
  // device deletes a record, another device that still has it would re-merge it
  // back as a "local-only" record — so the delete never sticks across devices.
  // A shared doc data/_deletions records every deleted ID per docName; all
  // devices read it, drop those IDs, and never re-upload them. This is what
  // makes a delete on device A propagate to device B.
  _deletionsDoc: '_deletions',

  _fsDeletionsRef() {
    return this._orgRef().collection('data').doc(this._deletionsDoc);
  },

  // Record deletions in Firestore (best-effort, field-path merge so concurrent
  // device writes don't clobber each other).
  _fsPushDeletions(name, ids) {
    if (!this._db || !ids || !ids.length) return;
    try {
      const ref = this._fsDeletionsRef();
      const now = Date.now();
      const updates = { ts: firebase.firestore.FieldValue.serverTimestamp(), by: this._deviceId };
      ids.forEach(id => { updates[`d.${name}.${id}`] = now; });
      ref.update(updates).catch(() => {
        // Doc doesn't exist yet → create it
        const d = {}; d[name] = {}; ids.forEach(id => { d[name][id] = now; });
        ref.set({ d, ts: firebase.firestore.FieldValue.serverTimestamp(), by: this._deviceId }, { merge: true }).catch(() => {});
      });
    } catch {}
  },

  // Remove deletion entries (when a record with the same id is re-added)
  _fsClearDeletions(name, ids) {
    if (!this._db || !ids || !ids.length) return;
    try {
      const ref = this._fsDeletionsRef();
      const updates = {};
      ids.forEach(id => { updates[`d.${name}.${id}`] = firebase.firestore.FieldValue.delete(); });
      ref.update(updates).catch(() => {});
    } catch {}
  },

  // Merge a Firestore deletions map { docName: { id: ts } } INTO the local
  // tombstone store WITHOUT re-pushing (avoids a loop). Timestamps are refreshed
  // to "now" so a Firestore-sourced deletion never expires via the local TTL
  // while it still exists server-side. Returns the set of affected docNames.
  _remoteColDeletes: {},
  _COL_DELETE_TTL: 30 * 24 * 3600 * 1000,   // keep collection deletion signals for 30 days

  _mergeDeletionsLocal(dmap) {
    const affected = new Set();
    if (!dmap || typeof dmap !== 'object') return affected;
    const colNames = new Set(Object.values(this.COLLECTIONS || {}));
    if (!this._remoteColDeletes) this._remoteColDeletes = {};
    try {
      const all = JSON.parse(localStorage.getItem(this._tombstoneKey) || '{}');
      const now = Date.now();
      for (const [name, ids] of Object.entries(dmap)) {
        if (!ids || typeof ids !== 'object') continue;
        if (colNames.has(name)) {
          // Track collection (invoices/payments) deletions separately from the 3-item
          // DOCUMENT poison cap so a week of normal invoice edits/deletes propagates
          // cleanly while still guarding against bulk wipes in _applyRemoteColDeletions.
          const set = new Set();
          for (const [id, ts] of Object.entries(ids)) {
            const t = Number(ts) || 0;
            if (!t || (now - t <= this._COL_DELETE_TTL)) set.add(id);
          }
          this._remoteColDeletes[name] = set;
          if (set.size > 0) affected.add(name);
          continue;
        }
        if (!all[name]) all[name] = {};
        for (const id of Object.keys(ids)) {
          all[name][id] = now;           // refresh ts so TTL doesn't expire it
          affected.add(name);
        }
      }
      localStorage.setItem(this._tombstoneKey, JSON.stringify(all));
    } catch {}
    return affected;
  },

  // Apply server-confirmed collection deletions (from data/_deletions) to local
  // invoices/payments arrays. Guarded against bulk wipes (cap: max(50, 10% of local)).
  _applyRemoteColDeletions(colName, lsKey, delByName, serverTs) {
    const delSet = this._remoteColDeletes && this._remoteColDeletes[colName];
    if (!delSet || delSet.size === 0 || !lsKey) return false;
    try {
      const arr = JSON.parse(this._localRead(lsKey) || '[]');
      if (!Array.isArray(arr) || !arr.length) return false;
      const removed = arr.filter(r => r && r.id && delSet.has(r.id));
      if (!removed.length) return false;
      const maxDrop = Math.max(50, Math.floor(arr.length * 0.1));
      if (removed.length > maxDrop) {
        console.warn(`[Sync] Ignoring ${removed.length} remote ${colName} deletions (exceeds guard ${maxDrop})`);
        return false;
      }
      const filtered = arr.filter(r => !(r && r.id && delSet.has(r.id)));
      if (delByName && this._deletionsSeeded && typeof this._isFreshRemoteChange === 'function' &&
          this._isFreshRemoteChange(serverTs, this._listenersAttachedAt, 'edit')) {
        removed.slice(0, 3).forEach(r => this._activityToast({
          typeKey: colName, action: 'del', name: this._recordName(colName, r), byName: delByName,
        }));
      }
      this._lsWrite(lsKey, filtered);
      if (typeof DB !== 'undefined') DB.invalidate(lsKey);
      if (this._lastSyncedRecs && this._lastSyncedRecs[colName]) {
        removed.forEach(r => this._lastSyncedRecs[colName].delete(r.id));
      }
      if (this._serverIds && this._serverIds[colName]) {
        removed.forEach(r => this._serverIds[colName].delete(r.id));
        if (typeof this._saveServerIds === 'function') this._saveServerIds(colName);
      }
      return true;
    } catch { return false; }
  },

  // Fetch the Firestore deletions doc → merge into local store. Called early in
  // _pullAll so the document filters drop deleted records on every device.
  async _pullDeletions() {
    if (!this._db) return new Set();
    try {
      const doc = await this._fsDeletionsRef().get();
      if (doc.exists && doc.data() && doc.data().d) {
        return this._mergeDeletionsLocal(doc.data().d);
      }
    } catch (e) { console.warn('[Sync] pull deletions:', e.message); }
    return new Set();
  },

  // Push all local tombstones up to Firestore — covers deletions made while
  // offline or before sync was ready (e.g. tombstones written by DB._set).
  _flushTombstonesToFs() {
    if (!this._db) return;
    try {
      const all = JSON.parse(localStorage.getItem(this._tombstoneKey) || '{}');
      for (const [name, ids] of Object.entries(all)) {
        const idList = Object.keys(ids || {});
        if (idList.length) this._fsPushDeletions(name, idList);
      }
    } catch {}
  },

  // Filter a Firestore snap array through active tombstones for that collection
  _applyTombstones(colName, snapDocs) {
    const stones = this._getTombstones(colName);
    if (!Object.keys(stones).length) return snapDocs;
    const now  = Date.now();
    const keep = [], drop = [];
    for (const d of snapDocs) {
      const t = stones[d.id];
      if (!t) { keep.push(d); continue; }
      if (now - t > this._tombstoneTTL) { this._clearTombstones(colName, [d.id]); keep.push(d); continue; }
      drop.push(d);
    }
    // Poison guard (mirrors _filterArrayTombstones): never let tombstones remove
    // a bulk number of records from a server pull — that's leftover poison, not a
    // real delete. Keep everything and purge the poison.
    if (drop.length > this._MAX_AUTO_TOMBSTONE) {
      console.warn(`[Sync] Ignoring ${drop.length} ${colName} collection tombstones (bulk = poison)`);
      try { this._clearTombstones(colName, drop.map(d => d.id)); } catch {}
      return snapDocs;
    }
    return keep;
  },

  // Called synchronously by DB._set() BEFORE the cache is overwritten, with the
  // previous and next values for a key. For array DOCUMENTS it diffs the IDs and
  // tombstones any that were removed — and clears tombstones for re-added IDs.
  // Runs regardless of Sync.ready/_online, so a delete made offline or before
  // sync init still suppresses the record on the next pull/listener delivery.
  // Max records a single _set may tombstone. A genuine user deletion removes one
  // or a few records; a large drop (e.g. 8→1, 101→0) is virtually always a sync
  // artifact / divergent-device write, NOT 100 individual deletes. Auto-
  // tombstoning those poisoned the shared _deletions doc and wiped real data on
  // healthy devices (observed clobber war). Cap it so only small, plausibly-real
  // deletions propagate; bulk reductions are left to the safe UNION merge.
  _MAX_AUTO_TOMBSTONE: 3,

  _recordDocDeletions(key, prevVal, nextVal) {
    // Early-save guard for COLLECTIONS (invoices/payments): if a user saves before
    // _pullAll() finishes seeding _lastSyncedRecs, seed from the pre-mutation prevVal
    // here so _writeKey() diffs ONLY the modified record instead of re-writing all
    // ~2,000+ records (observed burning 15,000+ Firestore writes/day).
    const colName = this.COLLECTIONS && this.COLLECTIONS[key];
    if (colName && Array.isArray(prevVal) && prevVal.length > 0 &&
        (!this._lastSyncedRecs || !this._lastSyncedRecs[colName] || this._lastSyncedRecs[colName].size === 0)) {
      if (typeof this._seedRecFingerprints === 'function') {
        this._seedRecFingerprints(colName, prevVal, key);
      }
    }
    const docName = this.DOCUMENTS[key];
    if (!docName) return;                 // not a synced DOCUMENT
    if (this.NO_SYNC.has(key)) return;    // local-only (logs, errors)
    if (!Array.isArray(prevVal) || !Array.isArray(nextVal)) return;
    const nextIds = new Set(nextVal.filter(r => r && r.id).map(r => r.id));
    const deleted = prevVal.filter(r => r && r.id && !nextIds.has(r.id)).map(r => r.id);

    // A re-added ID (same id appears again) must clear its tombstone first.
    const stones  = this._getTombstones(docName);
    const readded = [...nextIds].filter(id => stones[id]);
    if (readded.length > 0) this._clearTombstones(docName, readded);
    this._lastDocIds[docName] = nextIds;

    if (deleted.length === 0) return;
    // GUARD: never auto-tombstone a bulk reduction — it's almost always a sync
    // artifact and propagating it deletes real data on other devices.
    if (deleted.length > this._MAX_AUTO_TOMBSTONE) {
      console.warn(`[Sync] Skipping bulk tombstone (${deleted.length} ${docName} removed in one save) — treating as divergence, not deletion. Union merge will preserve data.`);
      return;
    }
    this._addTombstones(docName, deleted);
    console.log(`[Sync] Tombstoned ${deleted.length} deleted ${docName} record(s)`);
  },

  // Filter a plain array of records (DOCUMENT arrays: customers, products, …)
  // through active tombstones keyed under `name`.  Used so a deleted record can
  // never be restored by a Firestore pull/listener that hasn't yet seen the
  // delete (the "deleted customer comes back on refresh" bug for DOCUMENTS).
  _filterArrayTombstones(name, arr) {
    if (!Array.isArray(arr)) return arr;
    const stones = this._getTombstones(name);
    if (!Object.keys(stones).length) return arr;
    const now = Date.now();
    const keep = [], drop = [];
    for (const r of arr) {
      if (!r || !r.id) { keep.push(r); continue; }
      const t = stones[r.id];
      if (!t) { keep.push(r); continue; }
      if (now - t > this._tombstoneTTL) { this._clearTombstones(name, [r.id]); keep.push(r); continue; }
      drop.push(r);
    }
    // POISON GUARD: a real delete removes one/a few records. If tombstones would
    // drop more than the cap, they are poison (e.g. an old delete-all that
    // tombstoned the whole list) — IGNORE them and keep the data, so the server's
    // records can never be wiped from a device on load (fixes "local=0 but
    // server=101 / customers missing in invoice page"). Self-heals every device.
    if (drop.length > this._MAX_AUTO_TOMBSTONE) {
      console.warn(`[Sync] Ignoring ${drop.length} ${name} tombstones (bulk = poison) — keeping all records`);
      // Also purge these poison tombstones so they stop interfering.
      try { this._clearTombstones(name, drop.map(r => r.id)); } catch {}
      return arr;
    }
    return keep;
  },

  // ── Server-confirmed IDs per array DOCUMENT ────────────────────────────────
  // Persisted in sessionStorage so they survive page navigation. A local record
  // that is MISSING from an incoming server snapshot is a DELETION if its id was
  // previously confirmed on the server (in this set) — vs a genuinely NEW local
  // record (created offline, never synced) if it was not. This is what lets a
  // delete on device A propagate to device B without B re-uploading the records.
  _knownDocIdsKey: 'wt_sync_known_doc_ids',
  _knownDocIds(name) {
    try {
      const all = JSON.parse(sessionStorage.getItem(this._knownDocIdsKey) || '{}');
      return new Set(all[name] || []);
    } catch { return new Set(); }
  },
  _setKnownDocIds(name, set) {
    try {
      const all = JSON.parse(sessionStorage.getItem(this._knownDocIdsKey) || '{}');
      all[name] = [...set];
      sessionStorage.setItem(this._knownDocIdsKey, JSON.stringify(all));
    } catch {}
  },
  _hasKnownDocIds(name) {
    try {
      const all = JSON.parse(sessionStorage.getItem(this._knownDocIdsKey) || '{}');
      return Array.isArray(all[name]);
    } catch { return false; }
  },

  // Apply a server array (from _pullAll or the listener) to local storage using
  // UNION + EXPLICIT-TOMBSTONE deletion. This is the only safe rule for a whole-
  // document array shared by multiple devices:
  //
  //   • A record present locally but MISSING from the incoming snapshot is KEPT
  //     (union) UNLESS it is explicitly tombstoned in the _deletions doc.
  //   • A record present in the snapshot is added.
  //   • Tombstoned records are dropped from the result.
  //
  // Why union (not "missing = deleted"): a device with stale/empty data pushes
  // its whole array too; if "missing = deleted" we would wipe the other device's
  // real records on receipt of that smaller array (observed: an empty device
  // pushing n=0 made the full device drop everything → clobber war + data loss).
  // Real deletions are carried explicitly by the _deletions doc, so union loses
  // nothing while still honouring deletes.
  _applyArrayDoc(lsKey, docName, fsVal) {
    if (!Array.isArray(fsVal)) fsVal = [];
    const fsIds = new Set(fsVal.filter(r => r && r.id).map(r => r.id));
    let localArr = [];
    try { localArr = JSON.parse(this._localRead(lsKey) || '[]'); } catch {}
    if (!Array.isArray(localArr)) localArr = [];

    // Union: server records + local records the server snapshot doesn't have.
    const localOnly = localArr.filter(r => r && r.id && !fsIds.has(r.id));
    let result = localOnly.length > 0 ? [...fsVal, ...localOnly] : fsVal;

    // Apply explicit deletions (the ONLY way a record is removed).
    result = this._filterArrayTombstones(docName, result);

    this._lsWrite(lsKey, result);
    if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
    const resultIds = new Set(result.filter(r => r && r.id).map(r => r.id));
    this._setKnownDocIds(docName, resultIds);
    this._lastDocIds[docName] = resultIds;
    this._lastDocJson[lsKey] = JSON.stringify(result);

    // Re-upload only when our union actually added something the server lacked,
    // OR when tombstones trimmed records still present in the snapshot — so all
    // devices converge. When result equals fsVal we DON'T re-push (prevents the
    // ping-pong write loop between devices).
    const changedVsServer = result.length !== fsVal.length ||
      result.some(r => r && r.id && !fsIds.has(r.id));
    if (changedVsServer) {
      this._writeKey(lsKey, result).catch(e =>
        console.warn('[Sync] array-doc reupload failed:', docName, e.message));
    }
    return result;
  },

  // ── Persisted server IDs — survive page reloads for archive tombstone correctness ──
  // _pullAll() only fetches the last ARCHIVE_MONTHS of invoices. Without persistence,
  // _serverIds[invoices] would only contain the recent window, so _writeKey() couldn't
  // detect deletions of older archived invoices and they'd silently linger in Firestore.
  // By persisting the full known-server-ID set to localStorage, every page load starts
  // with the complete picture regardless of how far back the archive window extends.
  _saveServerIds(colName) {
    try {
      const all = JSON.parse(localStorage.getItem(this._persistedSidsKey) || '{}');
      all[colName] = [...(this._serverIds[colName] || new Set())];
      localStorage.setItem(this._persistedSidsKey, JSON.stringify(all));
    } catch {}
  },

  _loadSavedServerIds(colName) {
    try {
      const all = JSON.parse(localStorage.getItem(this._persistedSidsKey) || '{}');
      return new Set(all[colName] || []);
    } catch { return new Set(); }
  },

  // ── Persisted pull IDs — session-scoped, survive page navigation ─────────────
  // _pullIds must reflect exactly "IDs confirmed in Firestore at the start of this
  // session" (from the real _pullAll() Firestore query).  When _seedStateFromLocalStorage()
  // re-seeds _pullIds on each page navigation it must NOT include local-only records
  // (created after _pullAll(), not yet pushed) — those would be treated as
  // "deleted on another device" when the listener fires without them.
  // Solution: save the authoritative _pullIds to sessionStorage after every real
  // Firestore pull, and restore from sessionStorage on subsequent page loads.
  _savePullIds(colName) {
    try {
      const all = JSON.parse(sessionStorage.getItem('wt_sync_pull_ids') || '{}');
      all[colName] = [...(this._pullIds[colName] || new Set())];
      sessionStorage.setItem('wt_sync_pull_ids', JSON.stringify(all));
    } catch {}
  },

  _loadSavedPullIds(colName) {
    try {
      const all = JSON.parse(sessionStorage.getItem('wt_sync_pull_ids') || '{}');
      return new Set(all[colName] || []);
    } catch { return new Set(); }
  },

  // ── Delta-pull cursor (persists across logins/restart) ──────────────────────
  // Per COLLECTION: { full: <ts of last FULL pull>, cursor: <ts of last pull> }.
  // Stored in localStorage (kept across the Tauri wipe via db.js keep-list). Lets
  // a subsequent login fetch only records whose _ts is newer than `cursor` instead
  // of re-reading the whole collection — a few reads instead of ~1,000.
  _DELTA_KEY: 'wt_sync_delta_ts',
  _loadDeltaState() {
    try { return JSON.parse(localStorage.getItem(this._DELTA_KEY) || '{}'); } catch { return {}; }
  },
  _saveDeltaState(colName, val) {
    try {
      const s = this._loadDeltaState();
      s[colName] = val;
      localStorage.setItem(this._DELTA_KEY, JSON.stringify(s));
    } catch {}
  },

  // ── Emit Firestore connection state (fromCache) for the connection banner ──
  // Called by every onSnapshot callback with the snapshot's metadata.fromCache value.
  // Deduplicates: only dispatches when the state actually changes so the banner
  // doesn't flicker on every snapshot delivery.
  _emitConnectionState(fromCache) {
    if (fromCache === this._lastFromCache) return;
    this._lastFromCache = fromCache;
    window.dispatchEvent(new CustomEvent('sync:connectionstate', { detail: { fromCache } }));
  },

  // ── Show badge helper (always makes badge item visible) ───────────────────
  _showBadge(status, msg) {
    // Ensure badge item is visible
    const bi = document.getElementById('syncBadgeItem');
    if (bi) bi.style.display = '';
    this._badge(status);
    if (msg) console.log('[Sync]', msg);
  },

  // ── Load / generate device ID from IndexedDB ──────────────────────────────
  // IndexedDB is used instead of localStorage so the ID survives
  // Settings → Clear Data (which wipes localStorage).  A stable ID means
  // echo detection keeps working even after the user clears local data.
  //
  // Migration path: on first run after this upgrade the old ID is read from
  // localStorage and promoted to IndexedDB — no echo-suppression gap.
  async _initDeviceId() {
    const IDB_KEY = 'sync_device_id';
    const LS_KEY  = 'wt_sync_device_id';

    // ── Tauri: persist the device ID on the HDD-backed DB store ──────────────
    // localStorage is wiped on every Tauri launch, and IndexedDB has proven
    // unreliable in the WebView — so the old code regenerated a NEW id almost
    // every launch. An unstable deviceId breaks echo-suppression: a device no
    // longer recognises its OWN past writes, re-applies them as "remote", and
    // re-pushes — producing a clobber war between devices where a stale full
    // array overwrites a fresh one (changes don't stick across devices).
    // DB._get/_set is HDD-backed in Tauri (survives the wipe) and 'wt_device_id'
    // is NOT in DOCUMENTS/COLLECTIONS so it never syncs to Firestore.
    if (window.IS_TAURI && (typeof DB !== 'undefined')) {
      try {
        let id = DB._getObj('wt_device_id', null);
        if (!id || typeof id !== 'string') {
          id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
          DB._set('wt_device_id', id);
        }
        this._deviceId = id;
        console.log('[Sync] Device ID ready (HDD, stable):', id);
        return;
      } catch (e) {
        console.warn('[Sync] HDD device-id failed, falling back:', e.message);
      }
    }

    try {
      if (typeof IDB === 'undefined') throw new Error('IDB not loaded');
      // 1. Primary source: IndexedDB (durable across localStorage.clear())
      let id = await IDB.get(IDB_KEY);
      if (!id) {
        // 2. Migrate from localStorage if this device already has one
        id = localStorage.getItem(LS_KEY) || null;
      }
      if (!id) {
        // 3. Generate a brand-new ID
        id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      }
      // Always write to IDB so the ID is safe from future localStorage clears
      await IDB.set(IDB_KEY, id);
      // Keep a best-effort copy in localStorage as a fast read cache
      try { localStorage.setItem(LS_KEY, id); } catch {}
      this._deviceId = id;
      console.log('[Sync] Device ID ready (IDB):', id);
    } catch (e) {
      // IDB unavailable (private browsing with strict settings, or idb.js not yet loaded)
      if (e.message !== 'IDB not loaded') {
        console.warn('[Sync] IDB unavailable for device ID, using localStorage fallback:', e.message);
      }
      let id = localStorage.getItem(LS_KEY);
      if (!id) {
        id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
        try { localStorage.setItem(LS_KEY, id); } catch {}
      }
      this._deviceId = id;
    }
  },

  // ── Initialize ─────────────────────────────────────────────────────────────
  async init() {
    // Wait for DB.preloadFromIDB() to complete before any Firestore work.
    // In Tauri this sets DB._tauri.dataDir — without this wait, _lsWrite()
    // skips HDD writes (dataDir is null) and pulled data is lost on restart.
    // On the web it ensures IDB-overflow keys are loaded before _pullAll() reads.
    if ((typeof DB !== 'undefined') && DB.ready) await DB.ready;

    // Load (or generate) device ID from IndexedDB first — must be ready before
    // any _writeKey() or listener echo-detection call.
    await this._initDeviceId();

    if (typeof FIREBASE_CONFIG === 'undefined' || !FIREBASE_CONFIG.apiKey ||
        FIREBASE_CONFIG.apiKey.startsWith('AIzaSy...')) {
      console.log('[Sync] No valid Firebase config — local-only mode');
      window.dispatchEvent(new Event('sync:ready'));
      return;
    }

    // Show badge immediately so user knows sync is starting
    this._showBadge('pending', 'Connecting to Firestore...');

    try {
      console.log('[Sync] Step 1: initializeApp');
      if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      console.log('[Sync] Step 2: firestore()');
      this._db    = firebase.firestore();
      // ignoreUndefinedProperties: a record with ANY undefined field makes
      // batch.set()/set() THROW ("Unsupported field value: undefined"), which
      // silently aborted the whole collection bootstrap — so customers_v2 stayed
      // EMPTY (0 docs) and deletes had nothing to act on / data "came back".
      // Messy migrated records often carry undefined fields; tell Firestore to
      // skip them instead of throwing. Must be set before any other Firestore use.
      try { this._db.settings({ ignoreUndefinedProperties: true }); }
      catch (e) { console.warn('[Sync] settings(ignoreUndefinedProperties) failed:', e.message); }
      this._orgId = FIREBASE_CONFIG.orgId || 'main';

      // ── Enable IndexedDB offline persistence ─────────────────────────────
      // synchronizeTabs:false avoids the multi-tab primary-lock that blocked a
      // second device from connecting (both devices share the same Firebase team
      // account and both tried to claim the single-primary-tab IndexedDB lock).
      // With synchronizeTabs:false each tab/device keeps its own independent cache.
      // This makes onSnapshot() serve its initial snapshot from IndexedDB (free,
      // fromCache:true) instead of always fetching from the server.
      //
      // enableIndexedDbPersistence exists in Firebase v8 and v9-compat.
      // Firebase v10 removed it (persistence is on by default there).
      // Guard with typeof so the app runs cleanly on any SDK version.
      if (typeof this._db.enableIndexedDbPersistence === 'function') {
        try {
          await this._db.enableIndexedDbPersistence({ synchronizeTabs: false });
          this._persistenceState = 'ok';
          console.log('[Sync] IndexedDB persistence enabled');
        } catch (e) {
          // failed-precondition = another tab owns the lock (harmless with synchronizeTabs:false)
          // unimplemented       = browser doesn't support IndexedDB (Safari private mode, etc.)
          const known = ['failed-precondition', 'unimplemented'];
          this._persistenceState = e.code || 'error';
          if (known.includes(e.code)) {
            console.log('[Sync] Persistence:', e.code === 'unimplemented'
              ? 'not supported by this browser — running without cache'
              : 'lock conflict (another tab) — running without cache');
          } else {
            console.warn('[Sync] Persistence error:', e.code, e.message);
          }
        }
      } else {
        // Firebase v10+: IndexedDB persistence is built-in, no explicit call needed.
        this._persistenceState = 'sdk-managed';
        console.log('[Sync] IndexedDB persistence: SDK manages cache automatically');
      }

      // ── Listen for Background Sync wake-up from the Service Worker ───────
      // When a write was queued (offline) and the SW fires 'sync-pending-writes',
      // the SW posts FLUSH_PENDING_WRITES to all clients so they flush the queue.
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
          if (event.data?.type === 'FLUSH_PENDING_WRITES') {
            console.log('[Sync] Background Sync wake-up — flushing queue');
            this._flushQueue();
          }
        });
      }

      // ── Firebase Auth ─────────────────────────────────────────────────────────
      // Each app user gets their own Firebase Auth account provisioned by users.html.
      // sync.js reads the app session (sessionStorage) → user record → firebaseEmail /
      // firebasePassword.  Users not yet provisioned fall back to the shared teamEmail.
      // On the login page itself Auth.session() returns null → teamEmail is used.
      // bare Auth — auth.js declares `const Auth`, not a window property (same
      // gotcha as bare DB/IDB). window.Auth is always undefined, so this used to
      // always fall through to the shared teamEmail even for provisioned users.
      const _appSession = (typeof Auth !== 'undefined' && Auth.session) ? Auth.session() : null;
      const _appUser    = (_appSession && (typeof DB !== 'undefined')) ? DB.getUserById(_appSession.userId) : null;
      const _ownFailKey = _appSession ? 'wt_fb_own_failed:' + _appSession.username : '';
      let   _ownFailed  = false;
      try { _ownFailed = !!_ownFailKey && sessionStorage.getItem(_ownFailKey) === '1'; } catch {}
      const _creds      = this._pickFirebaseCreds(_appUser, FIREBASE_CONFIG, _ownFailed);
      const _fbEmail    = _creds.email;
      const _fbPass     = _creds.pass;

      // One sign-in routine for all three paths (browser fresh, browser account switch,
      // Tauri). Self-repair: if the user's OWN account is rejected as bad credentials,
      // fall back to the team account so sync still starts; remember that for the rest of
      // the session (no doomed retry on every page load); and log it to Troubleshoot —
      // DB.logError stamps the username — so an admin can see who needs repair. The
      // password is never logged. See _shouldFallbackToTeam for what does NOT fall back.
      const _signIn = async () => {
        if (!(_fbEmail && _fbPass)) return firebase.auth().signInAnonymously();
        try {
          return await firebase.auth().signInWithEmailAndPassword(_fbEmail, _fbPass);
        } catch (e) {
          if (!this._shouldFallbackToTeam(e, _creds, FIREBASE_CONFIG)) throw e;
          try { if (_ownFailKey) sessionStorage.setItem(_ownFailKey, '1'); } catch {}
          console.warn('[Sync] own Firebase account rejected (' + (e.code || e.message) + ') — using team account');
          try {
            if (typeof DB !== 'undefined' && DB.logError) {
              DB.logError('SYNC-AUTH-FALLBACK',
                `บัญชี Firebase ของ ${(_appSession && _appSession.username) || '?'} ใช้ไม่ได้ (${e.code || e.message}) — ใช้บัญชีทีมแทน`,
                { firebaseEmail: _fbEmail, code: e.code || '' });
            }
          } catch {}
          return firebase.auth().signInWithEmailAndPassword(FIREBASE_CONFIG.teamEmail, FIREBASE_CONFIG.teamPassword);
        }
      };

      if (!window.IS_TAURI) {
        // ── Browser: full Auth with IndexedDB session persistence ──────────────
        // Sign in so Firestore WebChannel has a valid ID token.
        // Firebase Auth persists credentials in IndexedDB across page loads.
        // We wait for the cached state to restore first — if already signed in,
        // no network request is needed, avoiding auth/network-request-failed errors
        // on flaky connections.
        console.log('[Sync] Step 3: restoreAuthState');
        // Race against a 3-second timeout so a slow/broken IndexedDB auth cache
        // doesn't hang the entire init (and leave the login button disabled forever).
        const restoredUser = await Promise.race([
          new Promise(resolve => {
            const unsub = firebase.auth().onAuthStateChanged(u => { unsub(); resolve(u); });
          }),
          new Promise(resolve => setTimeout(() => resolve(null), 3000)),
        ]);
        console.log('[Sync] Step 4: auth state =', restoredUser ? restoredUser.email || 'anon' : 'none (timed out or fresh)');

        if (!restoredUser) {
          // No cached session — need a real network sign-in
          console.log('[Sync] Step 4b: signIn (network) →', _fbEmail || 'anonymous');
          await _signIn();
        } else if (_fbEmail && restoredUser.email !== _fbEmail) {
          // Cached session belongs to a different Firebase account — this happens
          // when a different app user logs in, or when a user's account was just
          // provisioned after they were already signed in via teamEmail.
          // Sign out of the stale session and authenticate with the correct account.
          console.log('[Sync] Step 4c: auth switch', restoredUser.email, '→', _fbEmail);
          await firebase.auth().signOut();
          await _signIn();
        }
        this._uid = firebase.auth().currentUser?.uid || 'anon';
        console.log('[Sync] Step 5a: signIn OK, uid=', this._uid);

      } else {
        // ── Tauri: Auth WITHOUT persistence ─────────────────────────────────────
        // firebase-auth-compat.js IS loaded but we skip IndexedDB persistence.
        // With NONE persistence, the SDK does NOT create the hidden
        // [project].firebaseapp.com/__/auth/iframe used for session management —
        // which is the iframe Google rejects for tauri:// origins.
        // Sign in fresh each session (REST call, no Google OAuth involved).
        console.log('[Sync] Tauri: signing in without persistence');
        try {
          await firebase.auth().setPersistence(firebase.auth.Auth.Persistence.NONE);
        } catch (e) {
          console.warn('[Sync] Tauri setPersistence failed (non-fatal):', e.message);
        }
        await _signIn();
        this._uid = firebase.auth().currentUser?.uid || 'anon-tauri';
        console.log('[Sync] Tauri auth OK, uid=', this._uid);
      }

      // Flush pending queue BEFORE pulling from Firestore so that any records
      // saved on the previous page (and enqueued via beforeunload) are already
      // in Firestore when _pullAll() reads it — preventing them being treated
      // as "missing" and then overwritten.
      console.log('[Sync] Step 6: pre-flush queue');
      await this._flushQueueNow();   // does NOT require this.ready = true
      console.log('[Sync] Step 7: pre-flush done');

      // Pull latest from Firestore → localStorage
      console.log('[Sync] Step 8: pullAll');
      await this._pullAll();
      console.log('[Sync] Step 9: pullAll done');

      // Real-time listeners
      console.log('[Sync] Step 10: setupListeners');
      this._setupListeners();
      console.log('[Sync] Step 11: listeners ready');

      // Mark ready BEFORE flushing queue — so _flushQueue() can proceed
      this.ready = true;
      this._showBadge('online', `✓ Ready (org: ${this._orgId}, uid: ${this._uid})`);
      window.dispatchEvent(new Event('sync:ready'));

      // Flush any remaining queued writes (belt + suspenders)
      await this._flushQueue();

      // Re-issue the delete for any pre-edit page left behind by a failed cleanup.
      // Once per session, after the listeners are up so the local array is complete.
      // Never allowed to break init — a sweep failure is logged, not thrown.
      this.sweepSupersededPages().catch(() => {});

    } catch (e) {
      const msg  = e.message || String(e);
      const code = e.code    || '';
      // Network errors (offline / Firebase unreachable) are not bugs — degrade silently.
      const isNetwork = code === 'auth/network-request-failed' ||
                        code === 'auth/timeout'                ||
                        msg.toLowerCase().includes('network')  ||
                        msg.toLowerCase().includes('timeout')  ||
                        msg.toLowerCase().includes('unreachable');
      if (isNetwork) {
        console.warn('[Sync] Network unavailable — local-only mode:', msg);
        // Clear any stale error stored from a previous failed attempt — network
        // issues are not bugs so we don't want the settings page to show failure.
        try { localStorage.removeItem('wt_sync_last_error'); } catch {}
        this._showBadge('offline');
      } else {
        console.error('[Sync] Init failed:', msg);
        this._showBadge('error');
        const badge = document.getElementById('syncStatusBadge');
        if (badge) badge.title = 'Sync error: ' + msg + '\n(คลิกเพื่อลองใหม่)';
        try { localStorage.setItem('wt_sync_last_error', JSON.stringify({ msg, ts: new Date().toISOString() })); } catch {}
        window.dispatchEvent(new CustomEvent('sync:error', { detail: msg }));
      }
      window.dispatchEvent(new Event('sync:ready')); // Unblock login page even on error
    }

    // Online / offline
    window.addEventListener('online', async () => {
      this._online = true;
      if (this.ready) this._showBadge('online');
      await this._flushQueue();
    });
    window.addEventListener('offline', () => {
      this._online = false;
      this._showBadge('offline');
    });

    // Save any pending debounced writes to the queue before page unloads.
    // Without this, navigating away within 600 ms of addInvoice() cancels the
    // debounce timeout and the record never reaches Firestore.  The queue is
    // flushed by _flushQueueNow() on the NEXT page before _pullAll() runs.
    window.addEventListener('beforeunload', () => {
      // Flush pending COLLECTIONS debounce timers
      for (const [key, timerId] of Object.entries(this._pushDebounce)) {
        if (timerId != null) {
          clearTimeout(timerId);
          delete this._pushDebounce[key];
          const val = ((typeof DB !== 'undefined') && DB._cache[key] !== undefined) ? DB._cache[key] : null;
          if (val !== null && val !== undefined) {
            this._enqueue(key, val, { kind: 'unload' });
          }
        }
      }
      // Flush pending DOCUMENTS debounce timers (opt ①)
      for (const [key, timerId] of Object.entries(this._docDebounce)) {
        if (timerId != null) {
          clearTimeout(timerId);
          delete this._docDebounce[key];
          const val = ((typeof DB !== 'undefined') && DB._cache[key] !== undefined) ? DB._cache[key] : null;
          if (val !== null && val !== undefined) {
            this._enqueue(key, val, { kind: 'unload' });
          }
        }
      }
      if (typeof this._flushWstatsNow === 'function') this._flushWstatsNow();
      if (typeof this._flushRstatsNow === 'function') this._flushRstatsNow();
    });
    window.addEventListener('pagehide', () => {
      if (typeof this._flushWstatsNow === 'function') this._flushWstatsNow();
      if (typeof this._flushRstatsNow === 'function') this._flushRstatsNow();
    });

    // Warn before refresh/close while an upload is still in flight — the
    // same-device "payment reverts after refresh" guard. Also paints the bar.
    window.addEventListener('beforeunload', (e) => {
      // Only warn when writes are genuinely in flight, online, AND not stuck. Queued
      // or stuck writes (quota out / no ack after 12s) persist to disk and flush on
      // the next launch — closing loses nothing, so don't trap the user.
      const stuck = this._activeSince && (Date.now() - this._activeSince > 12000);
      if (this._online && this._uploadActiveCount() > 0 && !stuck) { e.preventDefault(); e.returnValue = ''; return ''; }
    });
    this._initUploadBar();
  },

  // ── Upload progress / busy state ────────────────────────────────────────────
  // "Busy" = any debounced collection/doc write pending, any in-flight commit,
  // or any queued (offline) write. Used by the upload bar + beforeunload guard.
  _uploadBusyCount() {
    let n = 0;
    for (const k in this._pendingWrite) if (this._pendingWrite[k]) n++;
    for (const k in this._pushDebounce)  if (this._pushDebounce[k] != null) n++;
    for (const k in this._docDebounce)   if (this._docDebounce[k] != null) n++;
    try { n += this._getQueue().length; } catch {}
    n += this._extraPending().length;
    return n;
  },
  isUploading() { return this._uploadBusyCount() > 0; },
  // "Active" = writes genuinely in flight or about to fire (debounced) — these can
  // still land and are worth waiting for. EXCLUDES the offline queue, which only
  // holds writes that already FAILED (quota/offline) and will retry later: those
  // must not show an alarming "don't close" bar or block page close, since waiting
  // can't help and the queue persists to disk + flushes on the next launch.
  _uploadActiveCount() {
    let n = 0;
    for (const k in this._pendingWrite) if (this._pendingWrite[k]) n++;
    for (const k in this._pushDebounce)  if (this._pushDebounce[k] != null) n++;
    for (const k in this._docDebounce)   if (this._docDebounce[k] != null) n++;
    if (window.PricingSync && PricingSync._flushing) n++;   // price changes being sent right now
    if (this._flushingDeletes) n++;                         // explicit doc deletes being sent right now
    return n;
  },
  // Pending uploads kept OUTSIDE wt_sync_pending — price changes queue in their own store
  // (pricing-grouped-sync.js, v1.0.234) and explicit Firestore doc deletes queue in
  // wt_sync_pending_deletes. Shaped like queue entries so the bar can count, list,
  // explain and retry them alongside everything else.
  _extraPending() {
    const out = [];
    try {
      const s = window.PricingSync && typeof PricingSync.pendingSummary === 'function' && PricingSync.pendingSummary();
      if (s) out.push(s);
    } catch {}
    try {
      const ph = window.PriceHistorySync && typeof PriceHistorySync.pendingSummary === 'function' && PriceHistorySync.pendingSummary();
      if (ph) out.push(ph);
    } catch {}
    try {
      if (typeof this._getPendingDeletes === 'function') {
        const pd = this._getPendingDeletes();
        if (pd.length) {
          let oldest = Infinity, newest = 0, reason = null;
          for (const item of pd) {
            if (!item) continue;
            const s = item.since || item.ts || 0;
            if (s && s < oldest) oldest = s;
            if ((item.ts || 0) > newest) newest = item.ts || 0;
            if (item.reason && (!reason || (item.reason.kind === 'error' && reason.kind !== 'error'))) {
              reason = item.reason;
            }
          }
          out.push({
            key: 'wt_pending_deletes',
            count: pd.length,
            since: oldest < Infinity ? oldest : newest,
            ts: newest,
            reason,
            flushing: !!this._flushingDeletes,
          });
        }
      }
    } catch {}
    return out;
  },
  _queuedCount() {
    let n = 0;
    try { n = this._getQueue().length; } catch {}
    // while being sent it counts as uploading (_uploadActiveCount), not as waiting
    return n + this._extraPending().filter(e => !e.flushing).length;
  },
  _emitUploadState() {
    try {
      window.dispatchEvent(new CustomEvent('sync:uploadstate',
        { detail: { busy: this.isUploading(), count: this._uploadBusyCount() } }));
    } catch {}
  },
  _initUploadBar() {
    if (this._uploadBarInit) return; this._uploadBarInit = true;
    if (!document.getElementById('wtUploadBarCss')) {
      const st = document.createElement('style'); st.id = 'wtUploadBarCss';
      st.textContent = '@keyframes wtspin{to{transform:rotate(360deg)}}';
      (document.head || document.documentElement).appendChild(st);
    }
    let hideTimer = null;
    const onState = (e) => {
      let bar = document.getElementById('wtUploadBar');
      if (!bar) {
        if (!document.body) return;
        bar = document.createElement('div');
        bar.id = 'wtUploadBar';
        bar.style.cssText = 'position:fixed;left:0;right:0;z-index:999;display:none;' +
          'align-items:center;gap:10px;padding:8px 16px;font-size:14px;' +
          'box-shadow:0 2px 6px rgba(0,0,0,.12);font-family:Sarabun,sans-serif';
        document.body.appendChild(bar);
      }
      const nav = document.querySelector('.navbar');
      bar.style.top = ((nav ? nav.offsetHeight : 52)) + 'px';
      const activeN = this._uploadActiveCount();
      const queuedN = this._queuedCount();
      // A genuine upload completes in a few seconds. If writes stay "in flight" longer
      // than this, the server isn't acking (write quota exhausted, or no offline
      // persistence so commit() waits forever) — treat it as deferred so the amber
      // "do not close" bar and the close-block can never hang the user indefinitely.
      const STUCK_MS = 12000;
      if (activeN > 0 && this._online) {
        if (!this._activeSince) this._activeSince = Date.now();
        // Re-check after the stuck window even if no further uploadstate event fires.
        if (!this._stuckTimer) this._stuckTimer = setTimeout(() => { this._stuckTimer = null; this._emitUploadState(); }, STUCK_MS + 200);
      } else {
        this._activeSince = 0;
        if (this._stuckTimer) { clearTimeout(this._stuckTimer); this._stuckTimer = null; }
      }
      const stuck = this._activeSince && (Date.now() - this._activeSince > STUCK_MS);
      if (activeN > 0 && this._online && !stuck) {
        // Genuinely uploading right now — keep the "please wait" amber bar.
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
        bar.style.display = 'flex';
        bar.style.background = '#fff3cd'; bar.style.color = '#664d03';
        bar.style.borderBottom = '1px solid #ffe69c';
        bar.innerHTML =
          '<span style="width:16px;height:16px;border:2px solid #664d03;border-right-color:transparent;border-radius:50%;display:inline-block;animation:wtspin .7s linear infinite"></span>' +
          '<span><strong>กำลังอัปโหลดข้อมูล…</strong> อย่าเพิ่งปิดหรือรีเฟรชหน้านี้' +
          (activeN > 1 ? ' <span style="opacity:.7">(เหลือ ' + activeN + ' รายการ)</span>' : '') + '</span>';
        this._renderUploadInfo(false);   // details panel only belongs to the waiting (blue) state
      } else if (queuedN > 0 || stuck || (!this._online && activeN > 0)) {
        // Writes are deferred (quota out / offline). They persist on disk and flush
        // on the next launch — calm blue bar, NOT alarming, safe to close.
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
        bar.style.display = 'flex';
        bar.style.background = '#cfe2ff'; bar.style.color = '#084298';
        bar.style.borderBottom = '1px solid #b6d4fe';
        const _defN = queuedN || activeN;
        // The bar's wording is unchanged. The รายละเอียด button (v1.0.231) opens the reason,
        // what is waiting, and a retry — see _renderUploadInfo / retryPendingUploads.
        bar.innerHTML =
          '<i class="bi bi-clock-history" style="font-size:16px"></i>' +
          '<span style="flex:1;min-width:0"><strong>ค้างอัปโหลด ' + _defN + ' รายการ</strong> — จะอัปโหลดเองเมื่อเน็ต/โควต้ากลับมา · ' +
          '<strong>ปิดได้</strong> ข้อมูลบันทึกในเครื่องแล้ว</span>' +
          '<button type="button" id="wtUploadInfoBtn" style="flex-shrink:0;font-size:13px;padding:3px 10px;border-radius:6px;' +
          'border:1px solid #084298;background:#fff;color:#084298;cursor:pointer;white-space:nowrap">รายละเอียด ' +
          '<i class="bi bi-chevron-' + (this._uploadInfoOpen ? 'up' : 'down') + '"></i></button>';
        const _infoBtn = bar.querySelector('#wtUploadInfoBtn');
        if (_infoBtn) _infoBtn.onclick = () => { this._uploadInfoOpen = !this._uploadInfoOpen; this._emitUploadState(); };
        this._renderUploadInfo(true, { activeN, queuedN, stuck });
      } else if (bar.style.display === 'flex') {
        // Flash "done" then auto-hide — only when the bar was actually showing.
        bar.style.background = '#d1e7dd'; bar.style.color = '#0f5132';
        bar.style.borderBottom = '1px solid #badbcc';
        bar.innerHTML = '<i class="bi bi-check-circle-fill me-1"></i><strong>อัปโหลดข้อมูลครบแล้ว</strong> — ทำงานต่อได้เลย';
        this._uploadInfoOpen = false; this._retryMsg = null;
        this._renderUploadInfo(false);
        if (hideTimer) clearTimeout(hideTimer);
        hideTimer = setTimeout(() => { bar.style.display = 'none'; }, 2500);
      }
    };
    window.addEventListener('sync:uploadstate', onState);
    this._emitUploadState();
  },

  // ── Called by db._set() ────────────────────────────────────────────────────
  // ── Firebase credential choice (used by init) ─────────────────────────────────
  // A user's OWN Firebase account is used only when BOTH halves are stored and it hasn't
  // already failed this session; otherwise the team account, BOTH halves. Choosing
  // email and password independently paired a user's own email with the TEAM password
  // whenever their record had firebaseEmail but no firebasePassword (users.html
  // _createFirebaseAccount, email-already-in-use branch) → Firebase "invalid login
  // credentials" → init failed → no sync for the whole session, red badge. Seen live on
  // two accounts. index.html's login-time switch applies the same rule.
  _pickFirebaseCreds(appUser, cfg, ownFailed) {
    const own = !!(appUser && appUser.firebaseEmail && appUser.firebasePassword) && !ownFailed;
    return own
      ? { email: appUser.firebaseEmail, pass: appUser.firebasePassword, own: true }
      : { email: cfg.teamEmail, pass: cfg.teamPassword, own: false };
  },

  // Rejections meaning "this user's own stored credentials don't work". auth/user-disabled
  // is deliberately ABSENT: disabling an account in Firebase Console is an intentional
  // block and must not be bypassed through the team account. Network errors are absent
  // too, so init's offline handling still applies to them.
  _AUTH_FALLBACK_CODES: ['auth/invalid-credential', 'auth/invalid-login-credentials',
                         'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email'],

  _shouldFallbackToTeam(err, creds, cfg) {
    if (!creds || !creds.own) return false;             // already the team account — nowhere to fall back to
    if (!(cfg && cfg.teamEmail && cfg.teamPassword)) return false;
    const code = (err && err.code) || '';
    return this._AUTH_FALLBACK_CODES.includes(code) ||
           /INVALID_LOGIN_CREDENTIALS/i.test((err && err.message) || '');
  },

  push(key, val) {
    if (!this.COLLECTIONS[key] && !this.DOCUMENTS[key]) return; // key not synced
    if (this.NO_SYNC.has(key)) return; // explicitly excluded from Firestore sync
    // Reset the ignore window for THIS key only so the listener won't echo our own write
    this._ignoreUntil[key] = Date.now() + this._skipInitialMs;
    if (!this.ready || !this._online) {
      this._enqueue(key, val, { kind: this._online ? 'not-ready' : 'offline' });
      return;
    }
    // ── Debounce collection writes (invoices, payments) ───────────────────────
    // Rapid imports (PDF/Excel) call addInvoice() many times in a loop.
    // Without debounce each call triggers _writeKey → the background purge of
    // push N can race against push N+1 and DELETE the just-added record.
    // Debouncing 600 ms means the full batch lands in ONE write after the loop.
    if (this.COLLECTIONS[key]) {
      clearTimeout(this._pushDebounce[key]);

      // ── Track deletions across push() calls ───────────────────────────────
      // Problem: when the user adds Y and then deletes Y within the 600 ms debounce
      // window, the ADD debounce timer is cancelled by the DELETE push().  The DELETE
      // debounce then fires _writeKey([]) but _serverIds does NOT include Y (the ADD
      // write never ran), so syncDeletedIds = [] and Y is never deleted from Firestore.
      // The listener eventually fires a snapshot that includes Y, and it gets restored.
      //
      // Fix: compare the new val's IDs against the IDs from the PREVIOUS push() call.
      // Any ID present last time but absent now was just deleted — tombstone it
      // immediately and ensure _serverIds contains it so _writeKey issues a Firestore
      // delete even if the earlier ADD was cancelled.
      const colName   = this.COLLECTIONS[key];
      const newArr    = Array.isArray(val) ? val : [];
      const newIds    = new Set(newArr.filter(r => r.id).map(r => r.id));
      const prevIds   = this._lastPushedIds[colName] || new Set();
      const justDeletedIds = [...prevIds].filter(id => !newIds.has(id));
      if (justDeletedIds.length > 0) {
        // Tombstone immediately — prevents listener from restoring while write is pending
        this._addTombstones(colName, justDeletedIds);
        // Ensure _serverIds includes these IDs so _writeKey() can compute syncDeletedIds
        if (!this._serverIds[colName]) this._serverIds[colName] = new Set();
        justDeletedIds.forEach(id => this._serverIds[colName].add(id));
      }
      // Record the IDs being pushed so the NEXT push() can diff against them
      this._lastPushedIds[colName] = newIds;
      // Also add newly-seen IDs to _serverIds so later deletes (> 600 ms) are detected
      if (!this._serverIds[colName]) this._serverIds[colName] = new Set();
      newIds.forEach(id => this._serverIds[colName].add(id));

      // Mark write as pending so the listener ignores incoming snapshots that
      // still carry pre-write Firestore data (e.g. a snapshot showing a payment
      // as uncancelled that was queued before our cancel but delivered later).
      this._pendingWrite[key] = true;
      this._emitUploadState();
      this._pushDebounce[key] = setTimeout(() => {
        // Clear the timer ID now so beforeunload won't re-enqueue already-written data.
        this._pushDebounce[key] = null;
        // Read fresh value from DB cache at fire time (not the stale closure val)
        const fresh = (typeof DB !== 'undefined') ? DB._cache[key] ?? val : val;
        this._writeKey(key, fresh)
          .then(() => { this._pendingWrite[key] = false; this._emitUploadState(); })
          .catch(e => {
            this._pendingWrite[key] = false;
            console.warn('[Sync] push failed, queuing:', key, e.message);
            try { if (typeof DB!=='undefined'&&DB.logError) DB.logError('SYNC-PUSH-FAIL', '['+((typeof APP_VERSION!=='undefined'&&APP_VERSION.version)||'?')+'] '+key+': '+(e.code||'')+' '+(e.message||e)); } catch(_e){}
            this._enqueue(key, fresh, this._reasonFromError(e));
            this._badge('pending');
            this._emitUploadState();
          });
      }, 600);
      return;
    }
    // (Deletion tombstoning for array DOCUMENTS happens earlier, in
    //  Sync._recordDocDeletions(), called synchronously by DB._set().)

    // ── Opt ①②: Debounce DOCUMENTS writes + skip if content unchanged ──────────
    // Mirrors the COLLECTION debounce: collapses rapid saves into one Firestore write.
    // At fire time we also compare a JSON fingerprint — if nothing changed since the
    // last successful write (e.g. a settings re-render that didn't touch relevant keys,
    // or a page navigation that re-saves the same data) we skip the round-trip entirely.
    clearTimeout(this._docDebounce[key]);
    this._docDebounce[key] = setTimeout(() => {
      this._docDebounce[key] = null;
      const fresh     = (typeof DB !== 'undefined') ? (DB._cache[key] !== undefined ? DB._cache[key] : val) : val;
      const freshJson = JSON.stringify(fresh);
      if (freshJson === this._lastDocJson[key]) {
        console.log('[Sync] Doc unchanged, skip write:', this.DOCUMENTS[key]);
        this._emitUploadState();
        return;
      }
      this._writeKey(key, fresh)
        .then(() => { this._lastDocJson[key] = freshJson; this._emitUploadState(); })
        .catch(e => {
          console.warn('[Sync] push failed, queuing:', key, e.message);
            try { if (typeof DB!=='undefined'&&DB.logError) DB.logError('SYNC-PUSH-FAIL', '['+((typeof APP_VERSION!=='undefined'&&APP_VERSION.version)||'?')+'] '+key+': '+(e.code||'')+' '+(e.message||e)); } catch(_e){}
          this._enqueue(key, fresh, this._reasonFromError(e));
          this._badge('pending');
          this._emitUploadState();
        });
    }, 600);
    this._emitUploadState();
  },

  // ── Write one key to Firestore ─────────────────────────────────────────────
  async _writeKey(key, val) {
    const base    = this._orgRef();
    const docName = this.DOCUMENTS[key];
    const colName = this.COLLECTIONS[key];

    if (docName) {
      const docRef = base.collection('data').doc(docName);

      if (Array.isArray(val)) {
        // ── Array document: replace the whole `d` field ──────────────────
        // Arrays have no meaningful sub-key identity — replace entirely.
        this.countWrite('doc:' + docName, 1);
        await docRef.set({
          d:  val,
          ts: firebase.firestore.FieldValue.serverTimestamp(),
          by: this._deviceId,
          byName: this._deviceName(),
        });

      } else {
        // ── Object document (e.g. wt_settings, wt_inv_counter): field-path update ──
        // Instead of replacing the whole `d` object, write each sub-key via dot-notation
        // (`d.companyName`, `d.autoBackup`, …).  Firestore merges at the field level, so:
        //   • An old-app-version device saving settings without knowing about `autoBackup`
        //     leaves `d.autoBackup` in Firestore completely untouched.
        //   • Two devices editing different sub-keys simultaneously each keep their change.
        // Falls back to set() on 'not-found' (first bootstrap write for this org).
        const updates = {
          ts: firebase.firestore.FieldValue.serverTimestamp(),
          by: this._deviceId,
        };
        for (const [k, v] of Object.entries(val ?? {})) {
          updates[`d.${k}`] = v;
        }
        try {
          this.countWrite('doc:' + docName, 1);
          await docRef.update(updates);
        } catch (e) {
          if (e.code === 'not-found') {
            // Document doesn't exist yet — create it with the full value
            this.countWrite('doc:' + docName, 1);
            await docRef.set({ d: val, ts: firebase.firestore.FieldValue.serverTimestamp(), by: this._deviceId });
          } else { throw e; }
        }
      }

    } else if (colName) {
      // ── Collection write: upsert each record as its own Firestore doc ──────
      const arr      = Array.isArray(val) ? val : [];
      const colRef   = base.collection(colName);
      const localIds = new Set(arr.filter(r => r.id).map(r => r.id));

      // ── ① SYNCHRONOUS tombstone — must happen before any await ────────────
      // _serverIds was populated by _pullAll() on this page load. Comparing
      // it against the new array tells us exactly which IDs were deleted.
      // Writing to localStorage here (synchronously) means the tombstones
      // survive even if the user navigates away immediately afterward.
      //
      const preStones = this._getTombstones(colName);
      const stoneNow  = Date.now();
      const knownServerIds = this._serverIds[colName];
      let syncDeletedIds = [];
      if (knownServerIds && knownServerIds.size > 0) {
        syncDeletedIds = [...knownServerIds].filter(id => !localIds.has(id));
      }

      // ── Belt-and-suspenders: flush active tombstones even if _serverIds is empty ──
      // Covers the queue-flush path: user deletes a payment and navigates away within
      // the 600 ms debounce window → beforeunload enqueues the deletion → new page load
      // calls _flushQueueNow() BEFORE _pullAll(), so _serverIds is not populated yet.
      // Without this, syncDeletedIds stays empty and the record is never deleted from
      // Firestore — the tombstone blocks it for 5 min, then it silently comes back.
      for (const [id, ts] of Object.entries(preStones)) {
        if (stoneNow - ts <= this._tombstoneTTL && !localIds.has(id) && !syncDeletedIds.includes(id)) {
          syncDeletedIds.push(id);
        }
      }

      // ── MASS-DELETE GUARD (applies to EVERYTHING, tombstoned or not) ────────
      // "server has the id, local doesn't" is only a safe deletion signal when
      // local data is COMPLETE. If this device's local array is incomplete
      // (interrupted pull, cold cache, flaky connection), the set-difference
      // wipes every record this device merely doesn't have — observed in the
      // field as "deleting 79 of 95 payments on every save", flipping invoices
      // paid→unpaid on all devices.
      //
      // IMPORTANT: tombstones CANNOT be used to whitelist deletions here — each
      // mass-delete pass tombstoned its own inferred ids (and refreshed them on
      // every save, TTL 30 min), so a "tombstoned = explicit" exemption let the
      // very same 79-record wipe straight through (observed on v1.0.129).
      // Real user deletions are 1–2 records (multi-page invoice deletes are a
      // handful); anything above the threshold is treated as pathological:
      // blocked, logged, and its tombstones CLEARED so the poisoned stones can't
      // re-enter via the belt-and-suspenders loop on the next write.
      const MAX_DELETES_PER_WRITE = 5;
      if (syncDeletedIds.length > MAX_DELETES_PER_WRITE) {
        try {
          if (typeof DB !== 'undefined' && DB.logError) {
            const _ver = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
            DB.logError('SYNC-DEL-BLOCKED',
              `[v${_ver}] ${colName}: blocked ${syncDeletedIds.length} deletion(s) — local data likely incomplete ` +
              `(local=${localIds.size}, serverKnown=${knownServerIds ? knownServerIds.size : 0}). ` +
              `Sample: [${syncDeletedIds.slice(0, 8).join(', ')}]`);
          }
        } catch {}
        this._clearTombstones(colName, syncDeletedIds);  // disinfect poisoned stones
        // Forget the blocked ids from the server-id memory (in-memory + the
        // persisted wt_sync_sids set that _pullAll re-seeds every session).
        // We are NOT going to delete them, so keeping them around would re-fire
        // this warning on the first save of every session forever. Safe in both
        // directions: if an id truly no longer exists on the server, the memory
        // was stale; if it DOES exist, the pull/listener re-adds it — and a
        // forgotten id can never be deleted by inference, only kept.
        if (knownServerIds) syncDeletedIds.forEach(id => knownServerIds.delete(id));
        if (colName === 'invoices' || colName === 'payments') this._saveServerIds(colName);
        syncDeletedIds = [];
      } else if (syncDeletedIds.length > 0) {
        this._addTombstones(colName, syncDeletedIds);
      }

      if (syncDeletedIds.length > 0) {
        this._ignoreUntil[key] = Date.now() + this._skipInitialMs;
        // ── DIAGNOSTIC (payments/invoices): record every Firestore deletion with its
        // call source, so a "data reverts on another device" bug can be traced on a
        // release build where DevTools is unavailable. Visible in Settings → Troubleshoot.
        try {
          if ((colName === 'payments' || colName === 'invoices') && typeof DB !== 'undefined' && DB.logError) {
            const src = (new Error().stack || '').split('\n').slice(2, 5).map(s => s.trim()).join(' ← ');
            const _ver2 = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
            DB.logError('SYNC-DEL',
              `[v${_ver2}] ${colName}: deleting ${syncDeletedIds.length} id(s) [${syncDeletedIds.slice(0, 8).join(', ')}] ` +
              `| local=${localIds.size} serverKnown=${(knownServerIds ? knownServerIds.size : 0)} | src: ${src}`);
          }
        } catch {}
      }

      // Update cached server IDs to reflect the new local state.
      // Invoices: MERGE into the persisted set (keeps archive ids outside the
      // window). Other collections: replace with current local ids.
      if (colName === 'invoices') {
        const persisted = this._loadSavedServerIds(colName);
        syncDeletedIds.forEach(id => persisted.delete(id));
        localIds.forEach(id => persisted.add(id));
        this._serverIds[colName] = persisted;
        this._saveServerIds(colName);
      } else {
        this._serverIds[colName] = new Set(localIds);
      }

      // ── Opt ③: diff against last-synced fingerprints — only write changed/new records ──
      // _lastSyncedRecs[colName] is a Map<id, jsonFingerprint> seeded by _pullAll() and
      // updated after every write.  If a record's content matches what was last written to
      // Firestore we skip its batch.set() entirely.
      // Records absent from the map (e.g. first write on a fresh page load that used the
      // delta-skip path) are treated as new and always written — same as current behaviour.
      const lastRecs  = this._lastSyncedRecs[colName] || new Map();
      const toUpsert  = arr.filter(r => {
        if (!r.id) return false;
        const prev = lastRecs.get(r.id);
        if (prev === undefined) return true;                // not yet seen → write
        const { _by, _ts, ...rClean } = r;
        return JSON.stringify(rClean) !== prev;             // content changed → write
      });

      // ── ② Upsert + delete in ONE atomic batch ────────────────────────────
      // Deletions are in the same batch as upserts so Firestore transitions
      // to the correct state atomically.  The old two-step approach (upsert
      // now, background-purge later) left a gap — any snapshot delivered
      // between "upsert complete" and "purge complete" could restore a
      // just-deleted record.  This was especially visible when the deleted
      // record was the ONLY payment: arr is empty, ops=0, batch.commit() was
      // never called at all, and the record stayed in Firestore indefinitely.
      let batch = this._db.batch();
      let ops   = 0;
      let bytes = 0;
      // Per-batch progress events drive the blocking-progress overlay
      // (Utils.bpWatchUploads): { key, done, total } emitted after every commit.
      const totalUp = toUpsert.length;
      let doneUp = 0;
      const emitProg = () => {
        try { window.dispatchEvent(new CustomEvent('sync:writeprogress', { detail: { key, done: doneUp, total: totalUp } })); } catch (e) {}
      };
      const commit = async () => { await batch.commit(); this.countWrite(colName, ops); batch = this._db.batch(); ops = 0; bytes = 0; emitProg(); };
      if (totalUp > 0) emitProg();

      // ── Cap batches by SIZE as well as op count ──────────────────────────
      // Firestore rejects any commit whose request payload exceeds ~10 MiB
      // ("invalid-argument: Request payload size exceeds the limit"). Invoice
      // and payment records can embed base64 images (Google Drive is disabled
      // in the Tauri build, so signed-invoice/slip photos live inside the
      // record), so 490 of them in one batch blew past the limit and EVERY
      // upload failed forever. Flush at ~1.5 MB to stay far under the cap.
      const MAX_BATCH_BYTES = 1500000;
      for (const record of toUpsert) {
        const recBytes = JSON.stringify(record).length;
        if (ops > 0 && (bytes + recBytes > MAX_BATCH_BYTES || ops >= 200)) await commit();
        batch.set(colRef.doc(record.id), {
          ...record,
          _by: this._deviceId,   // per-device ID so remote devices can detect this isn't their own echo
          _byName: this._deviceName(),
          _ts: firebase.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
        ops++; bytes += recBytes; doneUp++;
      }

      // Delete records removed locally — in the same batch as the upserts.
      for (const id of syncDeletedIds) {
        batch.delete(colRef.doc(id));
        if (++ops >= 490) await commit();
      }

      if (ops > 0) {
        await batch.commit();
        this.countWrite(colName, ops);
        emitProg();
        // Extend the ignore window after the commit so the listener skips
        // our own echo (covers both the upserts and the deletes above).
        this._ignoreUntil[key] = Date.now() + this._skipInitialMs;
        // Local tombstones served their purpose — clear local copy only, keeping
        // data/_deletions intact on Firestore so other devices running delta listeners
        // (and offline devices logging in later) receive the deletion signal.
        if (syncDeletedIds.length > 0) {
          if (typeof this._clearLocalTombstones === 'function') this._clearLocalTombstones(colName, syncDeletedIds);
          else this._clearTombstones(colName, syncDeletedIds);
        }
      }

      // Update fingerprint map for ALL current records so the NEXT push() can diff correctly.
      // Done unconditionally (even if ops === 0) so unchanged records also get seeded into
      // the map — without this, they'd be treated as new on every subsequent write.
      if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
      const recFpMap = this._lastSyncedRecs[colName];
      for (const r of arr) {
        if (!r.id) continue;
        const { _by, _ts, ...rClean } = r;
        recFpMap.set(r.id, JSON.stringify(rClean));
      }
      for (const id of syncDeletedIds) recFpMap.delete(id);
      if (toUpsert.length > 0 || syncDeletedIds.length > 0) {
        console.log(`[Sync] ${colName}: ${toUpsert.length} upserted, ${syncDeletedIds.length} deleted, ${arr.length - toUpsert.length} unchanged (skipped)`);
      }
    }

    localStorage.setItem(this._lastSyncKey, new Date().toISOString());
  },

  // ── Seed per-record fingerprints for COLLECTIONS without Firestore reads ──
  // Prevents full-collection re-writes (~2,000–2,300 writes per single save!) when
  // _pullAll() skips reading Firestore via Session Guard or the 5-min COL_SKIP_MS path.
  // Safety: never mask records currently waiting in wt_sync_pending.
  _seedRecFingerprints(colName, arr, lsKey, extraSkipIds) {
    if (!colName || !Array.isArray(arr) || !arr.length) return;
    const skip = new Set(extraSkipIds || []);
    if (lsKey && typeof this._getQueue === 'function') {
      try {
        const queued = this._getQueue().find(e => e && e.key === lsKey);
        if (queued) {
          // Legacy queue entry without changedIds: leave unseeded so all changes flush safely.
          if (!Array.isArray(queued.changedIds)) return;
          for (const id of queued.changedIds) skip.add(id);
        }
      } catch {}
    }
    if (!this._lastSyncedRecs) this._lastSyncedRecs = {};
    if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
    const fpMap = this._lastSyncedRecs[colName];
    for (const r of arr) {
      if (!r || !r.id || skip.has(r.id)) continue;
      if (fpMap.has(r.id)) continue;
      const { _by, _ts, ...rc } = r;
      fpMap.set(r.id, JSON.stringify(rc));
    }
  },

  // ── Seed _serverIds / _pullIds from localStorage without Firestore reads ────
  // Called by the session-guard skip in _pullAll() so the listener and _writeKey()
  // can still detect deletions correctly on this page.
  _seedStateFromLocalStorage() {
    for (const [lsKey, colName] of Object.entries(this.COLLECTIONS)) {
      try {
        const raw = this._localRead(lsKey);
        const localArr = JSON.parse(raw || '[]');
        if (Array.isArray(localArr)) {
          const ids = new Set(localArr.filter(r => r.id).map(r => r.id));
          if (colName === 'invoices' || colName === 'payments') {
            const persisted = this._loadSavedServerIds(colName);
            ids.forEach(id => persisted.add(id));
            this._serverIds[colName] = persisted;
          } else {
            this._serverIds[colName] = new Set(ids);
          }
          // CRITICAL: restore _pullIds from sessionStorage (set by the real _pullAll() Firestore
          // query at session start) — NOT from all local IDs.  Local-only records (created after
          // _pullAll(), not yet pushed) must not be in _pullIds or the listener will treat their
          // absence from Firestore as "deleted on another device" and wipe them.
          this._pullIds[colName] = this._loadSavedPullIds(colName);
          // Seed _lastSyncedRecs so the first save on this page diffs only changed records
          // instead of re-writing all ~2,000+ records in the collection.
          this._seedRecFingerprints(colName, localArr, lsKey);
        }
      } catch {}
    }
    // Seed _lastDocJson fingerprints so the first save on this page doesn't
    // re-push data that's already identical to what's in Firestore.
    // Also seed _lastDocIds for array DOCUMENTS so the first delete after this
    // page load can correctly diff against the pre-delete ID set.
    for (const [lsKey, docName] of Object.entries(this.DOCUMENTS)) {
      if (this.NO_SYNC.has(lsKey)) continue;
      try {
        const raw = this._localRead(lsKey);
        if (raw && !this._lastDocJson[lsKey]) this._lastDocJson[lsKey] = raw;
        if (raw) {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) {
            this._lastDocIds[docName] = new Set(arr.filter(r => r && r.id).map(r => r.id));
          }
        }
      } catch {}
    }
  },

  // ── Safe local read — handles LZString-compressed data + IDB overflow ──────
  // sync.js must NEVER read localStorage directly via JSON.parse(localStorage.getItem())
  // because DB._set() compresses values with LZString.  Always use this helper.
  // For IDB-overflow keys the value lives in DB._cache (loaded by preloadFromIDB).
  _localRead(lsKey) {
    if ((typeof DB !== 'undefined')) {
      // Tauri: data lives in DB._cache (loaded from HDD), not localStorage
      if (window.IS_TAURI) {
        const v = DB._cache[lsKey];
        return (v !== null && v !== undefined) ? JSON.stringify(v) : null;
      }
      // IDB-overflow keys have no localStorage copy — read from _cache
      if (DB._idbKeys && DB._idbKeys.has(lsKey)) {
        const v = DB._cache[lsKey];
        return (v !== null && v !== undefined) ? JSON.stringify(v) : null;
      }
      return DB._lzRead(lsKey);                       // decompresses if needed
    }
    return localStorage.getItem(lsKey);               // fallback (no DB yet)
  },

  // ── Safe local write — writes app data to localStorage (or IDB on overflow) ─
  // All sync.js writes of wt_* data must go through this helper so that
  // IDB-overflow keys stay in IDB and DB._cache stays current.
  _lsWrite(lsKey, data) {
    // ── DIAGNOSTIC PROBE: catch whoever nukes local invoices/payments ─────────
    // Field incident: local invoices dropped to 0 (server intact) after a PDF
    // import, and a re-login pull did NOT restore them. Every sync-side local
    // write funnels through here, so log any write that shrinks a large local
    // array by more than half — with the call stack identifying the culprit path
    // (pull merge / listener / deletions doc / queue flush).
    try {
      if ((lsKey === 'wt_invoices' || lsKey === 'wt_payments') && typeof DB !== 'undefined' && DB.logError) {
        const prev = DB._cache[lsKey];
        const oldLen = Array.isArray(prev) ? prev.length : -1;
        const newLen = Array.isArray(data) ? data.length : -1;
        const ver = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
        if (oldLen > 50 && newLen >= 0 && newLen < oldLen / 2) {
          const src = (new Error().stack || '').split('\n').slice(2, 6).map(s => s.trim()).join(' ← ');
          DB.logError('SYNC-LOCAL-DROP', `[v${ver}] ${lsKey}: local ${oldLen} → ${newLen} | src: ${src}`);
        } else if ((newLen >= 0 && newLen < oldLen) || newLen <= 5) {
          // INV-TRACE: catch ANY shrink, or a near-empty result, even small→small
          // (gradual erosion the >50→<half probe misses). Local-only, no quota cost.
          const src = (new Error().stack || '').split('\n').slice(2, 5).map(s => s.trim()).join(' ← ');
          DB.logError('INV-TRACE', `[v${ver}] _lsWrite ${lsKey}: ${oldLen}→${newLen} | ${src}`);
        }
      }
    } catch (e) {}

    // ── HARD GUARD: never write an EMPTY invoices/payments set through sync ─────
    // An empty array for these collections is always a transient/incomplete artifact
    // (an empty or partial server snapshot with an empty local cache → finalArr=[]),
    // never a real state in this app. Writing it zeroed both the in-memory cache AND
    // the HDD file (INV-TRACE showed `tauri.init HDD load: invoices=0 payments=0`),
    // and it perpetuated every session. Skip entirely — touch neither cache, shadow,
    // nor HDD — so a recovered/non-empty set can never be clobbered back to 0 by a
    // listener/pull tick. This is the chokepoint for ALL sync-side local writes.
    if ((lsKey === 'wt_invoices' || lsKey === 'wt_payments') && Array.isArray(data) && data.length === 0) {
      try {
        if (typeof DB !== 'undefined' && DB.logError) {
          const _cur = Array.isArray(DB._cache[lsKey]) ? DB._cache[lsKey].length : 'none';
          const _v = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
          const _s = (new Error().stack || '').split('\n').slice(2, 5).map(s => s.trim()).join(' ← ');
          DB.logError('INV-TRACE', `[v${_v}] _lsWrite SKIPPED empty ${lsKey} (cache=${_cur}) | ${_s}`);
        }
      } catch (e) {}
      return;
    }

    // Always keep DB._cache current — reads within this tick see new data.
    // DB.invalidate() will be a no-op for IDB keys (they don't have a localStorage
    // copy to re-read from), so the cache set here is the lasting reference.
    if ((typeof DB !== 'undefined')) DB._cache[lsKey] = data;

    // ── Tauri desktop: persist to HDD, never localStorage ────────────────────
    // Firestore-pulled data (invoices, payments, customers…) must NOT be written
    // to localStorage in the desktop app — that refills the ~5 MB budget that
    // DB.init() deliberately wiped, triggering the storage-full banner.
    // DB._cache (above) serves reads; HDD JSON files are the durable store.
    if (window.IS_TAURI) {
      // Shadow-write to sessionStorage BEFORE the async HDD write so that a
      // page navigation that happens before the HDD write completes doesn't lose
      // the data. DB._tauri.init() applies shadows on startup and clears them
      // once the HDD file is confirmed — same pattern as DB._set().
      // Without this, _pullAll() / listener writes survive in cache for the
      // current page but vanish on the next page load if navigation was fast.
      try { sessionStorage.setItem('wt_hdd_shadow_' + lsKey, JSON.stringify(data)); } catch {}
      if ((typeof DB !== 'undefined') && DB._tauri && DB._tauri.dataDir) DB._tauri.write(lsKey, data);
      return;
    }

    // Key already overflowed to IDB — write there, skip localStorage
    if ((typeof DB !== 'undefined') && DB._idbKeys && DB._idbKeys.has(lsKey)) {
      if (typeof IDB !== 'undefined') IDB.data.set(lsKey, data).catch(e => console.error('[Sync] IDB write failed', lsKey, e));
      return;
    }

    // Write plain JSON (DB._lzRead's first-char guard handles this on next read)
    try {
      localStorage.setItem(lsKey, JSON.stringify(data));
    } catch (e) {
      if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
        console.warn('[Sync] localStorage full — overflowing', lsKey, '→ IndexedDB');
        if ((typeof DB !== 'undefined')) {
          DB._idbKeys.add(lsKey);
          DB._persistIdbKeys();
          DB._notifyIdbOverflow(lsKey);
        }
        if (typeof IDB !== 'undefined') IDB.data.set(lsKey, data).catch(err => console.error('[Sync] IDB write failed', lsKey, err));
      } else {
        throw e;
      }
    }
  },

  // ── Pull ALL data from Firestore → localStorage (initial load) ─────────────
  async _pullAll() {
    const base = this._orgRef();

    // ── Session-level guard ─────────────────────────────────────────────────
    // This is a multi-page app — every page navigation is a full page reload and
    // Sync.init() calls _pullAll() from scratch.  Without a session guard that
    // means a full Firestore read on EVERY page (14 doc reads + 1000+ collection
    // reads per navigation = quota exhausted in minutes for busy businesses).
    //
    // Fix: after the first successful _pullAll() in a browser session, store a
    // flag in sessionStorage (survives page navigations but clears on tab close
    // or browser restart).  Subsequent calls skip the Firestore reads entirely and
    // just seed state from localStorage — the real-time listeners already catch any
    // remote changes that happened between pages.
    const SESSION_PULLED_KEY = 'wt_sync_session_pulled';
    const sessionPulledAt = sessionStorage.getItem(SESSION_PULLED_KEY);
    if (sessionPulledAt) {
      console.log('[Sync] Session guard: skipping _pullAll() — already pulled this session, listeners are live');
      // Still need to seed _serverIds / _pullIds so the listener and _writeKey()
      // can detect deletions correctly on this page.
      this._seedStateFromLocalStorage();
      // Fire sync:pulled so pages listening for fresh data get their re-render.
      window.dispatchEvent(new CustomEvent('sync:pulled'));
      return;
    }

    // ── First-session guard: clear stale doc timestamps ─────────────────────
    // _lastDocTs is persisted in localStorage across browser sessions. If another
    // device updated a doc while this tab was closed, our cached ts is stale and
    // the delta check below would silently skip that doc. Clearing it at the start
    // of each new session forces a fresh Firestore .get() for every DOCUMENT this
    // session — only ~14 extra reads per login, a negligible Firestore cost.
    try { localStorage.removeItem('wt_sync_doc_ts'); } catch {}

    // ── Cross-device deletions ───────────────────────────────────────────────
    // Pull the shared deletions doc FIRST (so the document filters below drop
    // records other devices deleted), then push our own local tombstones up
    // (covers deletes made offline / before sync was ready).
    await this._pullDeletions();
    this._flushTombstonesToFs();

    // ── Delta pull timing ────────────────────────────────────────────────────
    // For DOCUMENTS: skip the Firestore .get() entirely if the doc hasn't changed
    // since our last pull (checked via the server ts field stored in _lastDocTs).
    // For COLLECTIONS: skip if pulled within the last 5 minutes (listeners catch
    // any remote changes; a full re-fetch is not necessary that frequently).
    const lastPulledAt  = localStorage.getItem(this._lastPulledKey);
    const lastPulledMs  = lastPulledAt ? new Date(lastPulledAt).getTime() : 0;
    const msSincePull   = Date.now() - lastPulledMs;
    const CLOCK_SKEW_MS = 5  * 1000;     // allow 5 s of server/client clock drift
    const COL_SKIP_MS   = 5  * 60 * 1000; // skip collection pull if done within last 5 min
    // Per-doc last-known server timestamps — loaded from localStorage so we can
    // skip the .get() call entirely when a doc hasn't changed since last pull.
    // (wt_sync_doc_ts was just cleared above, so this always starts as {} on a
    // new session; the delta optimisation only applies within the same session.)
    const _lastDocTs = JSON.parse(localStorage.getItem('wt_sync_doc_ts') || '{}');

    // Documents — skip .get() entirely for docs whose server ts predates last pull
    const docPromises = Object.entries(this.DOCUMENTS).map(async ([lsKey, docName]) => {
      if (this.NO_SYNC.has(lsKey)) return; // excluded from sync
      try {
        // Delta: if we have a cached server ts for this doc and it's before our
        // last pull time, skip the Firestore .get() — we already have the latest data.
        const cachedDocTs = _lastDocTs[docName] || 0;
        if (lastPulledMs > 0 && cachedDocTs > 0 && cachedDocTs < lastPulledMs - CLOCK_SKEW_MS) {
          console.log(`[Sync] Delta: skip .get() for ${docName} (cached ts ${new Date(cachedDocTs).toISOString()} ≤ last pull)`);
          return;   // 0 Firestore reads for this doc
        }
        const doc = await base.collection('data').doc(docName).get();
        this.countRead('doc:' + docName, 1);
        if (doc.exists && doc.data().d !== undefined) {
          // Save server ts so we can skip this doc on the next page load
          const docTs = doc.data().ts?.toDate?.()?.getTime?.() ?? 0;
          if (docTs > 0) {
            _lastDocTs[docName] = docTs;
            try { localStorage.setItem('wt_sync_doc_ts', JSON.stringify(_lastDocTs)); } catch {}
          }
          // Delta: nothing changed — skip the write (we already paid for the read
          // above because the cached ts was absent/stale, but next time we can skip)
          if (lastPulledMs > 0 && docTs > 0 && docTs < lastPulledMs - CLOCK_SKEW_MS) {
            console.log(`[Sync] Delta: skip write for ${docName} (doc ts ≤ last pull)`);
            return;
          }
          const fsVal = doc.data().d;
          // For array documents (users, customers, products…) use the unified
          // apply that distinguishes remote DELETIONS from local-only additions
          // (so a delete on another device propagates and is not re-uploaded).
          if (Array.isArray(fsVal)) {
            this._applyArrayDoc(lsKey, docName, fsVal);
          } else {
            // Object document — write as-is
            this._lsWrite(lsKey, fsVal);
            if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
            this._lastDocJson[lsKey] = JSON.stringify(fsVal);
          }
        } else {
          // Firestore doc missing → bootstrap: push local data up
          try {
            const raw = this._localRead(lsKey);
            if (raw) {
              const localVal = JSON.parse(raw);
              if (localVal !== null && localVal !== undefined) {
                console.log(`[Sync] Bootstrap doc: pushing ${docName} to Firestore`);
                await this._writeKey(lsKey, localVal);
              }
            }
          } catch (be) { console.warn('[Sync] bootstrap push doc failed:', docName, be.message); }
        }
      } catch (e) { console.warn('[Sync] pull doc:', docName, e.message); }
    });

    // Collections
    const colPromises = Object.entries(this.COLLECTIONS).map(async ([lsKey, colName]) => {
      // Delta: if we pulled recently, populate _serverIds/_pullIds from localStorage and
      // skip the Firestore round-trip — the real-time listener will have kept local data
      // current during navigation.  We can't do a partial query here because it can't
      // detect server-side deletions; a full pull or "skip + trust listener" is the choice.
      if (lastPulledMs > 0 && msSincePull < COL_SKIP_MS) {
        console.log(`[Sync] Delta: skip collection pull ${colName} (pulled ${Math.round(msSincePull / 1000)}s ago — trusting listener)`);
        try {
          const raw      = this._localRead(lsKey);
          const localArr = JSON.parse(raw || '[]');
          if (Array.isArray(localArr)) {
            const ids = new Set(localArr.filter(r => r.id).map(r => r.id));
            if (colName === 'invoices' || colName === 'payments') {
              // Archive collections: merge local IDs into the full persisted server-ID set so
              // _writeKey() can tombstone-delete records outside the archive window.
              const persisted = this._loadSavedServerIds(colName);
              ids.forEach(id => persisted.add(id));
              this._serverIds[colName] = persisted;
            } else {
              this._serverIds[colName] = new Set(ids);   // deletion detection in _writeKey()
            }
            // Restore _pullIds from sessionStorage — same logic as _seedStateFromLocalStorage().
            // Must NOT use local `ids` here: local-only records not yet in Firestore would be
            // treated as "deleted on another device" if they appear in _pullIds but not in the listener.
            this._pullIds[colName] = this._loadSavedPullIds(colName);
            // Seed _lastSyncedRecs so the first save after a skipped pull diffs only changed records.
            this._seedRecFingerprints(colName, localArr, lsKey);
          }
        } catch {}
        return;
      }
      // ── DELTA pull (changed-only) ────────────────────────────────────────────
      // When we have a cursor and a full pull isn't due, fetch ONLY records whose _ts
      // is newer than the cursor — a few reads instead of the whole collection. Deletes
      // are handled by the deletions-doc listener + tombstones (unchanged), so absence
      // here never removes data. A full pull still runs the first time and at least
      // every 24h as a backstop. On any delta error we fall through to the full pull.
      const _delta   = this._loadDeltaState();
      const _dCursor = (_delta[colName] && _delta[colName].cursor) || 0;
      const _dFull   = (_delta[colName] && _delta[colName].full)   || 0;
      const _FULL_EVERY = 7 * 24 * 3600 * 1000;   // 7-day full-pull safety backstop
      const _SKEW       = 60 * 60 * 1000;         // tolerate up to 1h cross-device clock skew
      let _needFull   = !_dCursor || (Date.now() - _dFull > _FULL_EVERY);
      // Safety: never run a delta onto an unexpectedly EMPTY local set (e.g. a cold/
      // depleted cache) — a delta would leave local with only the few changed records.
      // If we know there should be data (persisted server-ids) but local is empty, do
      // a full pull instead to rebuild the baseline.
      if (!_needFull) {
        const _known = this._loadSavedServerIds(colName);
        let _localN = 0;
        try { const _a = JSON.parse(this._localRead(lsKey) || '[]'); _localN = Array.isArray(_a) ? _a.length : 0; } catch {}
        if (_localN === 0 && _known.size > 5) { _needFull = true; }
      }
      if (!_needFull) {
        this._serverIds[colName] = this._loadSavedServerIds(colName);
        this._pullIds[colName]   = this._loadSavedPullIds(colName);
        try {
          const _pullStart = Date.now();
          // _ts is written via FieldValue.serverTimestamp() (Firestore Timestamp type).
          // Query bound MUST be a Firestore Timestamp / Date — passing a plain Number
          // never matches Timestamp fields in Firestore's typed range index.
          const _sinceTs = this._toFsTimestamp(Math.max(0, _dCursor - _SKEW));
          const dsnap = await base.collection(colName).where('_ts', '>', _sinceTs).get();
          this.countRead(colName + ':delta', Math.max(1, dsnap.size));
          const stones = this._getTombstones(colName);
          const remoteDel = (this._remoteColDeletes && this._remoteColDeletes[colName]) || new Set();
          const nowMs  = Date.now();
          let maxDocTs = 0;
          const changed = dsnap.docs
            .filter(d => {
              const dt = typeof this._toMs === 'function' ? this._toMs(d.data()?._ts) : 0;
              if (dt > maxDocTs) maxDocTs = dt;
              if (remoteDel.has(d.id)) return false;
              return !(stones[d.id] && nowMs - stones[d.id] <= this._tombstoneTTL);
            })
            .map(d => { const { _by, _ts, ...rec } = d.data(); return rec; });
          let localArr = [];
          try { localArr = JSON.parse(this._localRead(lsKey) || '[]'); } catch {}
          if (!Array.isArray(localArr)) localArr = [];
          const byId = new Map(localArr.filter(r => r && r.id).map(r => [r.id, r]));
          let added = 0, updated = 0, removed = 0;
          for (const r of changed) { if (!r.id) continue; if (byId.has(r.id)) updated++; else added++; byId.set(r.id, r); }
          // Apply server-confirmed collection deletions from data/_deletions (with mass-drop guard).
          if (remoteDel.size > 0) {
            const toDrop = [...remoteDel].filter(id => byId.has(id));
            const maxDrop = Math.max(50, Math.floor(byId.size * 0.1));
            if (toDrop.length > 0 && toDrop.length <= maxDrop) {
              toDrop.forEach(id => { byId.delete(id); this._serverIds[colName].delete(id); removed++; });
            }
          }
          dsnap.docs.forEach(d => {
            if (!remoteDel.has(d.id)) {
              this._serverIds[colName].add(d.id);
              this._pullIds[colName].add(d.id);
            }
          });
          this._saveServerIds(colName); this._savePullIds(colName);
          const merged = [...byId.values()];
          if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
          for (const r of merged) { if (r.id) { const { _by, _ts, ...rc } = r; this._lastSyncedRecs[colName].set(r.id, JSON.stringify(rc)); } }
          if (added || updated || removed) { this._lsWrite(lsKey, merged); if ((typeof DB !== 'undefined')) DB.invalidate(lsKey); }
          this._saveDeltaState(colName, { full: _dFull, cursor: Math.max(_pullStart, maxDocTs) });
          try { if (typeof DB !== 'undefined' && DB.logError) DB.logError('SYNC-DELTA', `${colName}: read ${dsnap.size} → +${added} ~${updated} (since ${new Date(_dCursor).toISOString()})`); } catch {}
          return;   // delta done — skip the full pull below
        } catch (e) {
          console.warn('[Sync] delta pull failed → full pull:', colName, e.message);
        }
      }

      // ── FULL pull (first time / 24h backstop / delta fallback) ────────────────
      const _fullStart = Date.now();
      // Archive collections seed _serverIds from the persisted set (date-windowed
      // pull won't include archive ids). Other collections seed from the snapshot.
      if (colName === 'invoices' || colName === 'payments') {
        this._serverIds[colName] = this._loadSavedServerIds(colName);
      }
      // ── Date-filtered Firestore query for archive collections ─────────────────
      // Both invoices and payments are filtered to the last ARCHIVE_MONTHS to stay
      // within Firestore read quotas and page-load budgets.
      const cutoffISO = (colName === 'invoices' || colName === 'payments')
        ? this._archiveCutoffISO()
        : null;
      const colQuery = cutoffISO
        ? base.collection(colName).where('createdAt', '>=', cutoffISO)
        : base.collection(colName);
      try {
        const snap = await colQuery.get();
        this.countRead(colName + ':pull', Math.max(1, snap.size));
        // Record the delta cursor now that the full read succeeded — subsequent
        // logins fetch only what changed after this point.
        this._saveDeltaState(colName, { full: _fullStart, cursor: _fullStart });
        if (!snap.empty) {
          // Cache server IDs — used by _writeKey() to tombstone deletions synchronously.
          // Archive collections: MERGE fetched IDs into the seeded persisted set (not replace)
          // so archived records outside the window remain tombstone-trackable.
          if (colName === 'invoices' || colName === 'payments') {
            snap.docs.forEach(d => this._serverIds[colName].add(d.id));
            this._saveServerIds(colName);
          } else {
            this._serverIds[colName] = new Set(snap.docs.map(d => d.id));
          }
          // Cache pull IDs — used by listener to tell "new this session" from "deleted on another device".
          // Also persist to sessionStorage so _seedStateFromLocalStorage() can restore the exact same set
          // on subsequent page navigations (instead of re-computing from all local IDs, which would
          // incorrectly include local-only records not yet pushed to Firestore).
          this._pullIds[colName] = new Set(snap.docs.map(d => d.id));
          this._savePullIds(colName);
          // Apply tombstones so recently-deleted records aren't restored on page reload
          const fsArr = this._applyTombstones(colName, snap.docs).map(d => {
            const { _by, _ts, ...rec } = d.data();
            return rec;
          });
          // MERGE: keep any local records not yet in Firestore (e.g. just-imported, race condition).
          // This prevents a navigating-away-too-quickly race from wiping locally-added records.
          //
          // IMPORTANT: for invoices the Firestore query is date-filtered (last ARCHIVE_MONTHS).
          // Records outside that window fall into two categories:
          //   (a) Archive-already-in-Firestore: knownServerIds.has(r.id) → keep locally, skip push
          //   (b) Newly imported with an old date (PDF import): NOT in knownServerIds → push to
          //       Firestore AND keep locally
          // The previous code used `createdAt < cutoffISO` to detect (a), but that also silently
          // dropped (b) — erasing PDF-imported old invoices the moment the user navigated away.
          try {
            const raw = this._localRead(lsKey);
            const localArr = JSON.parse(raw || '[]');
            console.log(`[Sync] _pullAll merge ${colName}: local=${localArr.length} fs=${snap.docs.length}`);
            if (Array.isArray(localArr) && localArr.length > 0) {
              const fsIds          = new Set(snap.docs.map(d => d.id));
              const stones         = this._getTombstones(colName);
              const knownServerIds = this._serverIds[colName] || new Set();
              const now = Date.now();
              const localOnly = localArr.filter(r =>
                r.id && !fsIds.has(r.id) &&
                (!stones[r.id] || now - stones[r.id] > this._tombstoneTTL)
              );
              if (localOnly.length > 0) {
                const isArchive = (colName === 'invoices' || colName === 'payments');
                // SAFE policy for _pullAll merge (no data loss, no resurrection):
                //   • Archive collections (invoices/payments): records that were on
                //     the server (in knownServerIds) but outside the date window are
                //     KEPT locally; genuinely-new ones are pushed.
                //   • Non-archive collections (customers, …): KEEP every local-only
                //     record locally, but NEVER re-upload it from the pull. Re-
                //     uploading was what resurrected deleted records on other
                //     devices ("delete comes back"). A genuinely-new record is
                //     pushed by its own DB._set→push, so we lose nothing. The
                //     real-time listener (pullIds-based) removes records actually
                //     deleted on another device. We never DROP here, so a transient
                //     or partial snapshot can never wipe local data.
                let toSync, toKeepLocal;
                if (isArchive) {
                  toSync      = localOnly.filter(r => !knownServerIds.has(r.id));
                  toKeepLocal = localOnly.filter(r =>  knownServerIds.has(r.id));
                  for (const rec of toSync) {
                    try { const _tsVal = (typeof firebase !== 'undefined' && firebase.firestore?.FieldValue?.serverTimestamp) ? firebase.firestore.FieldValue.serverTimestamp() : Date.now(); await base.collection(colName).doc(rec.id).set({ ...rec, _by: this._deviceId, _ts: _tsVal }); this.countWrite(colName + ':pull-repush', 1); this._serverIds[colName].add(rec.id); } catch {}
                  }
                  if (toSync.length) this._saveServerIds(colName);
                } else {
                  toSync = [];
                  toKeepLocal = localOnly;   // keep all locally, never re-upload from a pull
                }
                console.log(`[Sync] Merge ${colName}: kept ${toKeepLocal.length} local${isArchive ? ', pushed ' + toSync.length : ' (no re-upload)'}`);
                const merged = [...fsArr, ...toSync, ...toKeepLocal];
                this._lsWrite(lsKey, merged);
                if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
                // opt ③: seed fingerprints from merged result
                if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
                for (const r of merged) {
                  if (r.id) { const { _by, _ts, ...rc } = r; this._lastSyncedRecs[colName].set(r.id, JSON.stringify(rc)); }
                }
                return; // skip the plain fsArr write below
              }
            }
          } catch {}
          this._lsWrite(lsKey, fsArr);
          if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
          // opt ③: seed fingerprints from pulled Firestore records so the first write
          // after page load only sends records that actually changed locally.
          if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
          for (const d of snap.docs) {
            const { _by, _ts, ...rec } = d.data();
            this._lastSyncedRecs[colName].set(d.id, JSON.stringify(rec));
          }
        } else {
          // Firestore empty → bootstrap: push local data up to Firestore
          // BUG-FIX: must use _localRead() — localStorage may contain LZString-compressed data
          try {
            const raw = this._localRead(lsKey);
            const localArr = JSON.parse(raw || '[]');
            if (Array.isArray(localArr) && localArr.length > 0) {
              console.log(`[Sync] Bootstrap: pushing ${localArr.length} ${colName} records to Firestore`);
              await this._writeKey(lsKey, localArr);
            }
            // CRITICAL: seed _pullIds with the bootstrapped ids. These records now
            // exist in Firestore (just pushed), so they ARE "present at session
            // start". Without this the listener treats every record as new-this-
            // session and re-adds any that another device deletes → deletes never
            // propagate on the bootstrap session (the customers_v2 migration case).
            const ids = new Set((Array.isArray(localArr) ? localArr : []).filter(r => r && r.id).map(r => r.id));
            this._serverIds[colName] = new Set(ids);
            this._pullIds[colName]   = new Set(ids);
            this._savePullIds(colName);
          } catch (be) { console.warn('[Sync] bootstrap push failed:', colName, be.message); }
        }
      } catch (e) { console.warn('[Sync] pull col:', colName, e.message); }
    });

    await Promise.all([...docPromises, ...colPromises]);
    // Record timestamp of this successful pull — used by delta optimisation on the next page load
    try { localStorage.setItem(this._lastPulledKey, new Date().toISOString()); } catch {}
    // Mark session as pulled — subsequent page loads in this tab skip _pullAll() entirely
    try { sessionStorage.setItem(SESSION_PULLED_KEY, Date.now().toString()); } catch {}
    // Notify pages that fresh data is available so they can re-render
    window.dispatchEvent(new CustomEvent('sync:pulled'));
    console.log('[Sync] Initial pull complete');
  },

  // ── Recover an archive collection IN FULL (no date filter) ─────────────────
  // _pullAll() only fetches the last ARCHIVE_MONTHS of invoices/payments, so once
  // local is wiped the older records can NEVER return from a normal pull. This
  // reads the ENTIRE collection and merges it additively into local — it keeps
  // every existing local record and only ADDS server records that are missing
  // locally; it never deletes. Read-heavy (full collection read) → gated behind
  // an explicit admin button. onProgress({ phase:'fetch'|'merge'|'done', total }).
  async recoverCollectionFull(colName, onProgress) {
    if (!this.ready || !this._db) throw new Error('Sync not ready');
    const lsKey = Object.keys(this.COLLECTIONS).find(k => this.COLLECTIONS[k] === colName) || ('wt_' + colName);
    const base  = this._orgRef();
    if (onProgress) onProgress({ phase: 'fetch', total: 0 });
    const snap  = await base.collection(colName).get();   // full collection (no where-clause)
    const total = snap.size;
    if (onProgress) onProgress({ phase: 'merge', total });

    // Strip metadata + drop records with a still-fresh tombstone (don't resurrect deletes)
    const stones = this._getTombstones(colName);
    const now    = Date.now();
    const serverRecs = [];
    snap.docs.forEach(d => {
      if (stones[d.id] && now - stones[d.id] <= this._tombstoneTTL) return;
      const { _by, _ts, ...rec } = d.data();
      serverRecs.push(rec);
    });

    // Merge additively by id — keep ALL local records, add missing server ones.
    let localArr = [];
    try { localArr = JSON.parse(this._localRead(lsKey) || '[]'); } catch {}
    const byId = new Map();
    for (const r of localArr)   if (r && r.id) byId.set(r.id, r);
    let added = 0;
    for (const r of serverRecs) if (r && r.id && !byId.has(r.id)) { byId.set(r.id, r); added++; }
    const merged = [...byId.values()];

    // Seed sync state so the next write doesn't mis-infer deletions or re-push everything.
    if (!this._serverIds[colName]) this._serverIds[colName] = new Set();
    snap.docs.forEach(d => this._serverIds[colName].add(d.id));
    this._saveServerIds(colName);
    this._pullIds[colName] = new Set(snap.docs.map(d => d.id));
    this._savePullIds(colName);
    if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
    for (const r of merged) { if (r.id) { const { _by, _ts, ...rc } = r; this._lastSyncedRecs[colName].set(r.id, JSON.stringify(rc)); } }

    // Write merged set to local (cache + HDD on Tauri). Array grows → no SYNC-LOCAL-DROP.
    this._lsWrite(lsKey, merged);
    if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
    if (onProgress) onProgress({ phase: 'done', total, added, localCount: merged.length });
    console.log(`[Sync] recoverCollectionFull ${colName}: server=${total}, added=${added}, local now=${merged.length}`);
    return { total, added, localCount: merged.length };
  },

  // ── Recover ONLY the records missing locally (quota-friendly) ──────────────
  // Computes missing = knownServerIds − localIds entirely from the PERSISTED
  // _serverIds set (wt_sync_sids) — zero reads to plan. Then fetches ONLY the
  // missing docs (batched documentId 'in' queries, ≤10 ids each) → read cost =
  // number of missing records, not the whole collection. Merges additively.
  // Caveat: only recovers ids this device has seen on the server before; for docs
  // created on another device that never reached _serverIds, use recoverCollectionFull.
  // ── Force-push specific records the server is missing (v1.0.247) ───────────
  // Nothing in the app could push a record the server had LOST. _writeKey skips any
  // record whose content matches _lastSyncedRecs (it uploaded fine once), and
  // Sync.flushNow only drains the PENDING queue — a lost record is not pending. So
  // after the v1.0.242 sweep deleted invoices from Firestore, the creating device kept
  // them locally, the compare panel said "ค้าง 2", and "อัปโหลดที่ค้าง" did nothing at
  // all while reporting success.
  //
  // Takes the ids from the caller rather than reading the server itself:
  // settings.js checkSyncStatus already reads every document to count them, so it can
  // hand over exactly which ids are missing at no extra read cost — and across the WHOLE
  // collection, not just the archive window.
  async pushRecordsByIds(colName, ids, onProgress) {
    if (!this.ready || !this._db) throw new Error('Sync not ready');
    ids = [...new Set((ids || []).filter(Boolean))];
    if (!ids.length) return { pushed: 0, requested: 0, notFound: 0 };

    const lsKey = Object.keys(this.COLLECTIONS).find(k => this.COLLECTIONS[k] === colName) || ('wt_' + colName);
    let localArr = [];
    try { localArr = JSON.parse(this._localRead(lsKey) || '[]'); } catch {}
    const byId = new Map(localArr.filter(r => r && r.id).map(r => [r.id, r]));

    const recs = ids.map(id => byId.get(id)).filter(Boolean);
    const notFound = ids.length - recs.length;   // asked for, but not on this device
    if (!recs.length) return { pushed: 0, requested: ids.length, notFound };

    // These were classified "already uploaded", so the normal diff would skip them.
    // Drop the stale fingerprint, and clear any tombstone that would suppress the doc
    // once it is back on the server.
    const fpMap = this._lastSyncedRecs[colName] || (this._lastSyncedRecs[colName] = new Map());
    const pushIds = recs.map(r => r.id);
    pushIds.forEach(id => fpMap.delete(id));
    try { this._clearTombstones(colName, pushIds); } catch {}

    const col = this._orgRef().collection(colName);
    let batch = this._db.batch(), ops = 0, pushed = 0;
    const flush = async () => { if (ops) { await batch.commit(); this.countWrite(colName + ':push-missing', ops); batch = this._db.batch(); ops = 0; } };
    for (const r of recs) {
      const { _by, _ts, _byName, ...rec } = r;
      batch.set(col.doc(r.id), {
        ...rec,
        _by: this._deviceId,
        _byName: this._deviceName(),
        _ts: firebase.firestore.FieldValue.serverTimestamp(),
      });
      pushed++;
      if (++ops >= 200) { await flush(); if (onProgress) onProgress({ done: pushed, total: recs.length }); }
    }
    await flush();
    if (onProgress) onProgress({ done: pushed, total: recs.length });

    // Server-confirmed now — record the fingerprint and the id so the listener and the
    // next diff both treat them as present rather than re-sending or dropping them.
    for (const r of recs) {
      const { _by, _ts, _byName, ...rClean } = r;
      fpMap.set(r.id, JSON.stringify(rClean));
    }
    if (!this._serverIds[colName]) this._serverIds[colName] = new Set();
    pushIds.forEach(id => this._serverIds[colName].add(id));
    try { this._saveServerIds(colName); } catch {}

    try {
      if (typeof DB !== 'undefined' && DB.logError) {
        DB.logError('PUSH-MISSING', colName + ': ดันขึ้น server ' + pushed + ' รายการ',
          { collection: colName, ids: pushIds.slice(0, 40), notFound });
      }
    } catch {}
    console.log(`[Sync] pushRecordsByIds ${colName}: requested=${ids.length}, pushed=${pushed}`);
    return { pushed, requested: ids.length, notFound };
  },

  async recoverCollectionMissing(colName, onProgress) {
    if (!this.ready || !this._db) throw new Error('Sync not ready');
    const lsKey = Object.keys(this.COLLECTIONS).find(k => this.COLLECTIONS[k] === colName) || ('wt_' + colName);
    const base  = this._orgRef();

    let localArr = [];
    try { localArr = JSON.parse(this._localRead(lsKey) || '[]'); } catch {}
    const localIds = new Set(localArr.filter(r => r && r.id).map(r => r.id));
    const known    = this._serverIds[colName] || this._loadSavedServerIds(colName) || new Set();
    const missing  = [...known].filter(id => !localIds.has(id));
    if (onProgress) onProgress({ phase: 'plan', missing: missing.length, known: known.size, local: localIds.size });
    if (missing.length === 0) return { added: 0, fetched: 0, missing: 0, known: known.size, localCount: localArr.length };

    const FieldPath = firebase.firestore.FieldPath;
    const stones = this._getTombstones(colName);
    const now    = Date.now();
    const fetched = [];
    let done = 0;
    for (let i = 0; i < missing.length; i += 10) {           // documentId 'in' takes ≤10 ids
      const chunk = missing.slice(i, i + 10);
      try {
        const snap = await base.collection(colName).where(FieldPath.documentId(), 'in', chunk).get();
        snap.docs.forEach(d => {
          if (stones[d.id] && now - stones[d.id] <= this._tombstoneTTL) return;
          const { _by, _ts, ...rec } = d.data();
          fetched.push(rec);
        });
      } catch (e) { console.warn('[Sync] recoverMissing chunk failed:', e.message); }
      done += chunk.length;
      if (onProgress) onProgress({ phase: 'fetch', done, total: missing.length });
    }

    // Merge additively — keep ALL local, add the fetched missing ones.
    const byId = new Map();
    for (const r of localArr) if (r && r.id) byId.set(r.id, r);
    let added = 0;
    for (const r of fetched)  if (r && r.id && !byId.has(r.id)) { byId.set(r.id, r); added++; }
    const merged = [...byId.values()];

    // These ids are server-confirmed → mark them present-at-session-start so the
    // listener doesn't mis-handle them, and seed fingerprints to avoid re-push.
    if (!this._pullIds[colName]) this._pullIds[colName] = new Set();
    if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
    for (const r of fetched) if (r.id) this._pullIds[colName].add(r.id);
    this._savePullIds(colName);
    for (const r of merged) { if (r.id) { const { _by, _ts, ...rc } = r; this._lastSyncedRecs[colName].set(r.id, JSON.stringify(rc)); } }

    this._lsWrite(lsKey, merged);
    if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
    if (onProgress) onProgress({ phase: 'done', added, fetched: fetched.length, missing: missing.length, localCount: merged.length });
    console.log(`[Sync] recoverCollectionMissing ${colName}: missing=${missing.length}, fetched=${fetched.length}, added=${added}, local now=${merged.length}`);
    return { added, fetched: fetched.length, missing: missing.length, known: known.size, localCount: merged.length };
  },

  // ── Force-push ALL local data to Firestore (use after LZString migration) ──
  async pushAll(onProgress) {
    if (!this.ready) throw new Error('Sync not ready');
    const allKeys = [...Object.keys(this.DOCUMENTS), ...Object.keys(this.COLLECTIONS)];
    const total = allKeys.length;
    let pushed = 0, failed = 0, skipped = 0;
    for (let i = 0; i < allKeys.length; i++) {
      const lsKey = allKeys[i];
      if (onProgress) onProgress({ done: i, total, current: lsKey, pushed, failed });
      try {
        const raw = this._localRead(lsKey);
        if (!raw) { skipped++; continue; }
        const val = JSON.parse(raw);
        if (val === null || val === undefined) { skipped++; continue; }
        await this._writeKey(lsKey, val);
        pushed++;
      } catch (e) {
        console.warn('[Sync] pushAll failed for', lsKey, e.message);
        failed++;
      }
    }
    if (onProgress) onProgress({ done: total, total, current: null, pushed, failed });
    console.log(`[Sync] pushAll: pushed=${pushed} skipped=${skipped} failed=${failed}`);
    return { pushed, failed };
  },

  // ── Real-time listeners ────────────────────────────────────────────────────
  _setupListeners() {
    const base     = this._orgRef();
    // Set per-key initial ignore window — only blocks echo for the key being written
    const now = Date.now();
    this._listenersAttachedAt = now;
    this._docSeeded = {};
    this._deletionsSeeded = false;
    for (const key of [...Object.keys(this.DOCUMENTS), ...Object.keys(this.COLLECTIONS)]) {
      this._ignoreUntil[key] = now + this._skipInitialMs;
    }

    // Only block snapshots during the initial page-load window or right after a local write.
    // Note: synchronizeTabs:false means secondary tabs don't use fromCache, so both
    // DOCUMENTS and COLLECTIONS listeners can safely guard on fromCache (see below).
    const shouldSkip = (lsKey) => Date.now() < (this._ignoreUntil[lsKey] || 0);

    // ── Real-time deletions listener ─────────────────────────────────────────
    // When another device deletes a record it writes to data/_deletions. Merge
    // those IDs into the local tombstone store and immediately filter them out
    // of the affected local DOCUMENT arrays so the deletion shows up live
    // (no refresh needed) and is never re-uploaded.
    const unsubDel = this._fsDeletionsRef().onSnapshot((doc) => {
      if (!doc.exists || !doc.data() || !doc.data().d) return;
      const delByName = doc.data().by === this._deviceId ? null : doc.data().byName;
      const affected = this._mergeDeletionsLocal(doc.data().d);
      if (!affected.size) return;
      // Map docName → lsKey so we can rewrite the local array
      const docToLs = {};
      // Skip NO_SYNC keys (wt_activity/wt_logins): legacy deletion tombstones for
      // activity_log/login_log (written by old builds before _recordDocDeletions
      // guarded NO_SYNC) must NOT filter local logs — that wiped all logs after
      // sign-in. Logs are local-only; the deletions machinery never touches them.
      for (const [lsKey, dn] of Object.entries(this.DOCUMENTS)) {
        if (this.NO_SYNC.has(lsKey)) continue;
        docToLs[dn] = lsKey;
      }
      const colToLs = {};
      for (const [lsKey, cn] of Object.entries(this.COLLECTIONS || {})) {
        colToLs[cn] = lsKey;
      }
      let anyChange = false;
      affected.forEach(name => {
        if (colToLs[name]) {
          if (this._applyRemoteColDeletions(name, colToLs[name], delByName, doc.data().ts)) anyChange = true;
          return;
        }
        const lsKey = docToLs[name];
        if (!lsKey) return;
        try {
          const arr = JSON.parse(this._localRead(lsKey) || '[]');
          if (!Array.isArray(arr)) return;
          const filtered = this._filterArrayTombstones(name, arr);
          if (filtered.length !== arr.length) {
            // Toast the records being removed (only for OTHER devices' live deletes, not cold-start catch-up)
            if (delByName && this._deletionsSeeded && this._isFreshRemoteChange(doc.data().ts, this._listenersAttachedAt, 'edit')) {
              const removed = arr.filter(r => r && r.id && !filtered.some(f => f.id === r.id));
              removed.slice(0, 3).forEach(r => this._activityToast({
                typeKey: name, action: 'del', name: this._recordName(name, r), byName: delByName,
              }));
            }
            this._lsWrite(lsKey, filtered);
            if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
            this._lastDocJson[lsKey] = JSON.stringify(filtered);
            this._lastDocIds[name] = new Set(filtered.filter(r => r && r.id).map(r => r.id));
            anyChange = true;
          }
        } catch {}
      });
      this._deletionsSeeded = true;
      if (anyChange) {
        window.dispatchEvent(new CustomEvent('sync:updated'));
        window.dispatchEvent(new CustomEvent('sync:pulled'));
      }
    }, (err) => console.warn('[Sync] deletions listener:', err.code, err.message));
    this._unsubscribers.push(unsubDel);

    // Listen to document keys
    for (const [lsKey, docName] of Object.entries(this.DOCUMENTS)) {
      if (this.NO_SYNC.has(lsKey)) continue; // excluded from sync
      const unsub = base.collection('data').doc(docName)
        .onSnapshot(
          { includeMetadataChanges: true },   // fires on fromCache transitions too
          (doc) => {
            // Track fromCache BEFORE any guards so the banner always reflects reality
            this._emitConnectionState(doc.metadata.fromCache);
            if (shouldSkip(lsKey)) return;
            // Skip if this is a metadata-only event (e.g. pending write confirmed) — no data change
            if (!doc.metadata.hasPendingWrites && doc.metadata.fromCache) return;
            // Skip delayed echo: document was last written by this device
            if (doc.data()?.by === this._deviceId) return;
            if (!doc.exists || doc.data()?.d === undefined) return;

            // Update cached server timestamp so the delta skip in the next _pullAll()
            // stays accurate.  Without this, _lastDocTs holds the ts from the last
            // .get() call — if another device updated the document in the meantime the
            // listener would update localStorage but _lastDocTs would remain stale,
            // causing the next page-load's _pullAll() to incorrectly skip the document.
            const _listenerDocTs = doc.data().ts?.toDate?.()?.getTime?.() ?? 0;
            if (_listenerDocTs > 0) {
              try {
                const _allDocTs = JSON.parse(localStorage.getItem('wt_sync_doc_ts') || '{}');
                _allDocTs[docName] = _listenerDocTs;
                localStorage.setItem('wt_sync_doc_ts', JSON.stringify(_allDocTs));
              } catch {}
            }

            const fsVal = doc.data().d;
            const byName = doc.data().byName;

            if (Array.isArray(fsVal)) {
              // Diff incoming vs current local (BEFORE applying) to show activity
              // toasts: records newly present = add, content-changed = edit.
              let localBefore = [];
              try { localBefore = JSON.parse(this._localRead(lsKey) || '[]'); } catch {}
              const beforeById = new Map((Array.isArray(localBefore) ? localBefore : [])
                .filter(r => r && r.id).map(r => [r.id, JSON.stringify(r)]));

              const before = this._lastDocJson[lsKey];
              const result = this._applyArrayDoc(lsKey, docName, fsVal);
              const after  = JSON.stringify(result);
              const wasSeeded = !!this._docSeeded[docName];
              if (!doc.metadata.fromCache) this._docSeeded[docName] = true;
              if (after !== before) {
                // Emit toasts only for fresh post-seed changes from other devices (cap 3)
                if (wasSeeded && !doc.metadata.fromCache && this._isFreshRemoteChange(doc.data().ts, this._listenersAttachedAt, 'edit')) {
                  const changes = [];
                  for (const r of fsVal) {
                    if (!r || !r.id) continue;
                    const prev = beforeById.get(r.id);
                    if (prev === undefined) changes.push({ action: 'add', rec: r });
                    else if (prev !== JSON.stringify(r)) changes.push({ action: 'edit', rec: r });
                    if (changes.length >= 3) break;
                  }
                  changes.forEach(c => this._activityToast({
                    typeKey: docName, action: c.action,
                    name: this._recordName(docName, c.rec), byName,
                  }));
                }
                this._notifyUpdate(lsKey);
              }
              return;
            }

            // Object document — skip if unchanged, else write.
            const freshDocJson = JSON.stringify(fsVal);
            if (this._lastDocJson[lsKey] === freshDocJson) return;
            this._lastDocJson[lsKey] = freshDocJson;
            this._lsWrite(lsKey, fsVal);
            if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
            this._notifyUpdate(lsKey);
          },
          (err) => console.error('[Sync] Doc listener error:', docName, err.code, err.message)
        );
      this._unsubscribers.push(unsub);
    }

    // Listen to collection keys
    for (const [lsKey, colName] of Object.entries(this.COLLECTIONS)) {
      // ── Delta-cursor listener for invoices/payments (cuts ~2,500 daily reads → ~1–10) ──
      // _pullAll() already holds the 6-month baseline in localStorage (via delta pull +
      // 7-day full backstop). Subscribing onSnapshot to the full 6-month window caused
      // Firestore to re-bill all ~2,500 docs whenever the daily cutoff rolled at midnight
      // or IndexedDB cache reset. Listening ONLY to `_ts > cursor - 1h` receives every
      // real-time add/edit immediately while paying only for docs changed in the last hour.
      // Cross-device deletes propagate via data/_deletions (unsubDel above).
      // Cold/empty fallback: if _dCursor is missing or local cache is empty (e.g. first
      // launch while offline), fall back to the 6-month createdAt window so the device
      // self-populates once online.
      const _delta     = this._loadDeltaState();
      const _dCursor   = (_delta[colName] && _delta[colName].cursor) || 0;
      const _dFull     = (_delta[colName] && _delta[colName].full)   || 0;
      let _localCount  = 0;
      try { const _la = JSON.parse(this._localRead(lsKey) || '[]'); _localCount = Array.isArray(_la) ? _la.length : 0; } catch {}
      const _useDeltaListener = (colName === 'invoices' || colName === 'payments') && _dCursor > 0 && _localCount > 0;
      const _LISTENER_SKEW    = 60 * 60 * 1000;   // 1h overlap for PC clock skew & pull→listener race
      const listenerCutoffISO = (colName === 'invoices' || colName === 'payments')
        ? this._archiveCutoffISO()
        : null;
      const colRef = _useDeltaListener
        ? base.collection(colName).where('_ts', '>', this._toFsTimestamp(Math.max(0, _dCursor - _LISTENER_SKEW)))
        : (listenerCutoffISO
            ? base.collection(colName).where('createdAt', '>=', listenerCutoffISO)
            : base.collection(colName));
      const unsub = colRef
        .onSnapshot(
          { includeMetadataChanges: true },   // fires on fromCache transitions too
          async (snap) => {
          // Track fromCache BEFORE any guards so the banner always reflects reality
          this._emitConnectionState(snap.metadata.fromCache);
          // Does this snapshot contain records we DON'T have locally? If so we are
          // MISSING data (e.g. a device whose list is empty while the server has
          // records). Applying missing records is pure addition (union) — always
          // safe — so we bypass the initial ignore-window and the fromCache guard
          // in that case, otherwise an empty device never populates from the server.
          let _hasMissing = false;
          try {
            const _localIds = new Set(JSON.parse(this._localRead(lsKey) || '[]').filter(r => r && r.id).map(r => r.id));
            _hasMissing = snap.docs.some(d => !_localIds.has(d.id));
          } catch {}
          if (!_hasMissing && shouldSkip(lsKey)) return;
          // Skip if a debounced local write is still pending — local state is
          // authoritative during this window and must not be overwritten by a
          // Firestore snapshot that predates our write (e.g. a snapshot showing
          // a payment as uncancelled that Firestore delivered after the 800 ms
          // _ignoreUntil window but before our debounced batch.commit() landed).
          if (this._pendingWrite[lsKey]) {
            console.log(`[Sync] Listener skip: pending local write for ${lsKey}`);
            return;
          }
          // Skip fromCache snapshots — Firestore IndexedDB cache may be stale or incomplete
          // after a reconnect.  When this fires after the 800 ms _ignoreUntil window, a stale
          // cache can deliver fewer docs than localStorage.  Because _pullIds is fully seeded
          // by _pullAll(), any "missing" IDs don't make it into localOnly and get silently
          // removed — causing the invoice list to briefly go blank until the server snapshot
          // arrives.  _pullAll() already handled the initial IndexedDB read, so skipping
          // fromCache here is safe.  With synchronizeTabs:false, updates from other devices
          // always arrive fromCache:false, so no real-time changes are lost.
          if (!_hasMissing && !snap.metadata.hasPendingWrites && snap.metadata.fromCache) {
            console.log(`[Sync] Col listener skip: fromCache snapshot for ${colName} (stale cache guard)`);
            return;
          }
          // Skip delayed echo: all changed docs were written by this device.
          // The time-based _ignoreUntil window can be too short when Firestore
          // queues a snapshot before our write but delivers it after the window
          // expires — this would restore a just-cancelled/deleted record.
          const docChanges = snap.docChanges();
          if (!snap.metadata.fromCache) {
            if (docChanges.length > 0) {
              this.countRead(colName + ':snapshot', docChanges.length);
            } else if (_useDeltaListener && snap.empty && !this._listenerSeeded[colName]) {
              // Empty initial delta snapshot from server — 1 minimum query read, nothing to merge.
              this.countRead(colName + ':snapshot', 1);
              this._listenerSeeded[colName] = true;
              return;
            }
          }
          if (_useDeltaListener && snap.empty && docChanges.length === 0) return;
          if (docChanges.length > 0 && docChanges.every(c => c.doc.data()?._by === this._deviceId)) {
            if (!snap.metadata.fromCache && !this._listenerSeeded[colName]) this._listenerSeeded[colName] = true;
            return;
          }
          // EXPLICIT removals: ids Firestore reports as type:"removed" were deleted
          // on the server. Remove them locally unconditionally — this is a reliable
          // signal (unlike the pullIds inference below, which fails to recognise a
          // delete when pullIds is missing the id, leaving the record on screen).
          // Only honor removals from a SERVER snapshot — a fromCache snapshot can
          // report spurious removals from a stale/incomplete cache.
          const removedIds = snap.metadata.fromCache ? new Set() : new Set(
            docChanges.filter(c => c.type === 'removed').map(c => c.doc.id)
          );
          // Apply tombstones — prevents snapshots from restoring records
          // that were tombstoned locally (belt-and-suspenders with the main batch)
          const fsArr = this._applyTombstones(colName, snap.docs).map(d => {
            const { _by, _ts, ...rec } = d.data();
            return rec;
          });
          // MERGE: keep any local-only records not yet confirmed by Firestore.
          // The listener fires ~3s after page load; a just-imported invoice may
          // be in localStorage but not yet in this snapshot (push race condition).
          //
          // IMPORTANT: only consider records added AFTER this page loaded (_pullIds).
          // Records that existed at pull time but are now gone from Firestore were
          // DELETED on another device — do NOT push them back (that is what caused
          // deleted payments to keep reappearing).
          let finalArr = fsArr;
          try {
            const raw = this._localRead(lsKey);
            const localArr = JSON.parse(raw || '[]');
            if (Array.isArray(localArr) && localArr.length > 0) {
              const fsIds    = new Set(snap.docs.map(d => d.id));
              const pullIds  = this._pullIds[colName] || new Set();
              const stones   = this._getTombstones(colName);
              const now      = Date.now();
              const localOnly = localArr.filter(r => {
                if (!r.id || fsIds.has(r.id)) return false;
                if (removedIds.has(r.id)) return false;   // explicitly deleted on the server → drop
                if (stones[r.id] && now - stones[r.id] <= this._tombstoneTTL) return false;
                // Records OUTSIDE the archive window will never appear in this date-filtered
                // listener query — their absence is not a deletion signal, always keep them.
                if (listenerCutoffISO && (r.createdAt || '') < listenerCutoffISO) return true;
                // A fromCache snapshot can be stale/incomplete: right after a save,
                // hasPendingWrites bypasses the fromCache skip guard above, and on a
                // flapping connection (the "connecting" badge) the SDK cache may hold
                // only a subset of the server data (observed: 37 of 95 payments).
                // Treating absence-from-cache as "deleted on another device" dropped
                // the other records from local → invoices flipped paid→unpaid on
                // screen instantly after saving. Only a SERVER snapshot
                // (fromCache:false) is authoritative enough for that inference.
                if (snap.metadata.fromCache) return true;
                // DELETION-BY-ABSENCE IS UNSAFE — never infer "deleted on another
                // device" just because an in-window record is missing from THIS
                // snapshot. A date-filtered / merely-incomplete SERVER snapshot omits
                // a few in-window records at a time; the old `return !pullIds.has(r.id)`
                // then dropped them — typically ≤5 per snapshot — eroding local toward 0
                // over many snapshots WITHOUT tripping any guard (each drop is <half so
                // SYNC-LOCAL-DROP stays quiet, and ≤5 so the >5 listener guard passes it
                // as a "legit delete"). Root cause of "invoices vanish after import".
                // Genuine deletes still propagate: removedIds (server type:"removed") and
                // tombstones are handled above, and the dedicated deletions-doc listener
                // covers cross-device deletes. So: KEEP every record absent from the
                // snapshot. The listener is now purely additive (union) for in-window
                // records — it can ADD server records and apply explicit removals, but it
                // can never silently drop local records by inference.
                void pullIds;   // retained for clarity; no longer used for dropping
                return true;
              });
              if (localOnly.length > 0) {
                console.log(`[Sync] Listener merge: keeping ${localOnly.length} new-session ${colName} records (not pushing — next write will sync)`);
                // Do NOT push back here — pushing is what caused records deleted on
                // another device to be restored.  The next DB._set() call (debounced
                // write) will include these records and push them to Firestore naturally.
                finalArr = [...fsArr, ...localOnly];
              }

              // ── Listener mass-drop guard (mirror of the push-side delete guard) ──
              // Field incident: after a PDF import local invoices eroded to 0 with NO
              // SYNC-LOCAL-DROP logged. Cause: a date-filtered / occasionally-incomplete
              // SERVER snapshot omits windowed records that the keep-logic above can't
              // rescue (they're in pullIds, so `!pullIds.has` drops them). Each snapshot
              // trims only a FEW records — never >half — so the >50→<half write probe
              // never fires, yet local erodes toward 0 over many snapshots.
              // Fix: if applying this snapshot would drop more than 5 local records
              // WITHOUT an explicit server "removed" signal, keep them. Genuine multi-
              // deletes (≤5, or any size reported as type:"removed") still propagate —
              // same ≤5 policy the push-side SYNC-DEL-BLOCKED guard already uses.
              if (colName === 'invoices' || colName === 'payments') {
                const finalIds = new Set(finalArr.filter(r => r && r.id).map(r => r.id));
                const dropped  = localArr.filter(r =>
                  r && r.id && !finalIds.has(r.id) && !removedIds.has(r.id) &&
                  !(stones[r.id] && now - stones[r.id] <= this._tombstoneTTL)
                );
                if (dropped.length > 5) {
                  const ver = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
                  try {
                    DB.logError('SYNC-LISTENER-DROP-BLOCKED',
                      `[v${ver}] ${colName}: snapshot would drop ${dropped.length} local recs without a removed-signal — KEPT ` +
                      `(fsArr=${fsArr.length}, local=${localArr.length}, fromCache=${snap.metadata.fromCache})`);
                  } catch {}
                  finalArr = [...finalArr, ...dropped];
                }
              }
            }
          } catch {}
          // Record fingerprints for server-confirmed records (fsArr, not localOnly)
          // so subsequent saves on this PC don't echo remote updates back to Firestore.
          if (!this._lastSyncedRecs) this._lastSyncedRecs = {};
          if (!this._lastSyncedRecs[colName]) this._lastSyncedRecs[colName] = new Map();
          const _lfp = this._lastSyncedRecs[colName];
          for (const r of fsArr) {
            if (!r || !r.id) continue;
            const { _by, _ts, ...rc } = r;
            _lfp.set(r.id, JSON.stringify(rc));
          }
          for (const rid of removedIds) _lfp.delete(rid);
          if (_useDeltaListener && !snap.metadata.fromCache && snap.docs.length > 0) {
            if (!this._serverIds[colName]) this._serverIds[colName] = this._loadSavedServerIds(colName);
            let maxTs = 0;
            for (const d of snap.docs) {
              this._serverIds[colName].add(d.id);
              const dt = typeof this._toMs === 'function' ? this._toMs(d.data()?._ts) : 0;
              if (dt > maxTs) maxTs = dt;
            }
            this._saveServerIds(colName);
            if (maxTs > _dCursor) {
              this._saveDeltaState(colName, { full: _dFull, cursor: maxTs });
            }
          }
          this._lsWrite(lsKey, finalArr);
          if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
          // Suppress the toast on the very first server snapshot after the listener
          // attaches.  Firestore always reports every existing document as type:"added"
          // in docChanges() on the initial delivery — so docChanges().length > 0 is
          // always true even when nothing actually changed.  Only show the toast once
          // the listener is "seeded" (i.e. after the first snapshot has been processed).
          if (!snap.metadata.fromCache) {
            if (!this._listenerSeeded[colName]) {
              this._listenerSeeded[colName] = true; // mark seeded ONLY on first SERVER snapshot
            } else if (snap.docChanges().length > 0) {
              // Activity toasts for fresh changes from OTHER devices (cap 3)
              let shown = 0;
              for (const ch of snap.docChanges()) {
                if (shown >= 3) break;
                const rec = ch.doc.data();
                if (!rec || rec._by === this._deviceId) continue;     // skip our own echo
                if (ch.doc.metadata.hasPendingWrites) continue;
                const action = ch.type === 'added' ? 'add' : ch.type === 'removed' ? 'del' : 'edit';
                if (!this._isFreshRemoteChange(rec._ts, this._listenersAttachedAt, action)) continue;
                this._activityToast({ typeKey: colName, action,
                  name: this._recordName(colName, rec), byName: rec._byName });
                shown++;
              }
              this._notifyUpdate(lsKey);
            }
          }
        },
          (err) => console.error('[Sync] Col listener error:', colName, err.code, err.message)
        );
      this._unsubscribers.push(unsub);
    }
  },

  // ── Offline queue ──────────────────────────────────────────────────────────
  // `reason` = why this couldn't upload now: { kind: 'unload' | 'offline' | 'not-ready' }
  // or an error from _reasonFromError(). Shown by the bar's รายละเอียด panel.
  _enqueue(key, val, reason) {
    const q = this._getQueue();
    const i = q.findIndex(e => e.key === key);
    const prev = i >= 0 ? q[i] : null;
    const now = Date.now();
    let why = reason ? Object.assign({ at: new Date(now).toISOString() }, reason) : (prev ? prev.reason || null : null);
    // "Page closed before upload" says nothing about WHY it hadn't uploaded — keep an
    // earlier real error (e.g. quota) rather than hiding it behind that.
    if (reason && reason.kind === 'unload' && prev && prev.reason && prev.reason.kind === 'error') why = prev.reason;
    let changedIds;
    const _colName = this.COLLECTIONS && this.COLLECTIONS[key];
    if (_colName && Array.isArray(val) && this._lastSyncedRecs && this._lastSyncedRecs[_colName] && this._lastSyncedRecs[_colName].size > 0) {
      // Only narrow to changedIds when there is no legacy (un-narrowed) prev entry.
      if (!prev || Array.isArray(prev.changedIds)) {
        const fpMap = this._lastSyncedRecs[_colName];
        const dirty = new Set(prev && Array.isArray(prev.changedIds) ? prev.changedIds : []);
        for (const r of val) {
          if (!r || !r.id) continue;
          const prevFp = fpMap.get(r.id);
          if (prevFp === undefined) { dirty.add(r.id); continue; }
          const { _by, _ts, ...rc } = r;
          if (JSON.stringify(rc) !== prevFp) dirty.add(r.id);
        }
        changedIds = Array.from(dirty);
      }
    } else if (prev && Array.isArray(prev.changedIds)) {
      changedIds = prev.changedIds;
    }
    const entry = { key, val, ts: now,
      // Re-queuing the same key replaces its entry; keep when it FIRST started waiting,
      // or the panel would say "since 10:15" for data waiting since 09:42.
      since: (prev && (prev.since || prev.ts)) || now,
      reason: why,
      attempts: (prev && prev.attempts) || 0 };
    if (changedIds !== undefined) entry.changedIds = changedIds;
    if (i >= 0) q[i] = entry; else q.push(entry);
    try { localStorage.setItem(this._pendingLsKey, JSON.stringify(q)); } catch {}
    this._badge('pending');
    this._emitUploadState();
    // Register a Background Sync tag so the SW can wake the page (or prompt a
    // background flush) when connectivity resumes — even if the tab is backgrounded.
    // Falls back gracefully: browsers without SyncManager (Safari, Firefox) rely on
    // the existing window online/offline listeners + Firestore's own offline queue.
    if ('serviceWorker' in navigator && 'SyncManager' in window) {
      navigator.serviceWorker.ready
        .then(reg => reg.sync.register('sync-pending-writes'))
        .catch(e => console.warn('[Sync] Background Sync register failed:', e.message));
    }
  },

  _getQueue() {
    try { return JSON.parse(localStorage.getItem(this._pendingLsKey)) || []; } catch { return []; }
  },

  _removeFromQueue(key) {
    try {
      const q = this._getQueue().filter(e => e && e.key !== key);
      if (!q.length) localStorage.removeItem(this._pendingLsKey);
      else localStorage.setItem(this._pendingLsKey, JSON.stringify(q));
    } catch {}
  },

  // Permanent Firestore write failures (e.g. >1 MiB single-document invalid-argument)
  // can never succeed on retry; skip past them in _flushQueue so they never cause
  // head-of-line blocking for other queued keys (wt_invoices, wt_payments, etc.).
  _isPermanentWriteError(e) {
    const code = String((e && e.code) || '').toLowerCase();
    const msg  = String((e && e.message) || e || '');
    return code === 'invalid-argument' || /exceeds the maximum allowed size/i.test(msg);
  },

  // ── Durable explicit-delete queue ─────────────────────────────────────────
  // Persists explicit Firestore doc deletions (e.g. superseded pre-edit invoice
  // pages from invoice-create.html or manual deletes from invoices.html) whenever
  // the client is offline, Sync is not yet ready, or batch.commit() fails.
  // Flushed in _flushQueueNow() BEFORE _pullAll(), on reconnect (_flushQueue()),
  // and on logout/manual retry (flushNow()), preventing stale pre-edit pages from
  // resurrecting after _tombstoneTTL (30 min) expires.
  _getPendingDeletes() {
    try {
      const arr = JSON.parse(localStorage.getItem(this._pendingDeletesKey || 'wt_sync_pending_deletes') || '[]');
      return Array.isArray(arr) ? arr.filter(e => e && e.colName && e.id) : [];
    } catch { return []; }
  },

  _savePendingDeletes(list) {
    const k = this._pendingDeletesKey || 'wt_sync_pending_deletes';
    try {
      if (!list || !list.length) localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(list));
    } catch {}
  },

  enqueueDeletes(colName, ids, meta) {
    const cleanIds = Array.from(new Set((Array.isArray(ids) ? ids : []).filter(Boolean)));
    if (!colName || !cleanIds.length) return 0;
    const list = this._getPendingDeletes();
    const now = Date.now();
    const m = meta || {};
    const incomingReason = m.reason
      ? Object.assign({ at: new Date(now).toISOString() }, m.reason)
      : { kind: this._online ? 'not-ready' : 'offline', at: new Date(now).toISOString() };

    for (const id of cleanIds) {
      const idx = list.findIndex(e => e.colName === colName && e.id === id);
      const prev = idx >= 0 ? list[idx] : null;
      let why = incomingReason;
      if (incomingReason && incomingReason.kind !== 'error' && prev && prev.reason && prev.reason.kind === 'error') {
        why = prev.reason;
      }
      const entry = {
        colName,
        id,
        invoiceNumber: m.invoiceNumber || (prev && prev.invoiceNumber) || '',
        ts: now,
        since: (prev && (prev.since || prev.ts)) || now,
        reason: why,
        attempts: (prev && prev.attempts) || 0,
      };
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
    }

    this._savePendingDeletes(list);
    try { if (typeof this._addTombstones === 'function') this._addTombstones(colName, cleanIds); } catch {}
    try { if (typeof this._badge === 'function') this._badge('pending'); } catch {}
    try { if (typeof this._emitUploadState === 'function') this._emitUploadState(); } catch {}
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof window !== 'undefined' && 'SyncManager' in window) {
      try {
        navigator.serviceWorker.ready
          .then(reg => reg.sync.register('sync-pending-writes'))
          .catch(e => console.warn('[Sync] Background Sync register failed:', e.message));
      } catch {}
    }
    return list.length;
  },

  async _flushPendingDeletes() {
    const initial = this._getPendingDeletes();
    if (!initial.length) return { flushed: 0, remaining: 0 };
    if (!this._online || !this._db) return { flushed: 0, remaining: initial.length };
    if (this._flushingDeletes) return { flushed: 0, remaining: initial.length, busy: true };

    this._flushingDeletes = true;
    try { if (typeof this._emitUploadState === 'function') this._emitUploadState(); } catch {}

    let flushed = 0;
    try {
      const byCol = new Map();
      for (const item of initial) {
        if (!byCol.has(item.colName)) byCol.set(item.colName, []);
        byCol.get(item.colName).push(item);
      }

      const CHUNK = 200;
      for (const [colName, entries] of byCol.entries()) {
        const allColIds = entries.map(e => e.id);
        // Refresh tombstones before deleting so even if _tombstoneTTL expired while
        // offline, the docs stay suppressed across _pullAll() and other devices.
        try { if (typeof this._addTombstones === 'function') this._addTombstones(colName, allColIds); } catch {}

        const col = this._orgRef().collection(colName);
        for (let i = 0; i < entries.length; i += CHUNK) {
          const chunk = entries.slice(i, i + CHUNK);
          const chunkIds = chunk.map(e => e.id);
          const batch = this._db.batch();
          chunkIds.forEach(id => batch.delete(col.doc(id)));
          try {
            await batch.commit();
            flushed += chunkIds.length;

            // Remove committed IDs from persisted queue immediately so a later chunk
            // failure never re-queues already-deleted docs.
            const doneSet = new Set(chunkIds);
            const cur = this._getPendingDeletes().filter(e => !(e.colName === colName && doneSet.has(e.id)));
            this._savePendingDeletes(cur);

            // Keep local sync metadata aligned with server deletions.
            if (this._serverIds && this._serverIds[colName]) {
              chunkIds.forEach(id => this._serverIds[colName].delete(id));
              if (typeof this._saveServerIds === 'function') this._saveServerIds(colName);
            }
            if (this._lastSyncedRecs && this._lastSyncedRecs[colName]) {
              chunkIds.forEach(id => this._lastSyncedRecs[colName].delete(id));
            }
            if (typeof this.countWrite === 'function') {
              this.countWrite(colName + ':edit-delete', chunkIds.length);
            }
          } catch (e) {
            console.warn('[Sync] pending delete flush error:', colName, e && e.message ? e.message : e);
            const why = typeof this._reasonFromError === 'function'
              ? this._reasonFromError(e)
              : { kind: 'error', code: String((e && e.code) || ''), message: String((e && e.message) || e || ''), at: new Date(Date.now()).toISOString() };
            const failedIds = new Set(entries.slice(i).map(x => x.id));
            const cur = this._getPendingDeletes().map(item => {
              if (item.colName === colName && failedIds.has(item.id)) {
                return Object.assign({}, item, { reason: why, attempts: (item.attempts || 0) + 1 });
              }
              return item;
            });
            this._savePendingDeletes(cur);
            try {
              if (typeof DB !== 'undefined' && DB.logError) {
                DB.logError('SYNC-DELETE-FLUSH-FAIL',
                  '[' + ((typeof APP_VERSION !== 'undefined' && APP_VERSION.version) || '?') + '] ' + colName + ': ' + ((e && e.code) || '') + ' ' + ((e && e.message) || e),
                  { colName, ids: Array.from(failedIds) });
              }
            } catch {}
            return { flushed, remaining: cur.length, error: e };
          }
        }
      }
      return { flushed, remaining: this._getPendingDeletes().length };
    } finally {
      this._flushingDeletes = false;
      try { if (typeof this._emitUploadState === 'function') this._emitUploadState(); } catch {}
    }
  },

  // ── Pending-upload details (the blue bar's รายละเอียด button, v1.0.231) ──────────
  // Users saw "ค้างอัปโหลด N รายการ" with no way to learn what was waiting or why. Every
  // queued entry now carries its reason; these helpers explain it in Thai and offer a
  // retry. Errors from Firebase are HTML-escaped before display.
  _reasonFromError(e) {
    return { kind: 'error',
      code: String((e && e.code) || '').slice(0, 80),
      message: String((e && e.message) || e || '').slice(0, 300),
      // Date.now(), as in _enqueue — one clock, so reasons order correctly against each
      // other (and a test that pins Date.now pins this too; `new Date()` ignores it).
      at: new Date(Date.now()).toISOString() };
  },

  // A retry of the queue failed: record it on that entry (the queue is otherwise left
  // exactly as it was, so the data still uploads later).
  _noteQueueFailure(key, e) {
    try {
      const q = this._getQueue();
      const it = q.find(x => x && x.key === key);
      if (!it) return;
      it.reason = this._reasonFromError(e);
      it.attempts = (it.attempts || 0) + 1;
      localStorage.setItem(this._pendingLsKey, JSON.stringify(q));
    } catch {}
  },

  _escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },

  _UPLOAD_KEY_NAMES: {
    wt_invoices: 'ใบกำกับ', wt_payments: 'การชำระเงิน', wt_settings: 'ตั้งค่า', wt_pricing: 'ราคาสินค้า',
    wt_transfer_accounts: 'บัญชีรับโอน', wt_returns: 'รายการคืน', wt_versions: 'บันทึกเวอร์ชัน',
    wt_pay_methods: 'วิธีชำระเงิน', wt_cap_colors: 'สีฝาขวด', wt_cap_receipts: 'รับฝาขวด',
    wt_cap_deductions: 'ตัดฝาขวด', wt_price_history: 'ประวัติราคา', wt_inv_counter: 'เลขที่ใบกำกับ',
    wt_pending_deletes: 'เก็บกวาดหน้าเก่าใบกำกับ',
  },
  _uploadKeyName(k) { return this._UPLOAD_KEY_NAMES[k] || String(k || '').replace(/^wt_/, ''); },

  _fmtTime(ms, now) {
    const d = new Date(ms);
    if (!ms || isNaN(d.getTime())) return '-';
    let t;
    try { t = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }); } catch { t = d.toTimeString().slice(0, 5); }
    const sameDay = new Date(now || Date.now()).toDateString() === d.toDateString();
    const datePart = sameDay ? '' : ((typeof Utils !== 'undefined' && Utils.formatDateTH) ? Utils.formatDateTH(d.toISOString()) + ' ' : '');
    return datePart + t + ' น.';
  },

  // Firestore's free daily quota resets at midnight Pacific time. Worked out from the
  // zone rather than hard-coded, so it follows daylight saving (≈14:00 Thai in summer,
  // ≈15:00 in winter). Returns epoch ms, or null if the zone isn't available.
  _quotaResetAt(nowMs) {
    try {
      const now = new Date(nowMs);
      const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const p = {};
      f.formatToParts(now).forEach(x => { p[x.type] = x.value; });
      const wallAsUtc = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
      const offset = wallAsUtc - Math.floor(now.getTime() / 1000) * 1000;   // LA − UTC, e.g. −7 h
      return Date.UTC(+p.year, +p.month - 1, +p.day + 1, 0, 0, 0) - offset;
    } catch { return null; }
  },

  // Returns HTML (static text plus escaped error details).
  _describeReason(r, ctx) {
    const c = ctx || {};
    const esc = s => this._escHtml(s);
    if (!r) return 'ไม่มีข้อมูลสาเหตุ (บันทึกไว้ก่อนเวอร์ชันนี้) — จะลองอัปโหลดใหม่เอง';
    if (r.kind === 'unload') return 'ปิดหรือรีเฟรชหน้าก่อนอัปโหลดเสร็จ — จะอัปโหลดเองเมื่อเปิดหน้าถัดไป';
    if (r.kind === 'offline') return 'เครื่องนี้ออฟไลน์ — จะอัปโหลดเองเมื่อต่อเน็ตได้';
    if (r.kind === 'not-ready') {
      return 'ยังเชื่อมต่อ Firebase ไม่สำเร็จ' + (c.initError ? ': <code>' + esc(c.initError) + '</code>' : ' (กำลังเชื่อมต่อ…)') +
             ' — จะอัปโหลดเองเมื่อเชื่อมต่อได้';
    }
    const code = String(r.code || '').replace(/^firestore\//, '').toLowerCase();
    const msg  = String(r.message || '');
    if (code === 'resource-exhausted' || /quota/i.test(msg)) {
      return 'Firestore ปฏิเสธการเขียน: <code>resource-exhausted</code> — โควต้าฟรีของวันนี้หมด' +
             (c.quotaTime ? ' จะกลับมาประมาณ ' + esc(c.quotaTime) + ' น.' : '') + ' แล้วอัปโหลดเอง';
    }
    if (code === 'permission-denied') return 'Firestore ไม่อนุญาตให้เขียน: <code>permission-denied</code> — แจ้งผู้ดูแลระบบ (ตั้งค่า → Troubleshoot)';
    if (code === 'unauthenticated') return 'ยังไม่ได้เข้าสู่ระบบ Firebase: <code>unauthenticated</code> — ลองออกจากระบบแล้วเข้าใหม่';
    if (code === 'unavailable' || code === 'deadline-exceeded' || /network|offline|timeout/i.test(msg)) {
      return 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้' + (code ? ' (<code>' + esc(code) + '</code>)' : '') + ' — เน็ตหลุดหรือช้า จะลองใหม่เอง';
    }
    if (code === 'invalid-argument' && /size|payload|exceed|too large/i.test(msg)) {
      return 'ข้อมูลใหญ่เกินกว่าที่ Firestore รับได้ในครั้งเดียว (<code>invalid-argument</code>) — แจ้งผู้ดูแลระบบ';
    }
    return 'อัปโหลดไม่สำเร็จ: <code>' + esc(code || msg.slice(0, 140) || 'unknown') + '</code> — จะลองใหม่เอง';
  },

  // The one-line "สาเหตุ" for the panel: the CURRENT blocker first (offline, not
  // connected), then the newest recorded error, then "server not acknowledging".
  _uploadHeadline(ctx) {
    let initError = '';
    try { const le = JSON.parse(localStorage.getItem('wt_sync_last_error') || 'null'); initError = (le && le.msg) || ''; } catch {}
    let quotaTime = '';
    try { const at = this._quotaResetAt(Date.now()); if (at) quotaTime = new Date(at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }); } catch {}
    const c = { initError, quotaTime };
    if (!this._online) return this._describeReason({ kind: 'offline' }, c);
    if (!this.ready)   return this._describeReason({ kind: 'not-ready' }, c);
    const when = e => (e.reason && Date.parse(e.reason.at)) || e.ts || 0;
    // A real Firebase error explains far more than "page closed" or "was offline", so the
    // newest ERROR wins even when a page-close entry is newer (seen live: quota error on
    // invoices hidden behind a later page-close on payments).
    const isErr = e => (e.reason && e.reason.kind === 'error') ? 1 : 0;
    const withReason = this._getQueue().concat(this._extraPending()).filter(e => e && e.reason)
      .sort((a, b) => (isErr(b) - isErr(a)) || (when(b) - when(a)));
    if (withReason.length) return this._describeReason(withReason[0].reason, c);
    if (ctx && ctx.stuck) return 'ส่งแล้วแต่เซิร์ฟเวอร์ไม่ยืนยันเกิน 12 วินาที — มักเกิดจากโควต้าหมดหรือเน็ตช้า · จะอัปโหลดเองเมื่อพร้อม';
    return this._describeReason(null, c);
  },

  // One row per waiting data type: queued entries first, then writes still in flight.
  _uploadInfoRows(now) {
    const rows = [], seen = new Set();
    for (const e of this._getQueue().concat(this._extraPending())) {
      if (!e || !e.key) continue;
      seen.add(e.key);
      const r = e.reason || null;
      let detail = 'ค้างตั้งแต่ ' + this._fmtTime(e.since || e.ts, now);
      if (r && r.kind === 'error')          detail += ' · ลองล่าสุด ' + this._fmtTime(Date.parse(r.at), now) + ' ไม่สำเร็จ';
      else if (r && r.kind === 'unload')    detail += ' · ปิดหน้าก่อนอัปโหลดเสร็จ';
      else if (r && r.kind === 'offline')   detail += ' · ออฟไลน์ขณะบันทึก';
      else if (r && r.kind === 'not-ready') detail += ' · ยังไม่ได้เชื่อมต่อ';
      const name = this._uploadKeyName(e.key) + (e.count ? ' (' + e.count + ' รายการ)' : '');
      rows.push({ key: e.key, name, detail });
    }
    const inFlight = Object.keys(this._pendingWrite || {}).filter(k => this._pendingWrite[k])
      .concat(Object.keys(this._docDebounce || {}).filter(k => this._docDebounce[k] != null));
    for (const k of inFlight) {
      if (seen.has(k)) continue;
      seen.add(k);
      const secs = this._activeSince ? Math.max(0, Math.round((now - this._activeSince) / 1000)) : 0;
      rows.push({ key: k, name: this._uploadKeyName(k), detail: 'กำลังส่ง · รอยืนยันมา ' + secs + ' วินาที' });
    }
    return rows;
  },

  _renderUploadInfo(show, ctx) {
    let el = document.getElementById('wtUploadInfo');
    if (!show || !this._uploadInfoOpen) { if (el) el.style.display = 'none'; return; }
    if (!el) {
      if (!document.body) return;
      el = document.createElement('div');
      el.id = 'wtUploadInfo';
      el.style.cssText = 'position:fixed;right:12px;z-index:999;width:min(560px,calc(100vw - 24px));max-height:65vh;overflow:auto;' +
        'background:var(--bs-body-bg,#fff);color:var(--bs-body-color,#212529);border:1px solid var(--bs-border-color,#dee2e6);' +
        'border-radius:12px;padding:12px 14px;box-shadow:0 6px 18px rgba(0,0,0,.15);font-family:Sarabun,sans-serif;font-size:14px';
      document.body.appendChild(el);
    }
    const bar = document.getElementById('wtUploadBar');
    el.style.top = ((bar && bar.getBoundingClientRect ? bar.getBoundingClientRect().bottom : 100) + 4) + 'px';
    const esc = s => this._escHtml(s);
    const rows = this._uploadInfoRows(Date.now());
    const m = this._retryMsg;
    const msgHtml = m
      ? '<span class="' + (m.state === 'ok' ? 'text-success' : m.state === 'bad' ? 'text-danger' : 'text-muted') + '">' + m.text + '</span>'
      : (!this._online ? '<span class="text-muted">ต่ออินเทอร์เน็ตก่อน แล้วจะอัปโหลดเอง</span>' : '');
    const canRetry = this._online && !this._retrying;
    el.innerHTML =
      '<div class="small text-muted mb-1">สาเหตุ</div>' +
      '<div class="alert alert-warning py-2 px-2 small mb-2">' + this._uploadHeadline(ctx || {}) + '</div>' +
      '<div class="small text-muted mb-1">ข้อมูลที่รออัปโหลด</div>' +
      (rows.length
        ? '<table class="table table-sm small mb-2"><tbody>' + rows.map(r =>
            '<tr><td>' + esc(r.name) + '</td><td class="text-end text-muted">' + esc(r.detail) + '</td></tr>').join('') + '</tbody></table>'
        : '<div class="small text-muted mb-2">—</div>') +
      '<div class="small text-muted mb-1">ข้อมูลปลอดภัยไหม</div>' +
      '<div class="alert alert-success py-2 px-2 small mb-2">ข้อมูลบันทึกในเครื่องนี้แล้ว ไม่หาย และจะอัปโหลดเองเมื่อพร้อม · ' +
        '<strong>ห้ามล้างข้อมูลเบราว์เซอร์/แคช</strong> ของเครื่องนี้จนกว่าจะอัปโหลดครบ</div>' +
      '<div class="d-flex align-items-center gap-2 flex-wrap">' +
        '<button type="button" class="btn btn-sm btn-primary" id="wtUploadRetryBtn"' + (canRetry ? '' : ' disabled') + '>' +
          (this._retrying ? '<span class="spinner-border spinner-border-sm me-1"></span>' : '<i class="bi bi-arrow-repeat me-1"></i>') +
          'ลองอัปโหลดอีกครั้ง</button>' +
        '<span class="small">' + msgHtml + '</span>' +
      '</div>';
    el.style.display = 'block';
    const b = el.querySelector('#wtUploadRetryBtn');
    if (b) b.onclick = () => this.retryPendingUploads();
  },

  // "ลองอัปโหลดอีกครั้ง". Reuses flushNow() — the same routine Settings' อัปโหลดที่ค้าง
  // and logout use — then reports success or the new reason. Guarded against a
  // double-click; does nothing useful offline or before sync is connected, and says so.
  async retryPendingUploads() {
    if (this._retrying) return;
    this._retrying = true;
    this._retryMsg = { state: 'busy', text: 'กำลังลองอัปโหลด…' };
    this._emitUploadState();
    try {
      if (!this._online) { this._retryMsg = { state: 'bad', text: 'เครื่องนี้ออฟไลน์ — ต่ออินเทอร์เน็ตก่อน แล้วจะอัปโหลดเอง' }; return; }
      if (!this.ready)   { this._retryMsg = { state: 'bad', text: 'ยังเชื่อมต่อ Firebase ไม่ได้ — ลองออกจากระบบแล้วเข้าใหม่ หรือแจ้งผู้ดูแลระบบ' }; return; }
      await this.flushNow();
      if (window.PricingSync && typeof PricingSync._flushPending === 'function') {
        try { await Promise.race([PricingSync._flushPending(), new Promise(r => setTimeout(r, 8000))]); } catch {}
      }
      if (window.PriceHistorySync && typeof PriceHistorySync.flushPending === 'function') {
        try { await Promise.race([PriceHistorySync.flushPending(), new Promise(r => setTimeout(r, 8000))]); } catch {}
      }
      if (!this._getQueue().length && !this._extraPending().length && !this._uploadActiveCount()) {
        this._retryMsg = { state: 'ok', text: 'อัปโหลดสำเร็จ ✓ — ข้อมูลครบแล้ว' };
      } else {
        this._retryMsg = { state: 'bad', text: 'ยังไม่สำเร็จ — ' + this._uploadHeadline({}) };
      }
    } catch (e) {
      this._retryMsg = { state: 'bad', text: 'ยังไม่สำเร็จ — ' + this._describeReason(this._reasonFromError(e), {}) };
    } finally {
      this._retrying = false;
      this._emitUploadState();
    }
  },

  // Flush queue without requiring this.ready — used during init before ready is set
  async _flushQueueNow() {
    if (!this._online) return;
    if (typeof this._flushPendingDeletes === 'function') {
      await this._flushPendingDeletes();
    }
    const q = this._getQueue();
    if (!q.length) return;
    const dropKey = (k) => {
      if (typeof this._removeFromQueue === 'function') return this._removeFromQueue(k);
      try {
        const rest = this._getQueue().filter(e => e && e.key !== k);
        if (!rest.length) localStorage.removeItem(this._pendingLsKey);
        else localStorage.setItem(this._pendingLsKey, JSON.stringify(rest));
      } catch {}
    };
    const isPerm = (err) => typeof this._isPermanentWriteError === 'function'
      ? this._isPermanentWriteError(err)
      : (String((err && err.code) || '').toLowerCase() === 'invalid-argument' || /exceeds the maximum allowed size/i.test(String((err && err.message) || err || '')));
    console.log(`[Sync] Pre-flush: ${q.length} queued writes`);
    for (const { key, val, changedIds } of q) {
      // Purge keys moved off Firestore (e.g. legacy wt_price_history stuck >1 MiB)
      if (this.NO_SYNC && this.NO_SYNC.has(key)) {
        if (key === 'wt_price_history' && window.PriceHistorySync && typeof PriceHistorySync.enqueue === 'function' && Array.isArray(val) && val.length) {
          try { PriceHistorySync.enqueue(val); } catch {}
        }
        dropKey(key);
        continue;
      }
      // Pre-flush runs BEFORE _pullAll() when _lastSyncedRecs is empty. If the queued
      // entry recorded exact changedIds, seed fingerprints for all OTHER records in val
      // so _writeKey() writes only the dirty record(s) instead of all ~2,000+ docs.
      const _preCol = this.COLLECTIONS && this.COLLECTIONS[key];
      if (_preCol && Array.isArray(val) && Array.isArray(changedIds) &&
          (!this._lastSyncedRecs || !this._lastSyncedRecs[_preCol] || this._lastSyncedRecs[_preCol].size === 0)) {
        if (typeof this._seedRecFingerprints === 'function') {
          this._seedRecFingerprints(_preCol, val, null, changedIds);
        }
      }
      try {
        await this._writeKey(key, val);
        // After a successful Firestore write, bring local cache in sync with
        // what was just pushed.  Without this, _pullAll()'s merge logic reads
        // the stale pre-flush cache, sees the deleted record as "local-only",
        // and merges it back into the Firestore document — undoing the delete.
        this._lsWrite(key, val);
        dropKey(key);
      } catch (e) {
        console.warn('[Sync] pre-flush error:', key, e.message);
        this._noteQueueFailure(key, e);
        if (isPerm(e)) continue;
        return; // stop on transient error; already-succeeded keys were removed
      }
    }
    this._emitUploadState();
    console.log('[Sync] Pre-flush done ✓');
  },

  async _flushQueue() {
    if (!this.ready || !this._online) return;
    let flushedDeletes = false;
    if (typeof this._flushPendingDeletes === 'function') {
      const delRes = await this._flushPendingDeletes();
      if (delRes && delRes.flushed > 0) flushedDeletes = true;
    }
    const q = this._getQueue();
    if (!q.length) {
      if (flushedDeletes && !(typeof this._getPendingDeletes === 'function' && this._getPendingDeletes().length)) {
        this._badge('online');
        this._emitUploadState();
      }
      return;
    }
    const dropKey = (k) => {
      if (typeof this._removeFromQueue === 'function') return this._removeFromQueue(k);
      try {
        const rest = this._getQueue().filter(e => e && e.key !== k);
        if (!rest.length) localStorage.removeItem(this._pendingLsKey);
        else localStorage.setItem(this._pendingLsKey, JSON.stringify(rest));
      } catch {}
    };
    const isPerm = (err) => typeof this._isPermanentWriteError === 'function'
      ? this._isPermanentWriteError(err)
      : (String((err && err.code) || '').toLowerCase() === 'invalid-argument' || /exceeds the maximum allowed size/i.test(String((err && err.message) || err || '')));
    console.log(`[Sync] Flushing ${q.length} queued writes`);
    let hadFailure = false;
    for (const { key, val } of q) {
      if (this.NO_SYNC && this.NO_SYNC.has(key)) {
        if (key === 'wt_price_history' && window.PriceHistorySync && typeof PriceHistorySync.enqueue === 'function' && Array.isArray(val) && val.length) {
          try { PriceHistorySync.enqueue(val); } catch {}
        }
        dropKey(key);
        continue;
      }
      try {
        await this._writeKey(key, val);
        dropKey(key);
      } catch (e) {
        hadFailure = true;
        console.warn('[Sync] flush error:', key, e.message);
        this._noteQueueFailure(key, e);
        this._emitUploadState();
        try { if (typeof DB!=='undefined'&&DB.logError) DB.logError('SYNC-FLUSH-FAIL', '['+((typeof APP_VERSION!=='undefined'&&APP_VERSION.version)||'?')+'] '+key+': '+(e.code||'')+' '+(e.message||e)); } catch(_e){}
        if (isPerm(e)) continue;
        return; // stop on transient error; already-succeeded keys were removed
      }
    }
    const hasExtra = typeof this._extraPending === 'function' && this._extraPending().length > 0;
    if (!hadFailure && !this._getQueue().length && !hasExtra) {
      this._badge('online');
    }
    this._emitUploadState();
    if (!hadFailure) console.log('[Sync] Queue flushed ✓');
  },

  // Force every pending debounced write to commit NOW and wait for it, then drain
  // the offline queue. Called by Auth.logout() so a just-recorded payment can't be
  // lost when the next login does a fresh full pull. Time-boxed so it never hangs
  // logout — anything not committed in time is enqueued (and flushed next login).
  async flushNow() {
    const writes = [];
    const grab = (key) => (typeof DB !== 'undefined' && DB._cache[key] !== undefined) ? DB._cache[key] : null;
    for (const key of Object.keys(this._pushDebounce)) {
      if (this._pushDebounce[key] != null) {
        clearTimeout(this._pushDebounce[key]); this._pushDebounce[key] = null;
        const fresh = grab(key);
        if (fresh != null) {
          this._pendingWrite[key] = true;
          writes.push(this._writeKey(key, fresh)
            .then(() => { this._pendingWrite[key] = false; })
            .catch(e => { this._pendingWrite[key] = false; this._enqueue(key, fresh, this._reasonFromError(e)); }));
        }
      }
    }
    for (const key of Object.keys(this._docDebounce)) {
      if (this._docDebounce[key] != null) {
        clearTimeout(this._docDebounce[key]); this._docDebounce[key] = null;
        const fresh = grab(key);
        if (fresh != null) writes.push(this._writeKey(key, fresh).catch(e => this._enqueue(key, fresh, this._reasonFromError(e))));
      }
    }
    this._emitUploadState();
    const timeout = (ms) => new Promise(r => setTimeout(r, ms));
    try { await Promise.race([Promise.all(writes), timeout(8000)]); } catch {}
    try { if (this.ready && this._online) await Promise.race([this._flushQueue(), timeout(5000)]); } catch {}
    try { if (this.ready && this._online && typeof this._flushPendingDeletes === 'function') await Promise.race([this._flushPendingDeletes(), timeout(5000)]); } catch {}
    // price changes live in their own durable queue (pricing-grouped-sync.js)
    try { if (window.PricingSync && PricingSync._flushPending) await Promise.race([PricingSync._flushPending(), timeout(5000)]); } catch {}
    // price history syncs to Cloudflare D1 (price-history-sync.js)
    try { if (window.PriceHistorySync && PriceHistorySync.flushPending) await Promise.race([PriceHistorySync.flushPending(), timeout(5000)]); } catch {}
    if (typeof this._flushWstatsNow === 'function') this._flushWstatsNow();
    if (typeof this._flushRstatsNow === 'function') this._flushRstatsNow();
    this._emitUploadState();
  },

  // ── Helpers ────────────────────────────────────────────────────────────────
  _orgRef() {
    return this._db.collection('orgs').doc(this._orgId);
  },

  // Stable archive cutoff for the invoices/payments date-filtered query — rounded
  // down to the start of the current UTC day so the where() bound stays IDENTICAL
  // across every page load within the same day. Date.now() shifts by milliseconds
  // on every navigation; a moving bound makes Firestore treat _setupListeners()'s
  // onSnapshot as a brand-new query target every single page load (no resume-token
  // reuse), forcing a full re-read of the entire ~6-month window from the server
  // EVERY navigation — not just once per session. A handful of page loads while
  // recording a few payments could exhaust the whole daily read quota this way.
  // Convert epoch ms to a Firestore Timestamp (or Date fallback in test mocks) so
  // range queries on `_ts` match documents written with FieldValue.serverTimestamp().
  _toFsTimestamp(ms) {
    const safeMs = Math.max(0, Number(ms) || 0);
    try {
      if (typeof firebase !== 'undefined' && firebase.firestore &&
          firebase.firestore.Timestamp && typeof firebase.firestore.Timestamp.fromMillis === 'function') {
        return firebase.firestore.Timestamp.fromMillis(safeMs);
      }
    } catch {}
    return new Date(safeMs);
  },

  _archiveCutoffISO() {
    const d = new Date(Date.now() - this.ARCHIVE_MONTHS * 30.44 * 24 * 3600 * 1000);
    d.setUTCDate(1);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  },

  // Check which of the given invoice numbers genuinely exist in Firestore —
  // an UNFILTERED query, so it also finds invoices outside the local
  // ARCHIVE_MONTHS window. Local-only "orphan payment" checks (payments
  // whose invoiceNumber isn't in DB.getInvoices()) produce false positives
  // for any payment referencing an invoice older than ARCHIVE_MONTHS, since
  // that invoice was simply never pulled into the local cache — not deleted.
  // Confirmed live: 175 payments (~฿1.8M) were about to be bulk-deleted by
  // Settings/Troubleshoot's orphan-payment cleanup before this check caught
  // that all 162 referenced invoice numbers still existed server-side, just
  // past the 6-month window (January invoices, checked in August).
  // Returns a Set of the numbers confirmed to exist, or null if it couldn't
  // verify (offline/not ready) — callers must treat null as "unknown", never
  // as "confirmed deleted".
  async verifyInvoiceNumbersExist(nums) {
    if (!nums || !nums.length) return new Set();
    if (!this.ready || !this._db) return null;
    const found = new Set();
    const col = this._orgRef().collection('invoices');
    for (let i = 0; i < nums.length; i += 10) {
      const chunk = nums.slice(i, i + 10);
      try {
        const snap = await col.where('invoiceNumber', 'in', chunk).get();
        snap.docs.forEach(d => { const n = d.data().invoiceNumber; if (n) found.add(n); });
      } catch (e) {
        console.warn('[Sync] verifyInvoiceNumbersExist chunk failed:', e.message);
      }
    }
    return found;
  },

  // Who already owns this invoice number ON THE SERVER?
  //
  // An invoice number must identify exactly one invoice, but four numbers in production
  // ended up shared by two different customers (180669-209, 300669-209, 270369-203,
  // 280169-206). Every one of them came from the PDF import path, which DID already guard
  // uniqueness — via DB.getInvoicesByNumber() — but that reads LOCAL data only. Local
  // holds just the last ARCHIVE_MONTHS and can be cold, so the other customer's invoice
  // simply wasn't there and the guard passed. Two identical ทรัพย์มณี copies got in the
  // same way: the second import couldn't see the first either. A local check cannot fix
  // this; only the server knows.
  //
  // Returns an array of { id, customerId, totalAmount, createdAt } for every server
  // record carrying this number, or null if it could NOT be checked (offline / not
  // ready). Same contract as verifyInvoiceNumbersExist(): null means UNKNOWN — never
  // treat it as "no conflict", and never let it block an offline save.
  async invoiceNumberOwners(invoiceNumber) {
    if (!invoiceNumber) return [];
    if (!this.ready || !this._db) return null;
    try {
      const snap = await this._orgRef().collection('invoices')
        .where('invoiceNumber', '==', invoiceNumber).get();
      return snap.docs.map(d => {
        const v = d.data() || {};
        return { id: d.id, customerId: v.customerId || '', totalAmount: v.totalAmount, createdAt: v.createdAt };
      });
    } catch (e) {
      console.warn('[Sync] invoiceNumberOwners failed:', e.message);
      return null;   // unknown, NOT "free"
    }
  },

  // Full server-side detail for one invoice number, for the Settings lookup tool.
  // Deliberately has NO .where('createdAt') clause, unlike _pullAll / the listener /
  // loadArchive — that is the whole point: it can see docs those date-ranged queries
  // cannot (a doc missing or holding a malformed createdAt is silently excluded from a
  // range query by Firestore, making it invisible on every device while still occupying
  // the number). Also returns `_by` (which DEVICE last wrote the doc) and `_ts` (when),
  // which is what distinguishes "my delete never landed" from "another device re-uploaded
  // it after I deleted it" — the two causes are indistinguishable from local state alone.
  // One indexed equality query, so it is cheap enough to run on demand.
  async invoiceNumberServerDetail(invoiceNumber) {
    if (!invoiceNumber) return [];
    if (!this.ready || !this._db) return null;      // unknown, NOT "empty"
    const snap = await this._orgRef().collection('invoices')
      .where('invoiceNumber', '==', invoiceNumber).get();
    return snap.docs.map(d => {
      const v = d.data() || {};
      const { _by, _ts, ...rec } = v;
      return { id: d.id, by: _by || '', ts: _ts || 0, rec };
    });
  },

  // Copy the server's docs for one invoice number into LOCAL storage only — never writes
  // to Firestore. Safe to run whatever the underlying cause is: it can only add records
  // this device is missing. Clears any tombstone on those ids first, otherwise a tombstone
  // written by the delete that caused this would filter them straight back out again, and
  // registers the ids in _serverIds/_pullIds so _writeKey's deletion inference doesn't
  // immediately read them as "locally deleted" and remove them from the server.
  async pullInvoiceNumberToLocal(invoiceNumber) {
    const docs = await this.invoiceNumberServerDetail(invoiceNumber);
    if (docs === null) throw new Error('ยังไม่ได้เชื่อมต่อเซิร์ฟเวอร์');
    if (!docs.length) return { added: 0, already: 0 };

    const lsKey = 'wt_invoices';
    const local = JSON.parse(this._localRead(lsKey) || '[]');
    const have  = new Set(local.filter(r => r.id).map(r => r.id));
    const missing = docs.filter(d => !have.has(d.id));
    if (!missing.length) return { added: 0, already: docs.length };

    this._clearTombstones('invoices', missing.map(d => d.id));
    if (!this._serverIds.invoices) this._serverIds.invoices = new Set();
    if (!this._pullIds.invoices)   this._pullIds.invoices   = new Set();
    missing.forEach(d => { this._serverIds.invoices.add(d.id); this._pullIds.invoices.add(d.id); });
    this._saveServerIds('invoices');
    this._savePullIds('invoices');

    const merged = [...local, ...missing.map(d => d.rec)];
    this._lsWrite(lsKey, merged);
    if (typeof DB !== 'undefined') DB.invalidate(lsKey);
    // Keep the write-path fingerprint in step so the next save doesn't re-push these.
    if (!this._lastSyncedRecs.invoices) this._lastSyncedRecs.invoices = new Map();
    missing.forEach(d => this._lastSyncedRecs.invoices.set(d.id, JSON.stringify(d.rec)));
    return { added: missing.length, already: docs.length - missing.length };
  },

  // Delete specific invoice docs from Firestore by id, tombstoning first so the deletion
  // propagates to other devices instead of being re-uploaded by one holding a stale copy.
  // Used by the Settings lookup tool; the caller confirms.
  async deleteInvoiceDocsFromServer(ids) {
    if (!this.ready || !this._db) throw new Error('ยังไม่ได้เชื่อมต่อเซิร์ฟเวอร์');
    if (!ids || !ids.length) return 0;
    this._addTombstones('invoices', ids);
    const col = this._orgRef().collection('invoices');
    const batch = this._db.batch();
    ids.forEach(id => batch.delete(col.doc(id)));
    await batch.commit();          // awaited, NOT fire-and-forget — the caller reports failure
    this.countWrite('invoices:edit-delete', ids.length);
    ids.forEach(id => { if (this._serverIds.invoices) this._serverIds.invoices.delete(id); });
    this._saveServerIds('invoices');
    return ids.length;
  },

  // Advance past any number the server already holds — by ANY customer, not just a
  // different one. A new invoice's number is chosen from local data, which is guaranteed
  // to exceed every LOCAL number, so the server reporting that number as already used can
  // only mean local is stale. Writing it anyway produces a duplicate: a cross-customer
  // collision if the owner differs, and a same-customer duplicate if it doesn't (the shape
  // of the two identical ทรัพย์มณี records under 300669-209). Neither is acceptable.
  //
  // This cannot false-positive on a multi-page invoice: every page of one invoice is
  // created in a single saveInvoice() call AFTER this check runs, so the check never sees
  // its own siblings.
  //
  // `nextFor(n)` returns the n-th candidate. Yields the first candidate the server does
  // not know about; the ORIGINAL number when the check could not run (offline — never
  // block a save); and `bumped` so the caller can tell the user and log it.
  async reserveFreeInvoiceNumber(firstNumber, customerId, nextFor, maxTries = 20) {
    let num = firstNumber;
    for (let i = 0; i < maxTries; i++) {
      const owners = await this.invoiceNumberOwners(num);
      if (owners === null) return { number: firstNumber, verified: false, bumped: false };
      if (!owners.length) return { number: num, verified: true, bumped: num !== firstNumber };
      const sameCust = owners.every(o => o.customerId === customerId);
      console.warn(`[Sync] invoice number ${num} already exists on the server` +
        `${sameCust ? ' for this same customer' : ' for another customer'} — advancing`);
      num = nextFor(i + 1);
      if (!num) break;
    }
    return { number: num || firstNumber, verified: true, bumped: num !== firstNumber };
  },

  // Highest run number the SERVER holds for an invoice-number prefix (e.g. "300669-").
  // Firestore has no prefix operator; the standard trick is a range query bounded above
  // by U+F8FF, the highest private-use BMP char. Single-field range, so no composite
  // index is required.
  // Forced to source:'server' — a cached read could report a max that is too LOW, which
  // would seed the counter below numbers already in use. Throws offline, which is correct
  // here: the caller must fall back rather than guess.
  // Records WHY it could not answer in this._lastFloorWhy (v1.0.269). Returning a bare
  // null told the caller nothing, and the real error went only to console.warn — which
  // is invisible in a release Tauri build. Note the deliberate { source: 'server' }:
  // this read FAILS when the server is unreachable, while reserveFreeInvoiceNumber can
  // still answer from cache. So "atomic failed but the check verified" can mean the
  // server was never asked at all, and that distinction has to be visible.
  async _serverMaxRunForPrefix(prefix) {
    this._lastFloorWhy = '';
    if (!this.ready) { this._lastFloorWhy = 'sync not ready'; return null; }
    if (!this._db)   { this._lastFloorWhy = 'no firestore handle'; return null; }
    if (!prefix)     { this._lastFloorWhy = 'no prefix'; return null; }
    try {
      const snap = await this._orgRef().collection('invoices')
        .where('invoiceNumber', '>=', prefix)
        .where('invoiceNumber', '<',  prefix + '\uf8ff')
        .get({ source: 'server' });
      let max = 0;
      snap.docs.forEach(d => {
        const n = (d.data() || {}).invoiceNumber || '';
        if (n.indexOf(prefix) !== 0) return;
        const run = parseInt(n.slice(prefix.length), 10);
        if (!isNaN(run) && run > max) max = run;
      });
      return max;
    } catch (e) {
      // e.code is the useful part — 'permission-denied' and 'unavailable' mean entirely
      // different things here and need different fixes.
      this._lastFloorWhy = 'server read ' + ((e && e.code) || 'failed') +
        (e && e.message ? ': ' + String(e.message).slice(0, 80) : '');
      console.warn('[Sync] _serverMaxRunForPrefix failed:', e.message);
      return null;
    }
  },

  // ── Atomic invoice-number reservation ───────────────────────────────────────────────
  // The strongest guarantee available client-side: a Firestore TRANSACTION against a
  // per-day counter document, so two devices saving at the same instant cannot be handed
  // the same number. reserveFreeInvoiceNumber() only *checks* — between its read and the
  // write there is still a race window. This closes it.
  //
  //   counter doc:  orgs/<org>/inv_counters/<YYYY-MM-DD>  →  { run, at, by }
  //
  // Seeding is the subtle part. The counter must never start below the numbers already in
  // use for that date, or every reservation collides with existing invoices. A client-SDK
  // transaction can only get() documents — it cannot run queries — so the floor is
  // computed BEFORE the transaction (server prefix max, plus the caller's local max) and
  // applied as a floor inside it. If the floor cannot be established, we do NOT guess.
  //
  // The counter is deliberately NOT wiped by settings.js runRebaseline(): a counter that
  // only ever moves forward can never reissue a number, even across a full re-import.
  // Worst case it leaves a gap in the sequence, which is the safe direction to err.
  //
  // Returns { number, run } or null on ANY failure — offline (transactions require
  // connectivity and do not work against the offline cache), security rules denying the
  // collection, or contention. Callers MUST fall back: failing to reserve must never stop
  // an invoice from being saved.
  async reserveInvoiceNumberAtomic(dateKey, prefix, localFloorRun = 0) {
    // FIVE different conditions used to return a bare null, and the caller logged every
    // one of them as the same four words, "atomic returned null". That is what the user
    // saw on 251169-005 and 251169-006 — a number checked free but never reserved, which
    // is the shape that duplicated four numbers once already — with nothing to say
    // whether the cause was rules, connectivity, a missing API or the floor read.
    // this._lastAtomicWhy now names it, and the caller puts it in the log and the
    // on-screen warning. Diagnostic only: every fallback behaves exactly as before.
    const fail = (why) => { this._lastAtomicWhy = why; return null; };
    this._lastAtomicWhy = '';
    if (!this.ready)  return fail('sync not ready');
    if (!this._db)    return fail('no firestore handle');
    if (!dateKey)     return fail('no dateKey');
    if (!prefix)      return fail('no prefix');
    // Permanent if it ever happens: it would mean this Firestore build cannot do
    // transactions at all, so NO invoice has ever been reserved on this device.
    if (typeof this._db.runTransaction !== 'function') return fail('runTransaction unavailable in this firestore build');
    const srvMax = await this._serverMaxRunForPrefix(prefix);
    if (srvMax === null) return fail('no server floor — ' + (this._lastFloorWhy || 'unknown'));
    const floor = Math.max(srvMax, localFloorRun || 0);
    const ref = this._orgRef().collection('inv_counters').doc(dateKey);
    try {
      this.countWrite('inv_counters', 1);
      const run = await this._db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const cur  = (snap.exists && Number(snap.data().run)) || 0;
        const next = Math.max(cur, floor) + 1;
        tx.set(ref, { run: next, at: new Date().toISOString(), by: this._deviceId || '' }, { merge: true });
        return next;
      });
      // No clear needed here: the reason is reset at entry and only fail() ever sets it,
      // so reaching this line already means it is empty. (A redundant clear here was
      // removed after a mutation test could not distinguish its presence from absence —
      // a line no test can justify is a line that may as well not exist.)
      return { number: `${prefix}${String(run).padStart(3, '0')}`, run };
    } catch (e) {
      // The code is what identifies the fix: 'permission-denied' → Firestore rules do
      // not allow inv_counters (and the reservation has then NEVER worked);
      // 'unavailable'/'failed-precondition' → transactions need connectivity and do not
      // run against the offline cache; 'aborted' → contention, which is retryable.
      console.warn('[Sync] reserveInvoiceNumberAtomic failed:', e.message);
      return fail('transaction ' + ((e && e.code) || 'failed') +
        (e && e.message ? ': ' + String(e.message).slice(0, 100) : ''));
    }
  },

  _badge(status) {
    const el = document.getElementById('syncStatusBadge');
    if (!el) return;
    const MAP = {
      online:  { text: '☁ Sync',  cls: 'bg-success' },
      offline: { text: '📴 Offline', cls: 'bg-secondary' },
      pending: { text: '⏳ Syncing…', cls: 'bg-warning text-dark' },
      error:   { text: '⚠ Sync ✗',  cls: 'bg-danger' },
    };
    const s = MAP[status] || MAP.online;
    el.textContent = s.text;
    el.className   = `badge ${s.cls} ms-2 py-1 px-2`;
    el.style.fontSize = '10px';
  },

  // ── Activity toasts ────────────────────────────────────────────────────────
  // Friendly name of THIS device, shown to other devices as the source of a
  // change. Set in Settings ("ชื่อเครื่องนี้"); stored in localStorage
  // (device-local, not synced, kept across the Tauri wipe). Falls back to the OS/platform label.
  _deviceName() {
    try {
      // Read directly from localStorage (kept across the Tauri wipe) — same source
      // as settings.js load/saveDeviceLabel, timing-free.
      const n = localStorage.getItem('wt_device_label') || '';
      if (n && typeof n === 'string') return n;
    } catch {}
    if (window.IS_TAURI) return 'เครื่องเดสก์ท็อป';
    return (location.hostname || 'อุปกรณ์');
  },

  _ACTIVITY_TYPE: {
    customers:    { label: 'ลูกค้า',      icon: 'bi-people' },
    customers_v2: { label: 'ลูกค้า',      icon: 'bi-people' },
    users_cfg:  { label: 'ผู้ใช้',         icon: 'bi-person-gear' },
    products:   { label: 'สินค้า',        icon: 'bi-box-seam' },
    pricing:    { label: 'ราคา',          icon: 'bi-tag' },
    price_history: { label: 'ประวัติราคา', icon: 'bi-tag' },
    versions:   { label: 'ฉลากขวด',       icon: 'bi-tag' },
    invoices:   { label: 'ใบกำกับ',        icon: 'bi-receipt' },
    payments:   { label: 'การชำระเงิน',    icon: 'bi-cash-coin' },
    returns:    { label: 'คืนสินค้า',      icon: 'bi-arrow-return-left' },
    // Without these the toast read "แก้ไขcap_receipts" — no space, raw key — and the
    // แจ้งเตือน history recorded the same wording. Seen live on 16 Dec 2026.
    cap_colors:        { label: 'สีฝา',          icon: 'bi-palette' },
    cap_receipts:      { label: 'รับฝาเข้า',      icon: 'bi-box-arrow-in-down' },
    cap_deductions:    { label: 'ตัดฝาออก',       icon: 'bi-box-arrow-up' },
    settings:          { label: 'ตั้งค่า',        icon: 'bi-gear' },
    transfer_accounts: { label: 'บัญชีรับเงิน',   icon: 'bi-bank' },
  },
  _ACTIVITY_ACTION: {
    add:  { verb: 'เพิ่ม',  color: '#37c871', icon: 'bi-plus-circle' },
    edit: { verb: 'แก้ไข', color: '#4f8cff', icon: 'bi-pencil' },
    del:  { verb: 'ลบ',    color: '#ff5c6c', icon: 'bi-trash' },
  },

  // Display name for a record of the given type.
  _recordName(typeKey, rec) {
    if (!rec) return '';
    switch (typeKey) {
      case 'customers':
      case 'customers_v2': return rec.name || rec.shopName || rec.id || '';
      case 'users_cfg': return rec.name || rec.username || rec.id || '';
      case 'products':  return rec.name || rec.id || '';
      case 'pricing':   return rec.customerName || rec.name || rec.id || '';
      case 'price_history': {
        // Price-history rows have no name field — resolve product/customer to
        // real names (was showing the raw UUID in the toast).
        try {
          const p = (typeof DB !== 'undefined') ? DB.getProductById(rec.productId) : null;
          const c = (typeof DB !== 'undefined' && rec.customerId) ? DB.getCustomerById(rec.customerId) : null;
          const nm = (p && p.name) || rec.productId || '';
          const cn = (c && c.name) ? ' (' + c.name + ')' : '';
          const pr = (rec.price != null) ? ' ' + Number(rec.price).toLocaleString('th-TH') + '฿' : '';
          return (nm + cn + pr).trim() || rec.id || '';
        } catch { return rec.id || ''; }
      }
      case 'versions':  return rec.name || rec.colorName || rec.id || '';
      case 'invoices':  return '#' + (rec.invoiceNumber || rec.id || '');
      case 'payments':  return (rec.amount != null ? Number(rec.amount).toLocaleString('th-TH') + ' บาท' : (rec.id || ''));
      default:          return rec.name || rec.id || '';
    }
  },

  // Convert a Firestore Timestamp or epoch ms into epoch ms (0 if missing).
  _tsToMs(ts) {
    if (!ts) return 0;
    if (typeof ts === 'number') return ts;
    if (typeof ts.toMillis === 'function') return ts.toMillis();
    if (typeof ts.toDate === 'function') return ts.toDate().getTime();
    if (typeof ts.seconds === 'number') return ts.seconds * 1000;
    return 0;
  },

  // True when a remote change is fresh enough to toast (not a historical doc
  // delivered during cold start, reconnect, or stale cache catch-up).
  _isFreshRemoteChange(ts, attachedAt, action) {
    if (action === 'del') return true;
    const ms = this._tsToMs(ts);
    if (ms > 0 && attachedAt > 0) return ms >= (attachedAt - 60000);
    return true;
  },

  // Per-device floating toast mute setting (stored only in localStorage — never
  // synced to Firestore). DB.logNotification() always keeps recording regardless.
  _toastMuteKey: 'wt_toast_muted',
  isToastMuted() {
    try { return localStorage.getItem(this._toastMuteKey) === '1'; } catch { return false; }
  },
  setToastMuted(muted) {
    try {
      if (muted) localStorage.setItem(this._toastMuteKey, '1');
      else localStorage.removeItem(this._toastMuteKey);
    } catch {}
  },

  // Cross-device activity toast. Routes through Utils.showToast so it shares the
  // same style/position as all other toasts (top-right, under the nav bar).
  // action ∈ add|edit|del → success|info|danger color.
  _activityToast({ typeKey, action, name, byName }) {
    try {
      const T = this._ACTIVITY_TYPE[typeKey] || { label: typeKey, icon: 'bi-arrow-repeat' };
      const A = this._ACTIVITY_ACTION[action] || this._ACTIVITY_ACTION.edit;
      const toastType = action === 'add' ? 'success' : action === 'del' ? 'danger' : 'info';
      const who = byName ? ` · ${this._esc(byName)}` : '';
      const msg = `<i class="bi ${T.icon} me-1"></i><strong>${A.verb}${T.label}</strong>`
                + (name ? `: ${this._esc(name)}` : '')
                + `<span style="opacity:.75;font-size:.85em">${who}</span>`;
      // bare Utils — utils.js declares `const Utils`, so window.Utils is ALWAYS
      // undefined (same gotcha as window.DB/IDB/Auth/APP_VERSION). Respect per-device mute.
      if (!this.isToastMuted() && typeof Utils !== 'undefined' && Utils.showToast) {
        Utils.showToast(msg, toastType);
      }

      // Keep it as well as show it. A toast that is not seen is lost otherwise, and a
      // bulk sync can deliver a dozen at once — stacked, they cover each other.
      // Recorded even when the toast itself is muted or could not be shown.
      if (typeof DB !== 'undefined' && DB.logNotification) {
        DB.logNotification({ type: typeKey, action, name, by: byName });
      }
    } catch (e) { console.warn('[Sync] activity toast failed:', e.message); }
  },
  _esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c])); },

  _notifyUpdate(lsKey) {
    const label = {
      wt_invoices:  'ใบกำกับ',
      wt_payments:  'ชำระเงิน',
      wt_customers: 'ลูกค้า',
      wt_products:  'สินค้า',
      wt_pricing:   'ราคา',
      wt_returns:   'คืนสินค้า',
    }[lsKey];

    // Only show toast when the current page actually uses this key.
    // Prevents e.g. "คืนสินค้า synced" appearing on the invoices page.
    const page = (location.pathname.split('/').pop() || 'index.html').replace(/\?.*$/, '');
    // Only show toasts on pages that explicitly list the key.
    // Any page NOT listed here (login, invoice-create, settings, etc.) gets no toasts.
    const PAGE_KEYS = {
      'invoices.html':  ['wt_invoices'],
      'payments.html':  ['wt_invoices', 'wt_payments'],
      'returns.html':   ['wt_returns'],
      'products.html':  ['wt_products', 'wt_pricing'],
      'customers.html': ['wt_customers'],
      'dashboard.html': ['wt_invoices', 'wt_payments'],
    };
    void label; void page; void PAGE_KEYS;  // (kept for reference; rich activity toasts replace the old generic toast)

    // Update last-sync timestamp + snapshot counter for the settings card
    localStorage.setItem(this._lastSyncKey, new Date().toISOString());
    const cnt = (parseInt(localStorage.getItem('wt_sync_snap_count') || '0') + 1);
    localStorage.setItem('wt_sync_snap_count', String(cnt));

    // Notify any page that is listening for real-time remote changes
    window.dispatchEvent(new CustomEvent('sync:updated', { detail: { key: lsKey } }));
  },

  // ── Load archived invoices on demand ──────────────────────────────────────
  // Called by invoices.html when the user sets filterFrom older than ARCHIVE_MONTHS.
  // Queries Firestore with a date range, merges results into wt_invoices localStorage,
  // and updates the persisted server-ID set so future deletions of archive records work.
  //
  // @param {string} fromISO  — ISO date string for the lower bound (inclusive)
  // @param {string} [toISO]  — ISO date string for the upper bound (inclusive).
  //                            Defaults to the ARCHIVE_MONTHS cutoff so we only
  //                            fetch the truly "old" records not already in localStorage.
  // @returns {{ count: number }}  — number of NEW records merged into localStorage
  async loadArchive(fromISO, toISO) {
    if (!this.ready || !this._db) throw new Error('Sync not ready');
    const base = this._orgRef();
    const cutoffISO = this._archiveCutoffISO();
    const from = fromISO || '2000-01-01T00:00:00.000Z';
    const to   = toISO   || cutoffISO;

    console.log(`[Sync] loadArchive: ${from} → ${to}`);
    let q = base.collection('invoices').where('createdAt', '>=', from)
                                        .where('createdAt', '<=', to);
    const snap = await q.get();
    if (snap.empty) {
      console.log('[Sync] loadArchive: no records found');
      return { count: 0 };
    }

    const lsKey   = 'wt_invoices';
    const existing   = JSON.parse(this._localRead(lsKey) || '[]');
    const existingIds = new Set(existing.filter(r => r.id).map(r => r.id));
    const newRecords  = this._applyTombstones('invoices', snap.docs)
      .filter(d => !existingIds.has(d.id))
      .map(d => { const { _by, _ts, ...rec } = d.data(); return rec; });

    if (newRecords.length > 0) {
      const merged = [...existing, ...newRecords];
      this._lsWrite(lsKey, merged);
      if ((typeof DB !== 'undefined')) DB.invalidate(lsKey);
    }

    // Merge all fetched IDs into persisted server-ID set so future deletes of
    // archive records are detected correctly even if _pullAll() won't re-fetch them.
    if (!this._serverIds['invoices']) this._serverIds['invoices'] = new Set();
    snap.docs.forEach(d => this._serverIds['invoices'].add(d.id));
    this._saveServerIds('invoices');

    console.log(`[Sync] loadArchive: merged ${newRecords.length} new records (${snap.size} fetched)`);
    return { count: newRecords.length };
  },
};

// Auto-start on load (nav.js loads this script after Firebase SDK is ready)
Sync.init();
