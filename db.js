// db.js - Data layer using localStorage

const DB = {
  K: {
    USERS:       'wt_users',
    CUSTOMERS:   'wt_customers',
    PRODUCTS:    'wt_products',
    PRICING:     'wt_pricing',
    INVOICES:    'wt_invoices',
    PAYMENTS:    'wt_payments',
    ACTIVITY:    'wt_activity',
    NOTIFICATIONS: 'wt_notifications',
    LOGINS:      'wt_logins',
    COUNTER:     'wt_inv_counter',
    SETTINGS:    'wt_settings',
    VERSIONS:    'wt_versions',
    PAY_METHODS:          'wt_pay_methods',
    TRANSFER_ACCOUNTS:    'wt_transfer_accounts',
    CAP_COLORS:           'wt_cap_colors',
    CAP_RECEIPTS:         'wt_cap_receipts',
    CAP_DEDUCTIONS:       'wt_cap_deductions',
    PRICE_HISTORY:        'wt_price_history',
    ERRORS:               'wt_errors',
    WRITE_STATS:          'wt_write_stats',
    READ_STATS:           'wt_read_stats',
    RETURNS:              'wt_returns'
  },

  // ── In-memory read cache — eliminates repeated JSON.parse on the same key ──
  // Invalidated by _set() and by DB.invalidate() (called from sync.js after
  // Firestore/Drive updates localStorage directly).
  _cache: {},

  // ── IndexedDB overflow tracking ───────────────────────────────────────────
  // When localStorage hits QuotaExceededError, large keys are moved to IDB.
  // _idbKeys  : Set of keys currently stored in IndexedDB (not localStorage).
  // _IDB_KEYS_LS : tiny localStorage entry that persists the set across reloads.
  // ready     : Promise that resolves once IDB-overflow data is in _cache.
  //             Pages that use heavy data should wait: DB.ready.then(render).
  _idbKeys: new Set(),
  _IDB_KEYS_LS: 'wt_idb_keys',
  _idbReady: false,
  ready: Promise.resolve(),

  // ── Tauri HDD storage ─────────────────────────────────────────────────────
  // When running in the Tauri desktop app (location.protocol === 'tauri:'), all
  // wt_* keys are stored as plain JSON files in %APPDATA%\wt-invoice\data\.
  // On startup _tauri.init() reads those files back into localStorage so the
  // rest of db.js works without modification.  _tauri.write() is called by
  // _set() on every write to keep HDD files in sync (fire-and-forget async).
  // localStorage is still used as the fast in-session cache; HDD files are
  // the durable source of truth — data survives even if WebView2 profile is reset.
  _tauri: {
    dataDir: null,
    async init() {
      if (!window.IS_TAURI) return;
      try {
        const { appDataDir, join } = window.__TAURI__.path;
        const { createDir, readDir, readTextFile } = window.__TAURI__.fs;
        const base = await appDataDir();
        this.dataDir = await join(base, 'data');
        await createDir(this.dataDir, { recursive: true });
        const files = await readDir(this.dataDir);
        let loaded = 0;
        for (const f of files) {
          if (!f.name?.startsWith('wt_') || !f.name.endsWith('.json')) continue;
          const key = f.name.slice(0, -5);   // strip .json → e.g. wt_invoices
          try {
            const json = await readTextFile(f.path);
            // Load directly into in-memory cache — do NOT write to localStorage.
            // localStorage is not used at all in Tauri; cache is the only fast
            // read layer and HDD files are the durable source of truth.
            DB._cache[key] = JSON.parse(json);
            loaded++;
          } catch (e) {
            console.warn('[DB][Tauri] Could not load', f.name, e);
          }
        }
        console.log(`[DB][Tauri] HDD storage loaded → ${this.dataDir} (${loaded} keys)`);
        // INV-TRACE: record what the HDD load produced for invoices/payments on every
        // page load. If this shows 0/none, the depletion is PERSISTED on disk (problem
        // upstream); if it shows the full count but the list later goes 0, a runtime
        // write erased it (the _lsWrite/_set INV-TRACE will show which). Local-only log.
        try {
          if (DB.logError) {
            const _ic = Array.isArray(DB._cache['wt_invoices']) ? DB._cache['wt_invoices'].length : 'none';
            const _pc = Array.isArray(DB._cache['wt_payments']) ? DB._cache['wt_payments'].length : 'none';
            const _vv = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
            const _pg = (location.pathname.split('/').pop() || 'index');
            if (DB._traceVerbose()) DB.logError('INV-TRACE', `[v${_vv}] tauri.init HDD load: invoices=${_ic} payments=${_pc} (page=${_pg})`);
          }
        } catch (e) {}

        // Apply any shadow copies that were written to sessionStorage but whose
        // HDD counterpart hadn't been confirmed before the last page reload.
        // These represent the latest in-memory state — override the stale HDD data.
        const PREFIX = 'wt_hdd_shadow_';
        const shadows = [];
        for (let i = 0; i < sessionStorage.length; i++) {
          const k = sessionStorage.key(i);
          if (k && k.startsWith(PREFIX)) shadows.push(k);
        }
        for (const sk of shadows) {
          const dataKey = sk.slice(PREFIX.length);
          try {
            const val = JSON.parse(sessionStorage.getItem(sk));
            // GUARD: never let a stale EMPTY invoices/payments shadow wipe the real
            // HDD data we just loaded into the cache. An empty shadow for these
            // collections is always a transient/incomplete artifact, never a real
            // "deleted everything" — applying it (and re-writing it to HDD) was a way
            // local could reach 0 across a page navigation.
            if ((dataKey === 'wt_invoices' || dataKey === 'wt_payments') &&
                Array.isArray(val) && val.length === 0 &&
                Array.isArray(DB._cache[dataKey]) && DB._cache[dataKey].length > 0) {
              try { sessionStorage.removeItem(sk); } catch {}
              try { if (DB.logError) DB.logError('INV-TRACE', `[v${(typeof APP_VERSION!=='undefined'&&APP_VERSION.version)||'?'}] init: skipped EMPTY ${dataKey} shadow over ${DB._cache[dataKey].length} on HDD`); } catch {}
              continue;
            }
            DB._cache[dataKey] = val;
            // Re-issue the HDD write now that dataDir is available
            this.write(dataKey, val);
            console.log('[DB][Tauri] Applied shadow write for', dataKey);
          } catch {}
        }
      } catch (e) {
        console.error('[DB][Tauri] HDD init failed', e);
      }
    },
    _inflight: new Set(),   // pending HDD write promises — awaited by DB.waitForHddWrites()
    write(key, val) {
      if (!this.dataDir || !window.IS_TAURI) return;
      const { join } = window.__TAURI__.path;
      const { writeTextFile, readTextFile } = window.__TAURI__.fs;
      const _trace = (key === 'wt_invoices' || key === 'wt_payments');
      const _ver = () => (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
      // INV-TRACE: record who calls _tauri.write for invoices/payments and the count,
      // so a write that lands [] on disk (or one that SILENTLY FAILS — the old
      // `.catch(console.warn)` hid disk-write errors from the release Error Log,
      // while waitForHddWrites still reported success) is finally visible with a stack.
      const _stack = _trace ? (new Error().stack || '').split('\n').slice(2, 5).map(s => s.trim()).join(' ← ') : '';
      const _len = Array.isArray(val) ? val.length : -1;
      // DURABLE BACKSTOP: never overwrite a non-empty invoices/payments HDD file with
      // an empty array. These collections are never legitimately emptied wholesale, so
      // a 0-length write is always a bug/transient — keep the existing file instead.
      const guardEmpty = _trace && Array.isArray(val) && val.length === 0;
      const p = join(this.dataDir, key + '.json')
        .then(async (path) => {
          if (guardEmpty) {
            try {
              const cur = JSON.parse((await readTextFile(path)) || '[]');
              if (Array.isArray(cur) && cur.length > 0) {
                try { if (DB.logError) DB.logError('INV-TRACE', `[v${_ver()}] _tauri.write BLOCKED empty ${key} over ${cur.length} on HDD | ${_stack}`); } catch {}
                return; // keep the non-empty file on disk
              }
            } catch {}   // file missing/unreadable → fall through and write []
          }
          await writeTextFile(path, JSON.stringify(val));
          if (_trace && DB._traceVerbose()) { try { if (DB.logError) DB.logError('INV-TRACE', `[v${_ver()}] _tauri.write OK ${key} len=${_len} | ${_stack}`); } catch {} }
        })
        .then(() => {
          // HDD write confirmed — clear the sessionStorage shadow copy so it
          // doesn't linger unnecessarily after a clean write.
          try { sessionStorage.removeItem('wt_hdd_shadow_' + key); } catch {}
        })
        .catch(e => {
          console.warn('[DB][Tauri] Write failed', key, e);
          // Surface the failure to the Error Log — a SILENT write failure here is the
          // prime suspect for "cache=960 but HDD=0 on the next page".
          if (_trace) { try { if (DB.logError) DB.logError('INV-TRACE', `[v${_ver()}] _tauri.write FAILED ${key} len=${_len} err=${(e && (e.message||e))||'?'} | ${_stack}`); } catch {} }
        })
        .finally(() => this._inflight.delete(p));
      this._inflight.add(p);
    },
  },

  // Wait until every pending Tauri HDD write has settled (no-op on web).
  // Used by import/restore so "สำเร็จ" is only reported once the data is truly
  // on disk — closing the app or restarting the computer right after an import
  // used to lose everything that was still in the async write queue.
  async waitForHddWrites(timeoutMs = 15000) {
    if (!window.IS_TAURI) return true;
    // Emit db:hddprogress { remaining, initial } so the blocking-progress
    // overlay can show "เขียนดิสก์ X/Y ไฟล์" while waiting.
    const initial = this._tauri._inflight.size;
    const emit = () => {
      try { window.dispatchEvent(new CustomEvent('db:hddprogress', { detail: { remaining: this._tauri._inflight.size, initial } })); } catch (e) {}
    };
    emit();
    const deadline = Date.now() + timeoutMs;
    while (this._tauri._inflight.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this._tauri._inflight]),
        new Promise(r => setTimeout(r, 250)),
      ]);
      emit();
    }
    emit();
    return this._tauri._inflight.size === 0;
  },

  // ── LZ-string helpers: read raw localStorage and try to decompress ──────
  _lzRead(key) {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    // Plain JSON stored before compression was added always starts with one of
    // these ASCII chars: [ { " t f n or a digit.  LZString output is offset +32
    // so its first char code is almost never in this set.
    // Guard: only attempt decompression when the first char is NOT a plain-JSON
    // starter, so we never accidentally garbage-parse old uncompressed data.
    if (typeof LZString !== 'undefined') {
      const fc = raw.charCodeAt(0);
      const isPlainJson = fc === 91 || fc === 123 || fc === 34 ||
                          fc === 116 || fc === 102 || fc === 110 ||
                          (fc >= 48 && fc <= 57);
      if (!isPlainJson) {
        try {
          const dec = LZString.decompressFromUTF16(raw);
          if (dec) return dec;
        } catch {}
      }
    }
    return raw; // plain JSON (pre-compression data) — read as-is
  },

  _get(key) {
    if (!Object.prototype.hasOwnProperty.call(this._cache, key)) {
      // IDB-overflow keys are not in localStorage — wait for preloadFromIDB()
      if (this._idbKeys.has(key)) return [];
      try { this._cache[key] = JSON.parse(this._lzRead(key)) || []; }
      catch { this._cache[key] = []; }
    }
    return this._cache[key];
  },
  _getObj(key, def) {
    if (!Object.prototype.hasOwnProperty.call(this._cache, key)) {
      // IDB-overflow keys are not in localStorage — wait for preloadFromIDB()
      if (this._idbKeys.has(key)) return def;
      try { const v = this._lzRead(key); this._cache[key] = v ? JSON.parse(v) : def; }
      catch { this._cache[key] = def; }
    }
    return this._cache[key] ?? def;
  },
  _set(key, val) {
    // ── Record deletions for tombstoning BEFORE the cache is overwritten ──────
    // Both the old (current cache) and new arrays are available here, so a
    // deleted record's ID can be tombstoned synchronously — independent of
    // whether Sync is ready (push) or the write is queued (enqueue). This is the
    // authoritative deletion-detection point that fixes "deleted record comes
    // back on refresh" for array DOCUMENTS (customers, products, users, …).
    const _hadPrev = Object.prototype.hasOwnProperty.call(this._cache, key);
    const _prevVal = _hadPrev ? this._cache[key] : undefined;
    // ── DIAGNOSTIC PROBE (mirrors Sync._lsWrite): catch app code that shrinks
    // local invoices/payments by more than half — logs the culprit stack.
    try {
      if ((key === this.K.INVOICES || key === this.K.PAYMENTS) && this.logError) {
        const _ol = Array.isArray(_prevVal) ? _prevVal.length : -1;
        const _nl = Array.isArray(val) ? val.length : -1;
        const _vv = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
        if (_ol > 50 && _nl >= 0 && _nl < _ol / 2) {
          const _src = (new Error().stack || '').split('\n').slice(2, 6).map(s => s.trim()).join(' ← ');
          this.logError('SYNC-LOCAL-DROP', `[v${_vv}] ${key} (DB._set): local ${_ol} → ${_nl} | src: ${_src}`);
        } else if ((_nl >= 0 && _nl < _ol) || _nl <= 5) {
          // INV-TRACE: catch ANY shrink, or a near-empty result, even small→small
          // (the gradual erosion the >50→<half probe can't see). Local-only log.
          const _src = (new Error().stack || '').split('\n').slice(2, 5).map(s => s.trim()).join(' ← ');
          this.logError('INV-TRACE', `[v${_vv}] _set ${key}: ${_ol}→${_nl} | ${_src}`);
        }
      }
    } catch (e) {}

    // ── HARD GUARD: never let app code clobber a non-empty invoices/payments set
    // with an empty array (mirror of Sync._lsWrite's skip). These collections are
    // never legitimately emptied wholesale here; an empty write is always a bug.
    // Skip cache/HDD/push so recovered data can't be wiped to 0.
    if ((key === this.K.INVOICES || key === this.K.PAYMENTS) &&
        Array.isArray(val) && val.length === 0 &&
        Array.isArray(_prevVal) && _prevVal.length > 0) {
      try { if (this.logError) this.logError('INV-TRACE', `[v${(typeof APP_VERSION!=='undefined'&&APP_VERSION.version)||'?'}] _set SKIPPED empty ${key} over ${_prevVal.length}`); } catch {}
      return;
    }

    if (window.Sync && typeof Sync._recordDocDeletions === 'function') {
      try { Sync._recordDocDeletions(key, _prevVal, val); } catch {}
    }

    // ── Customers: handled by the dedicated single-source-of-truth module ──────
    // customer-sync.js (not the general sync.js COLLECTIONS path) diffs prev→next
    // and pushes per-record upserts/deletes to customers_v2. We pass the OLD cache
    // value so it can compute exactly which records changed or were deleted.
    if (key === this.K.CUSTOMERS && window.CustomerSync) {
      try { CustomerSync.onLocalChange(_prevVal, val); } catch (e) { console.warn('[DB] CustomerSync.onLocalChange', e); }
    }
    // Products & pricing use the same single-source-of-truth modules (see
    // collection-sync.js). They are NOT in sync.js DOCUMENTS — these modules own them.
    if (key === this.K.PRODUCTS && window.ProductSync) {
      try { ProductSync.onLocalChange(_prevVal, val); } catch (e) { console.warn('[DB] ProductSync.onLocalChange', e); }
    }
    if (key === this.K.PRICING && window.PricingSync) {
      try { PricingSync.onLocalChange(_prevVal, val); } catch (e) { console.warn('[DB] PricingSync.onLocalChange', e); }
    }
    if (key === this.K.USERS && window.UserSync) {
      try { UserSync.onLocalChange(_prevVal, val); } catch (e) { console.warn('[DB] UserSync.onLocalChange', e); }
    }
    if (key === this.K.PRICE_HISTORY && window.PriceHistorySync) {
      try { PriceHistorySync.onLocalChange(_prevVal, val); } catch (e) { console.warn('[DB] PriceHistorySync.onLocalChange', e); }
    }

    this._cache[key] = val;                      // update cache immediately

    // ── Tauri desktop: localStorage is never used — HDD is the only store ────
    // Cache (above) is the fast read layer; HDD JSON files are durable storage.
    // Skip all localStorage / IDB paths to keep localStorage empty, but STILL
    // push to Firestore so changes made on the desktop app reach other devices.
    if (window.IS_TAURI) {
      this._cache[key] = val;                      // keep in-memory cache current
      // Shadow-write to sessionStorage so a page reload (F5) before the async
      // HDD write finishes won't load stale data.  sessionStorage survives F5
      // within the same Tauri WebView process.  _tauri.init() applies these on
      // startup and _tauri.write() clears them once the HDD file is confirmed.
      try { sessionStorage.setItem('wt_hdd_shadow_' + key, JSON.stringify(val)); } catch {}
      if (this._tauri.dataDir) this._tauri.write(key, val);
      if (window.LocalFolderSync) LocalFolderSync.queueWrite(key, val);
      // Sync to Firestore (queued if sync.js not ready yet — flushed on init)
      if (window.Sync) {
        if (Sync.ready) Sync.push(key, val);
        else Sync._enqueue(key, val);
      } else if (key === 'wt_invoices' || key === 'wt_payments') {
        // Sync not loaded yet — log to error log so it appears in Settings → Troubleshoot
        try {
          this.logError('SYNC-UNDEFINED', `[Sync] window.Sync undefined at _set — push dropped for ${key}`, { key, source: 'db._set' });
        } catch {}
      }
      return;
    }

    let writeToIdb = this._idbKeys.has(key);     // already overflowed — skip localStorage

    if (!writeToIdb) {
      // Compress with LZString if available; plain JSON fallback keeps sync.js happy
      const json   = JSON.stringify(val);
      const stored = (typeof LZString !== 'undefined')
        ? LZString.compressToUTF16(json)
        : json;
      try {
        localStorage.setItem(key, stored);
      } catch (e) {
        if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
          // localStorage is full — overflow this key to IndexedDB so data is
          // persisted across reloads without losing it.
          console.warn('[DB] localStorage full — overflowing', key, '→ IndexedDB');
          this._idbKeys.add(key);
          localStorage.removeItem(key);          // remove any partial write
          writeToIdb = true;
          this._persistIdbKeys();
          this._notifyIdbOverflow(key);
          // Record in error log without re-entering _set() or writing back to full localStorage.
          // Read via _get() so LZString-compressed or IDB-backed wt_errors is decoded properly,
          // use the standard logError() schema (timestamp/id/page/user/detail), and persist to IDB.
          try {
            const errs = Array.isArray(this._get(this.K.ERRORS)) ? this._get(this.K.ERRORS).slice() : [];
            errs.unshift({
              id:        Date.now().toString(36),
              timestamp: new Date().toISOString(),
              type:      'IDB_OVERFLOW',
              message:   `localStorage full — ${key} moved to IndexedDB`,
              page:      typeof window !== 'undefined' && window.location ? window.location.pathname.split('/').pop() : '',
              user:      (() => { try { const s = JSON.parse(sessionStorage.getItem('wt_session')); return s ? s.username : 'guest'; } catch { return 'guest'; } })(),
              detail:    { key },
            });
            if (errs.length > 200) errs.length = 200;
            this._cache[this.K.ERRORS] = errs;
            if (typeof IDB !== 'undefined' && IDB.data && typeof IDB.data.set === 'function') {
              this._idbKeys.add(this.K.ERRORS);
              this._persistIdbKeys();
              IDB.data.set(this.K.ERRORS, errs).catch(() => {});
            } else {
              const eJson = JSON.stringify(errs);
              const eStored = (typeof LZString !== 'undefined') ? LZString.compressToUTF16(eJson) : eJson;
              localStorage.setItem(this.K.ERRORS, eStored);
            }
          } catch {}
        } else {
          throw e;   // unexpected error — let it surface normally
        }
      }
    }

    // Write to IndexedDB if this key lives there
    if (writeToIdb && typeof IDB !== 'undefined') {
      IDB.data.set(key, val).catch(err => {
        console.error('[DB] IDB write failed for', key, err);
        this._warnQuota(key);  // fall back to red banner if IDB also fails
      });
    }

    // Push to Firestore sync if available (sync.js loaded + ready, or queue if not yet ready)
    if (window.Sync) {
      if (Sync.ready) Sync.push(key, val);
      else Sync._enqueue(key, val);              // flushed once Sync.init() completes
    }
    // Mirror to local folder (debounced, no-op if no folder selected)
    if (window.LocalFolderSync) LocalFolderSync.queueWrite(key, val);
  },

  // ── Local-only write: persist to cache + durable storage WITHOUT syncing ────
  // Used by on-open reconcilers (e.g. customers.html _ensureCustomersFromFirestore)
  // that apply *server truth* to the local copy. Pushing here would re-upload every
  // record with a fresh _ts, making the other device's listener fire "modified",
  // show an "edited" toast, run its own reconcile, and push back — an infinite
  // ping-pong that also drowns out genuine deletes. So: update local only, never
  // call Sync.push(). (Genuine user adds/deletes still go through _set → push.)
  setLocalOnly(key, val) {
    this._cache[key] = val;
    if (window.IS_TAURI) {
      try { sessionStorage.setItem('wt_hdd_shadow_' + key, JSON.stringify(val)); } catch {}
      if (this._tauri.dataDir) this._tauri.write(key, val);
      if (window.LocalFolderSync) LocalFolderSync.queueWrite(key, val);
      return;
    }
    if (this._idbKeys.has(key)) {
      if (typeof IDB !== 'undefined') IDB.data.set(key, val).catch(e => console.error('[DB] IDB local-only write failed', key, e));
    } else {
      try {
        const json = JSON.stringify(val);
        localStorage.setItem(key, (typeof LZString !== 'undefined') ? LZString.compressToUTF16(json) : json);
      } catch (e) { console.warn('[DB] setLocalOnly write failed', key, e); }
    }
    if (window.LocalFolderSync) LocalFolderSync.queueWrite(key, val);
  },

  // ── Storage quota handlers (banners removed — overflow handled silently) ────
  _warnQuota(key) {
    console.warn('[DB] quota: localStorage + IDB both full for key:', key);
  },
  _notifyIdbOverflow(key) {
    console.info('[DB] localStorage full — key overflowed to IndexedDB:', key || [...this._idbKeys].join(', '));
  },

  // ── Persist the _idbKeys set so it survives page reloads ─────────────────
  _persistIdbKeys() {
    const json = JSON.stringify([...this._idbKeys]);
    try {
      localStorage.setItem(this._IDB_KEYS_LS, json);
    } catch {
      // localStorage is completely full — store the key list in IDB itself
      if (typeof IDB !== 'undefined') IDB.data.set(this._IDB_KEYS_LS, [...this._idbKeys]).catch(() => {});
    }
  },


  // ── Async IDB preload — must complete before first render on pages with ───
  // heavy data (invoices, payments, etc.).  Call DB.ready.then(render).
  preloadFromIDB() {
    return (async () => {
      // Step 0: in Tauri, restore all HDD files → memory cache before anything else
      // (localStorage is never written in Tauri — HDD + cache are the storage stack).
      // Seeding/migration is deferred to HERE (after the cache reflects real HDD
      // data) so empty-cache false positives can't resurrect deleted records.
      if (window.IS_TAURI) {
        await this._tauri.init();
        this._seedAndMigrate();
      }

      // Step 1: restore _idbKeys from localStorage (tiny JSON — always fits)
      const stored = localStorage.getItem(this._IDB_KEYS_LS);
      if (stored) {
        try { JSON.parse(stored).forEach(k => this._idbKeys.add(k)); }
        catch (e) { console.warn('[DB] Could not parse _idbKeys list', e); }
      } else if (typeof IDB !== 'undefined') {
        // Fallback: key list was itself stored in IDB (localStorage was 100% full)
        try {
          const idbList = await IDB.data.get(this._IDB_KEYS_LS);
          if (Array.isArray(idbList)) idbList.forEach(k => this._idbKeys.add(k));
        } catch {}
      }

      // Step 2: load all IDB-overflow data into _cache
      if (this._idbKeys.size > 0 && typeof IDB !== 'undefined') {
        try {
          const all = await IDB.data.getAll();
          for (const [k, v] of Object.entries(all)) {
            if (k === this._IDB_KEYS_LS) continue;  // skip the key list itself
            this._cache[k] = v;
            this._idbKeys.add(k);                   // ensure set is complete
          }
          console.log(`[DB] Loaded ${this._idbKeys.size} key(s) from IndexedDB:`, [...this._idbKeys].join(', '));
        } catch (e) {
          console.error('[DB] Failed to preload from IndexedDB', e);
        }
      }

      this._idbReady = true;
      window.dispatchEvent(new CustomEvent('db:ready'));
    })();
  },

  // Called by sync.js when Firestore/Drive writes data directly to localStorage.
  // IDB-overflow keys are NOT cleared — their cache entry IS the truth
  // (there is no localStorage copy to fall back to for those keys).
  invalidate(key) {
    // Tauri: localStorage is never written — the in-memory cache (HDD-backed)
    // IS the source of truth, exactly like IDB-overflow keys. sync.js already
    // updated the cache via _lsWrite() before calling invalidate(); deleting the
    // entry here would force _get() to fall back to the (empty) localStorage and
    // return [], blanking the list until the next HDD reload. So: no-op in Tauri.
    if (window.IS_TAURI) return;
    if (key) {
      if (!this._idbKeys.has(key)) delete this._cache[key];
    } else {
      // Full clear: preserve IDB-overflow entries
      for (const k of Object.keys(this._cache)) {
        if (!this._idbKeys.has(k)) delete this._cache[k];
      }
    }
  },

  // ─── SETTINGS ────────────────────────────────────────────────────────────────
  getSettings() {
    return this._getObj(this.K.SETTINGS, {
      companyName: 'เพียวจตุรพร',
      address: '21 หมู่ 2 ถนนถวัลย์ ตำบลบ้านพรุ อำเภอหาดใหญ่ จังหวัดสงขลา 90250',
      phone: '082-2965453',
      taxId: '0992000796640',
      logoText: '',
      showHeader: true,
      sessionTimeoutMin: 30,   // idle auto-logout (minutes). 0 = disabled
    });
  },
  saveSettings(s) { this._set(this.K.SETTINGS, s); },
  getReceivers() { const s = this.getSettings(); return Array.isArray(s.receivers) ? s.receivers : []; },
  saveReceivers(arr) { const s = this.getSettings(); s.receivers = arr; this.saveSettings(s); },
  getTransferAccounts() {
    // Stored in its own key (wt_transfer_accounts) so a settings sync from another device
    // can never wipe the list.  One-time migration: if the old location (settings.transferAccounts)
    // has data and the new key is empty, promote it automatically.
    const stored = this._getObj(this.K.TRANSFER_ACCOUNTS, null);
    if (Array.isArray(stored)) return stored;
    // Migration: pull from old settings location, save to new key, clear old location
    const s = this.getSettings();
    if (Array.isArray(s.transferAccounts) && s.transferAccounts.length > 0) {
      const migrated = s.transferAccounts;
      this._set(this.K.TRANSFER_ACCOUNTS, migrated);
      delete s.transferAccounts;
      this.saveSettings(s);
      console.log('[DB] Migrated transferAccounts → wt_transfer_accounts');
      return migrated;
    }
    return [];
  },
  saveTransferAccounts(arr) { this._set(this.K.TRANSFER_ACCOUNTS, arr); },

  // ─── PAYMENT METHODS ─────────────────────────────────────────────────────────
  getPayMethods() {
    const stored = this._getObj('wt_pay_methods', null);
    if (!stored || !stored.length) return ['เงินสด', 'โอน', 'เช็ค'];
    const cleaned = stored.filter(m => m && m.trim().length >= 2);
    if (cleaned.length !== stored.length) this._set('wt_pay_methods', cleaned);
    return cleaned.length ? cleaned : ['เงินสด', 'โอน', 'เช็ค'];
  },
  savePayMethods(arr) { this._set('wt_pay_methods', arr); },

  // ─── USERS ───────────────────────────────────────────────────────────────────
  getUsers() { return this._get(this.K.USERS); },
  saveUsers(u) { this._set(this.K.USERS, u); },
  getUserById(id) { return this.getUsers().find(u => u.id === id) || null; },
  getUserByUsername(u) { return this.getUsers().find(x => x.username === u) || null; },
  addUser(u) { const a = this.getUsers(); a.push(u); this.saveUsers(a); },
  updateUser(id, patch) {
    const a = this.getUsers();
    const i = a.findIndex(u => u.id === id);
    if (i >= 0) { a[i] = { ...a[i], ...patch }; this.saveUsers(a); return a[i]; }
    return null;
  },
  deleteUser(id) { this.saveUsers(this.getUsers().filter(u => u.id !== id)); },

  // ─── CUSTOMERS ───────────────────────────────────────────────────────────────
  getCustomers() { return this._get(this.K.CUSTOMERS); },
  saveCustomers(c) { this._set(this.K.CUSTOMERS, c); },
  getCustomerById(id) { return this.getCustomers().find(c => c.id === id) || null; },
  addCustomer(c) { const a = this.getCustomers(); a.push(c); this.saveCustomers(a); },
  updateCustomer(id, patch) {
    const a = this.getCustomers();
    const i = a.findIndex(c => c.id === id);
    if (i >= 0) { a[i] = { ...a[i], ...patch }; this.saveCustomers(a); return a[i]; }
    return null;
  },
  deleteCustomer(id) { this.saveCustomers(this.getCustomers().filter(c => c.id !== id)); },

  // Register a brand name against a customer record, keeping the brands array
  // and the legacy scalar brand field in sync.  Idempotent — safe to call even
  // if the brand is already present.  Centralises what was previously inline
  // mutation logic scattered across saveVersion() and similar callers.
  addBrandToCustomer(custId, brand) {
    if (!custId || !brand) return;
    const cust = this.getCustomerById(custId);
    if (!cust) return;
    const existing = Array.isArray(cust.brands) && cust.brands.length
      ? cust.brands
      : cust.brand ? [cust.brand] : [];
    if (existing.includes(brand)) return;          // already registered — no-op
    const updated = [...existing, brand];
    this.updateCustomer(custId, { brands: updated, brand: updated[0] });
  },

  // ─── BRAND/SIZE VERSIONS ─────────────────────────────────────────────────────
  getVersions()      { return this._get(this.K.VERSIONS); },
  saveVersions(v)    { this._set(this.K.VERSIONS, v); },
  addVersion(v)      { const a = this.getVersions(); a.unshift(v); this.saveVersions(a); },
  updateVersion(id, patch) {
    const a = this.getVersions();
    const i = a.findIndex(v => v.id === id);
    if (i >= 0) { a[i] = { ...a[i], ...patch }; this.saveVersions(a); return a[i]; }
    return null;
  },
  deleteVersion(id)  { this.saveVersions(this.getVersions().filter(v => v.id !== id)); },

  // ─── PRODUCTS ────────────────────────────────────────────────────────────────
  getProducts() { return this._get(this.K.PRODUCTS); },
  // Products in the admin-defined display order (order field; unset → last).
  // Use this for every product dropdown/list so the sequence is consistent app-wide.
  getProductsSorted() { return this.getProducts().slice().sort((a, b) => ((a.order ?? 1e9) - (b.order ?? 1e9))); },
  saveProducts(p) { this._set(this.K.PRODUCTS, p); },
  getProductById(id) { return this.getProducts().find(p => p.id === id) || null; },
  addProduct(p) { const a = this.getProducts(); a.push(p); this.saveProducts(a); },
  updateProduct(id, patch) {
    const a = this.getProducts();
    const i = a.findIndex(p => p.id === id);
    if (i >= 0) { a[i] = { ...a[i], ...patch }; this.saveProducts(a); return a[i]; }
    return null;
  },
  deleteProduct(id) { this.saveProducts(this.getProducts().filter(p => p.id !== id)); },

  // ─── PRICING ─────────────────────────────────────────────────────────────────
  getPricing() { return this._get(this.K.PRICING); },
  savePricing(p) { this._set(this.K.PRICING, p); },
  getPrice(productId, customerId, shippingMethod) {
    const list = this.getPricing();
    const exact = list.find(p => p.productId === productId && p.customerId === customerId && p.shippingMethod === shippingMethod);
    if (exact) return exact.price;
    const byCust = list.find(p => p.productId === productId && p.customerId === customerId && !p.shippingMethod);
    if (byCust) return byCust.price;
    const byShip = list.find(p => p.productId === productId && !p.customerId && p.shippingMethod === shippingMethod);
    if (byShip) return byShip.price;
    const def = list.find(p => p.productId === productId && !p.customerId && !p.shippingMethod);
    if (def) return def.price;
    const prod = this.getProductById(productId);
    return prod ? (prod.defaultPrice || 0) : 0;
  },

  // Return the matched pricing RULE object (same fallback chain as getPrice),
  // so callers can read its volume-tier fields (tierQty, tierPrice, tierBasis).
  getPricingRule(productId, customerId, shippingMethod) {
    const list = this.getPricing();
    return list.find(p => p.productId === productId && p.customerId === customerId && p.shippingMethod === shippingMethod)
        || list.find(p => p.productId === productId && p.customerId === customerId && !p.shippingMethod)
        || list.find(p => p.productId === productId && !p.customerId && p.shippingMethod === shippingMethod)
        || list.find(p => p.productId === productId && !p.customerId && !p.shippingMethod)
        || null;
  },

  // Apply a single volume tier to a base price: if the rule has tierQty>0 and a
  // tierPrice and the quantity reaches the threshold, return tierPrice; else base.
  applyTier(rule, basePrice, qty) {
    if (rule && rule.tierQty > 0 && rule.tierPrice != null && rule.tierPrice !== '' &&
        (parseFloat(qty) || 0) >= rule.tierQty) {
      return parseFloat(rule.tierPrice) || 0;
    }
    return basePrice;
  },
  upsertPrice(productId, customerId, shippingMethod, price) {
    const list = this.getPricing();
    const idx = list.findIndex(p =>
      p.productId === productId &&
      (p.customerId || '') === (customerId || '') &&
      (p.shippingMethod || '') === (shippingMethod || '')
    );
    const entry = { id: idx >= 0 ? list[idx].id : Utils.uuid(), productId, customerId: customerId || '', shippingMethod: shippingMethod || '', price: parseFloat(price) || 0 };
    if (idx >= 0) list[idx] = entry; else list.push(entry);
    this.savePricing(list);
  },
  deletePrice(id) { this.savePricing(this.getPricing().filter(p => p.id !== id)); },

  // ─── INVOICES ────────────────────────────────────────────────────────────────
  getInvoices() { return this._get(this.K.INVOICES); },
  saveInvoices(v) { this._set(this.K.INVOICES, v); },
  getInvoiceById(id) { return this.getInvoices().find(v => v.id === id) || null; },
  getInvoicesByNumber(num) { return this.getInvoices().filter(v => v.invoiceNumber === num); },
  // Same-page, same-customer duplicates under one invoice number — an edit writes a new
  // page record and is supposed to explicitly delete the old one from Firestore, but
  // that delete has occasionally still failed to land (documented live recurrence on
  // invoice 180769-001 — see saveInvoiceEdit()'s own comment). getInvoicesByNumber()
  // deliberately returns EVERYTHING, because deletion/cleanup flows need the full raw
  // list. Anything that DISPLAYS a record's content, or uses one as the basis for
  // further edits (view, print, the edit form, editCount/editHistory/printCount
  // metadata), must call this instead: it collapses each (customerId, page) group down
  // to the highest-editCount record, so a stale pre-edit page is never shown, printed,
  // double-counted toward printCount, or used to seed the next edit's metadata.
  // Ordinary multi-page invoices are unaffected — distinct page numbers never share a
  // group — and a genuine cross-customer collision is unaffected too, since different
  // customerId means a different group.
  getCurrentPagesByNumber(num) {
    const all = this.getInvoicesByNumber(num);
    const groups = new Map();
    for (const p of all) {
      const key = (p.customerId || '') + '|' + (p.page || 1);
      const cur = groups.get(key);
      if (!cur || (p.editCount || 0) > (cur.editCount || 0)) groups.set(key, p);
    }
    return [...groups.values()].sort((a, b) => (a.page || 1) - (b.page || 1));
  },
  // One representative record per invoice NUMBER, for list views that render one row per
  // number — Map<invoiceNumber, record>. Same intent as getCurrentPagesByNumber() (an edit
  // writes new page records with new ids and the old ones are supposed to be deleted from
  // Firestore; that delete has repeatedly failed to land — confirmed on 180769-001,
  // 220769-007, 070869-001, 150869-004 — leaving both, so picking array-order-first shows
  // the STALE pre-edit total). Built in ONE pass instead of calling
  // getCurrentPagesByNumber() per number, which would rescan the whole array each time
  // (O(n²) — see the pricing.html per-row-scan lesson in CLAUDE.md).
  //
  // Replacement requires the SAME customer AND page: on a collided number (one number, two
  // customers) the first customer's record legitimately holds the row, and the list pages
  // surface the collision separately. A normal multi-page invoice is unaffected — its pages
  // differ by page number, so the condition never fires and first-seen still wins, and
  // every page carries the same totalAmount anyway.
  //
  // invoices.html and payments.html must BOTH use this. payments.html having its own
  // first-seen-wins copy is exactly how it kept showing pre-edit amounts for four releases
  // after invoices.html was fixed (v1.0.202).
  currentInvoiceRowMap(invoices) {
    const seen = new Map();
    for (const inv of (invoices || this.getInvoices())) {
      const cur = seen.get(inv.invoiceNumber);
      if (!cur) { seen.set(inv.invoiceNumber, inv); continue; }
      if (cur.customerId === inv.customerId && (cur.page || 1) === (inv.page || 1)
          && (inv.editCount || 0) > (cur.editCount || 0)) {
        seen.set(inv.invoiceNumber, inv);
      }
    }
    return seen;
  },

  // Paid-amount lookup for list views: Map keyed `invoiceNumber|customerId` → paid total.
  // Use with paidForInvoice() below. Two things a hand-rolled sum in a render function
  // keeps getting wrong, both already fixed once and then re-broken by duplication:
  //   • keyed WITH customerId (v1.0.198) — on a collided number, summing by number alone
  //     credits one customer's payments to the other's invoice, reading as settled when
  //     nothing was paid;
  //   • effectivePaymentAmount, not raw p.amount — an overpayment already cut to another
  //     invoice must not still count in full here, or the same money is counted twice.
  // Cancelled payments and un-cleared cheques are excluded, matching getInvoicePaidAmount.
  invoicePaidMap() {
    const map = {};
    for (const p of this.getPayments()) {
      if (p.cancelled || this.isChequePending(p)) continue;
      const key = p.invoiceNumber + '|' + (p.customerId || '');
      map[key] = (map[key] || 0) + this.effectivePaymentAmount(p);
    }
    return map;
  },
  paidForInvoice(map, inv) { return map[inv.invoiceNumber + '|' + (inv.customerId || '')] || 0; },

  // ── Non-cash settlement per invoice (v1.0.261) ──────────────────────────────
  // Carry-forwards and write-offs CLOSE an invoice without any money arriving (see
  // isNonCashPayment). The list showed them as plain "ชำระแล้ว", indistinguishable
  // from a cash payment: live data has 141169-006 reading ชำระแล้ว at ฿29,299.10 with
  // ฿0 actually received, the whole debt having moved to 241169-005.
  //
  // Keyed exactly like invoicePaidMap so a render can read both without rescanning the
  // payments array per row — the O(rows x payments) trap documented in CLAUDE.md.
  // carriedTo names the invoice the debt moved to, for the badge.
  invoiceNonCashMap() {
    const map = {};
    for (const p of this.getPayments()) {
      if (p.cancelled || this.isChequePending(p) || !this.isNonCashPayment(p)) continue;
      const key = p.invoiceNumber + '|' + (p.customerId || '');
      const e = map[key] || (map[key] = { amount: 0, carriedTo: null });
      e.amount += this.effectivePaymentAmount(p);
      if (p.carryForwardTo && !e.carriedTo) e.carriedTo = p.carryForwardTo;
    }
    return map;
  },
  nonCashForInvoice(map, inv) {
    return map[inv.invoiceNumber + '|' + (inv.customerId || '')] || { amount: 0, carriedTo: null };
  },

  // A few satang carried as a rounding remainder is effectively paid — labelling that
  // as a carry-forward would be noise on five of the six in live data. Only a real
  // share of the invoice earns the distinct badge.
  _CARRY_MIN_FRAC: 0.01,
  isCarriedForward(total, nonCash) {
    return !!(nonCash && nonCash.carriedTo && total > 0 &&
              nonCash.amount > total * this._CARRY_MIN_FRAC);
  },

  addInvoice(v) { const a = this.getInvoices(); a.unshift(v); this.saveInvoices(a); },
  updateInvoice(id, patch) {
    const a = this.getInvoices();
    const i = a.findIndex(v => v.id === id);
    if (i >= 0) { a[i] = { ...a[i], ...patch }; this.saveInvoices(a); return a[i]; }
    return null;
  },
  deleteInvoice(id) { this.saveInvoices(this.getInvoices().filter(v => v.id !== id)); },

  // ─── VOID / RESTORE (soft-cancel — keeps the record for audit, unlike deleteInvoice) ──
  // Applies to every page of the invoice number (mirrors deleteInvoice's whole-number scope).
  // Reverses cap-stock deductions by SOFT-voiding the deduction records (not deleting them),
  // so restoreInvoice() can put back the exact original quantities instead of recomputing
  // from current product↔cap-color mappings, which may have changed since.
  cancelInvoice(invNum, { by, byUser, reason } = {}) {
    const all = this.getInvoices();
    const now = new Date().toISOString();
    let changed = false;
    for (const inv of all) {
      if (inv.invoiceNumber !== invNum || inv.cancelled) continue;
      inv.cancelled       = true;
      inv.cancelledAt     = now;
      inv.cancelledBy     = by || '';
      inv.cancelledByUser = byUser || '';
      inv.cancelReason    = reason || '';
      changed = true;
    }
    if (changed) this.saveInvoices(all);
    this.voidCapDeductionsByInvoice(invNum);
    return changed;
  },
  restoreInvoice(invNum, { by, byUser } = {}) {
    const all = this.getInvoices();
    let changed = false;
    for (const inv of all) {
      if (inv.invoiceNumber !== invNum || !inv.cancelled) continue;
      inv.cancelled       = false;
      inv.restoredAt      = new Date().toISOString();
      inv.restoredBy      = by || '';
      inv.restoredByUser  = byUser || '';
      changed = true;
    }
    if (changed) this.saveInvoices(all);
    this.restoreCapDeductionsByInvoice(invNum);
    return changed;
  },

  generateInvoiceNumber() {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yy = String((now.getFullYear() + 543) % 100).padStart(2, '0');
    const dateKey = `${now.getFullYear()}-${mm}-${dd}`;
    const counters = this._getObj(this.K.COUNTER, {});
    counters[dateKey] = (counters[dateKey] || 0) + 1;
    this._set(this.K.COUNTER, counters);
    return `${dd}${mm}${yy}-${String(counters[dateKey]).padStart(3, '0')}`;
  },

  peekNextInvoiceNumber() {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yy = String((now.getFullYear() + 543) % 100).padStart(2, '0');
    const dateKey = `${now.getFullYear()}-${mm}-${dd}`;
    const counters = this._getObj(this.K.COUNTER, {});
    const next = (counters[dateKey] || 0) + 1;
    return `${dd}${mm}${yy}-${String(next).padStart(3, '0')}`;
  },

  // ── Date-aware invoice numbering ───────────────────────────────────────────
  // The number prefix (DDMMYY, BE year) follows the chosen invoice DATE, not
  // "today". The running NNN continues from the highest existing number on that
  // date (covers PDF imports too) and the per-date counter — whichever is larger.
  _invNumParts(isoDate) {
    let y, m, dd;
    if (isoDate && /^\d{4}-\d{2}-\d{2}/.test(isoDate)) {
      [y, m, dd] = isoDate.slice(0, 10).split('-');
    } else {
      const d = new Date();
      y = String(d.getFullYear()); m = String(d.getMonth() + 1).padStart(2, '0'); dd = String(d.getDate()).padStart(2, '0');
    }
    const yy = String((parseInt(y, 10) + 543) % 100).padStart(2, '0');
    return { dd, mm: m, yy, dateKey: `${y}-${m}-${dd}`, prefix: `${dd}${m}${yy}-` };
  },
  _maxRunningForPrefix(prefix) {
    let max = 0;
    for (const inv of this.getInvoices()) {
      const n = inv.invoiceNumber || '';
      if (n.indexOf(prefix) === 0) {
        const run = parseInt(n.slice(prefix.length), 10);
        if (!isNaN(run) && run > max) max = run;
      }
    }
    return max;
  },
  peekNextInvoiceNumberForDate(isoDate) {
    const { prefix, dateKey } = this._invNumParts(isoDate);
    const counters = this._getObj(this.K.COUNTER, {});
    const next = Math.max(counters[dateKey] || 0, this._maxRunningForPrefix(prefix)) + 1;
    return `${prefix}${String(next).padStart(3, '0')}`;
  },
  generateInvoiceNumberForDate(isoDate) {
    const { prefix, dateKey } = this._invNumParts(isoDate);
    const counters = this._getObj(this.K.COUNTER, {});
    const next = Math.max(counters[dateKey] || 0, this._maxRunningForPrefix(prefix)) + 1;
    counters[dateKey] = next;
    this._set(this.K.COUNTER, counters);
    return `${prefix}${String(next).padStart(3, '0')}`;
  },

  // The n-th candidate number for a date WITHOUT consuming the counter, so a caller can
  // walk candidates while asking the server whether each is already taken
  // (Sync.reserveFreeInvoiceNumber). offset 0 == what generateInvoiceNumberForDate would
  // have returned. Everything here is derived from LOCAL data — the server check is what
  // makes it trustworthy; see Sync.invoiceNumberOwners().
  invoiceNumberCandidate(isoDate, offset = 0) {
    const { prefix, dateKey } = this._invNumParts(isoDate);
    const counters = this._getObj(this.K.COUNTER, {});
    const next = Math.max(counters[dateKey] || 0, this._maxRunningForPrefix(prefix)) + 1 + (offset || 0);
    return `${prefix}${String(next).padStart(3, '0')}`;
  },

  // Highest run number THIS DEVICE knows about for a date — the floor a server-side
  // reservation must not drop below. Same inputs as invoiceNumberCandidate(), without
  // the +1.
  localFloorRunForDate(isoDate) {
    const { prefix, dateKey } = this._invNumParts(isoDate);
    const counters = this._getObj(this.K.COUNTER, {});
    return Math.max(counters[dateKey] || 0, this._maxRunningForPrefix(prefix));
  },

  // Consume the counter up to the number actually used, so it is never handed out again.
  // Pairs with invoiceNumberCandidate(); together they are generateInvoiceNumberForDate()
  // split into "choose" and "commit".
  commitInvoiceNumber(isoDate, invoiceNumber) {
    const { prefix, dateKey } = this._invNumParts(isoDate);
    if (!invoiceNumber || invoiceNumber.indexOf(prefix) !== 0) return;
    const run = parseInt(invoiceNumber.slice(prefix.length), 10);
    if (isNaN(run)) return;
    const counters = this._getObj(this.K.COUNTER, {});
    if ((counters[dateKey] || 0) < run) {
      counters[dateKey] = run;
      this._set(this.K.COUNTER, counters);
    }
  },

  // Price valid AS OF a given date, from the wt_price_history timeline.
  // Same fallback chain as getPrice (exact → by customer → by shipping →
  // default), but each level uses the latest history entry on/before the date.
  // Falls back to the current getPrice if no history exists before that date.
  getPriceAsOf(productId, customerId, shippingMethod, isoDate) {
    if (!isoDate) return this.getPrice(productId, customerId, shippingMethod);
    const cutoff = isoDate.slice(0, 10) + 'T23:59:59.999';
    const hist = this.getPriceHistory();
    const latestFor = (cid, ship) => {
      let best = null;
      for (const h of hist) {
        if (h.productId !== productId) continue;
        if ((h.customerId || '') !== (cid || '')) continue;
        if ((h.shippingMethod || '') !== (ship || '')) continue;
        const at = (h.changedAt || '').slice(0, 23);
        if (at && at <= cutoff && (!best || at > best.at)) best = { at, price: h.price };
      }
      return best ? best.price : null;
    };
    let p = latestFor(customerId, shippingMethod);
    if (p == null) p = latestFor(customerId, '');
    // ราคากลาง (ทุกลูกค้า) was retired in v1.0.235 — the history keeps every old standard
    // price forever, so falling back to it would keep charging a retired price. Only fall
    // back while a standard RULE for this product still exists (i.e. before an admin runs
    // the conversion on pricing.html); afterwards a customer without a price has none.
    const hasStd = this.getPricing().some(r => r && r.productId === productId && !r.customerId);
    if (p == null && hasStd) p = latestFor('', shippingMethod);
    if (p == null && hasStd) p = latestFor('', '');
    return (p != null) ? p : this.getPrice(productId, customerId, shippingMethod);
  },

  // ─── PAYMENTS ────────────────────────────────────────────────────────────────
  getPayments() { return this._get(this.K.PAYMENTS); },
  savePayments(p) { this._set(this.K.PAYMENTS, p); },
  getPaymentsByInvoice(invoiceNumber) {
    return this.getPayments().filter(p => p.invoiceNumber === invoiceNumber);
  },
  getPaymentsByCustomer(customerId) {
    return this.getPayments().filter(p => p.customerId === customerId);
  },
  // Stamps invoiceEditCount — WHICH VERSION of the invoice this payment was recorded
  // against — so a later edit that moves the total can be told apart from a genuine
  // under/overpayment. Purely descriptive: getInvoicePaidAmount() still counts every
  // payment regardless of version, because the money really did change hands.
  // Stamped centrally here so all callers (payments.html, excel-import, and db.js's own
  // carryForwardOwedBalance/writeOffRemainder) get it without their own edit.
  // An explicit value on `p` wins, for any caller that already knows the version.
  addPayment(p) {
    const a = this.getPayments();
    if (p && p.invoiceEditCount == null && p.invoiceNumber) {
      const pgs = this.getCurrentPagesByNumber(p.invoiceNumber);
      const pg  = (p.customerId && pgs.find(x => x.customerId === p.customerId)) || pgs[0];
      if (pg) p = { ...p, invoiceEditCount: pg.editCount || 0 };
    }
    a.unshift(p);
    this.savePayments(a);
  },
  updatePayment(id, patch) {
    const a = this.getPayments();
    const i = a.findIndex(p => p.id === id);
    if (i >= 0) { a[i] = { ...a[i], ...patch }; this.savePayments(a); return a[i]; }
    return null;
  },
  deletePayment(id) { this.savePayments(this.getPayments().filter(p => p.id !== id)); },

  // Delete image refs that are no longer referenced by ANY current invoice or
  // payment. Call this AFTER saveInvoices()/savePayments() have already removed
  // the doomed records, passing the candidate refs gathered from those records
  // BEFORE deletion — multi-invoice payments can share the exact same "img:<id>"
  // ref (one upload, reused across every payment in the batch, see payments.html
  // multiPaySave's sharedTransferImg/sharedChequeImg), so a ref is only actually
  // deleted once nothing still-current points at it. Requires image-store.js
  // (window.Images) to be loaded on the page; no-ops otherwise.
  async deleteOrphanedImages(candidateRefs) {
    if (typeof Images === 'undefined' || !candidateRefs || !candidateRefs.length) return 0;
    const stillUsed = new Set();
    this.getInvoices().forEach(i => { if (i.signedImage) stillUsed.add(i.signedImage); });
    this.getPayments().forEach(p => {
      if (p.transferImage) stillUsed.add(p.transferImage);
      if (p.chequeImage)   stillUsed.add(p.chequeImage);
      if (p.signedImage)   stillUsed.add(p.signedImage);
      (p.imageHistory || []).forEach(h => { if (h.image) stillUsed.add(h.image); });
    });
    const toDelete = [...new Set(candidateRefs)].filter(r => Images.isRef(r) && !stillUsed.has(r));
    await Promise.all(toDelete.map(r => Images.del(r).catch(() => {})));
    return toDelete.length;
  },

  // A cheque payment only counts toward "paid" once it's cleared — chequeCleared
  // is explicitly set to false when a cheque payment is recorded (see
  // payments.html collectPaymentData/multiPaySave) and flipped to true (with
  // clearedDate) via markChequeCleared(). Legacy payments predating this
  // feature never had the field at all, so chequeCleared === false (strict)
  // is required here, NOT !== true — that would also exclude every legacy
  // cheque payment and every non-cheque payment, silently breaking every
  // paid-amount total across the app.
  isChequePending(p) {
    return p.method === 'เช็ค' && p.chequeCleared === false;
  },

  // A payment's amount minus whatever's been cut away to OTHER invoices via
  // the overpay-allocation flow (payments.html applyOverpayToOutstanding /
  // autoApplyOverpay). The original amount is never rewritten — it stays the
  // true record of what the customer actually transferred that day, for
  // print/audit — but only the un-allocated remainder counts toward THIS
  // invoice's paid total. Without this, cutting an overpayment to another
  // invoice created a new payment record there WITHOUT reducing the source,
  // so the same excess was counted twice system-wide (source stayed
  // "overpaid" forever while target correctly reduced) — inflating every
  // paid-amount total that touches either invoice: dashboard, reports,
  // customers.html balance cards, invoice-create's balance table, and every
  // invoice's paid/unpaid status.
  effectivePaymentAmount(p) {
    return Math.max(0, (parseFloat(p.amount) || 0) - (parseFloat(p.allocatedOut) || 0));
  },

  // True when one invoice NUMBER is shared by two DIFFERENT customers. That should
  // never happen, but generateInvoiceNumberForDate() allocates from local data only
  // (local counter + a scan of local getInvoices()) with no server-side reservation,
  // so a device whose local copy lags can hand out a number another device already
  // used. Four such numbers exist in production (180669-209, 300669-209, 270369-203,
  // 280169-206). Multi-page invoices legitimately share a number, so nothing else in
  // the app flags this.
  _numberHasMultipleOwners(invoiceNumber) {
    let first;
    for (const i of this.getInvoices()) {
      if (i.invoiceNumber !== invoiceNumber) continue;
      if (first === undefined) first = i.customerId;
      else if (i.customerId !== first) return true;
    }
    return false;
  },

  // Pass `customerId` whenever you have the invoice in hand. On a collided number the
  // number alone does not identify an invoice, and since payments are looked up BY
  // NUMBER one customer's payment was settling the other customer's invoice — silently
  // understating what was owed (฿33,986.65 across เมขลา / ทรัพย์มณี / บูรพา when this
  // was found). Payments always carry customerId (verified: 1,274/1,274 populated and
  // every one matching an invoice record on its number), so scoping is reliable.
  // Numbers with a single owner are untouched, so omitting customerId keeps the exact
  // previous behaviour everywhere except those few numbers.
  getInvoicePaidAmount(invoiceNumber, customerId) {
    let ps = this.getPaymentsByInvoice(invoiceNumber)
      .filter(p => !p.cancelled && !this.isChequePending(p));
    if (customerId && ps.length && this._numberHasMultipleOwners(invoiceNumber)) {
      ps = ps.filter(p => p.customerId === customerId);
    }
    return ps.reduce((s, p) => s + this.effectivePaymentAmount(p), 0);
  },

  // ── Is this invoice number still owed? (v1.0.252) ────────────────────────────
  // Invoice totals are summed from line totals in binary floating point, so a total
  // that is exactly 11426.74 in decimal can be stored as 11426.740000000002, while the
  // payment is recorded from the DISPLAYED figure, 11426.74. A bare `paid < total` is
  // then true by 1.8e-12 and the invoice shows as unpaid forever.
  //
  // Measured on live data: 17 fully-settled invoice numbers were "unpaid" this way,
  // with gaps between 2e-13 and 1.2e-10 baht. reports.html even printed a red
  // "ค้าง ฿0.00" badge for them, and customers.html disagreed with itself — the card's
  // COUNT used a bare `<` while the list under it used `rem > 0.01`.
  //
  // getCustomerBalance, the payments screen and the dashboard already compared against
  // _PAID_EPS; these helpers exist so every screen asks the SAME question, instead of
  // each call site inventing its own tolerance or forgetting one.
  //
  // _PAID_EPS is half a satang: below any amount that can be invoiced or paid in THB,
  // and far above the ~1e-10 that float arithmetic produces at these magnitudes.
  _PAID_EPS: 0.005,

  // Signed remainder for an invoice NUMBER: positive = still owed, negative = overpaid.
  // Picks the representative page with _isBetterInvoiceRep — never find(page === 1),
  // which returns whichever record sync loaded first and can be a stale pre-edit total.
  invoiceDue(invoiceNumber, customerId) {
    const pages = this.getInvoices().filter(i =>
      i.invoiceNumber === invoiceNumber && !i.cancelled &&
      (!customerId || i.customerId === customerId));
    let rep = null;
    for (const i of pages) if (this._isBetterInvoiceRep(rep, i)) rep = i;
    if (!rep) return 0;
    const total = parseFloat(rep.totalAmount) || 0;
    return total - this.getInvoicePaidAmount(invoiceNumber, rep.customerId);
  },

  isInvoiceUnpaid(invoiceNumber, customerId) {
    return this.invoiceDue(invoiceNumber, customerId) > this._PAID_EPS;
  },

  // The invoice total that was live at version `ec`. editHistory[i].previous.totalAmount
  // is the total BEFORE edit i+1 — i.e. the total AT version i — and the record itself
  // holds the total at the latest version. See saveInvoiceEdit() in invoice-create.html.
  totalAtEditCount(inv, ec) {
    if (!inv) return 0;
    const hist = inv.editHistory || [];
    const i = Math.max(0, parseInt(ec) || 0);
    if (i < hist.length && hist[i] && hist[i].previous) {
      return parseFloat(hist[i].previous.totalAmount) || 0;
    }
    return parseFloat(inv.totalAmount) || 0;
  },

  // Why is this invoice's balance non-zero? Returns null when it is settled, when the
  // invoice was never edited, or when the total never actually moved — in all of those
  // a diff is a genuine under/overpayment and needs no explaining. Otherwise reports the
  // total that was live when the money was recorded, so the UI can say "paid in full
  // against the old total" instead of implying the customer owes an amount they were
  // never billed. Descriptive only — no money calculation consumes this.
  //   editCaused true  → payments exactly settle the version they were made against
  //              false → a real shortfall/excess existed at that version too
  explainInvoiceDiff(invoiceNumber, customerId) {
    const pages = this.getCurrentPagesByNumber(invoiceNumber);
    const inv = (customerId && pages.find(p => p.customerId === customerId)) || pages[0];
    if (!inv) return null;
    const currentTotal = parseFloat(inv.totalAmount) || 0;
    const paid = this.getInvoicePaidAmount(invoiceNumber, customerId);
    const diff = currentTotal - paid;
    if (Math.abs(diff) <= 0.005) return null;
    if (!(inv.editCount > 0)) return null;

    let ps = this.getPaymentsByInvoice(invoiceNumber)
      .filter(p => !p.cancelled && !this.isChequePending(p));
    if (customerId && ps.length && this._numberHasMultipleOwners(invoiceNumber)) {
      ps = ps.filter(p => p.customerId === customerId);
    }
    if (!ps.length) return null;

    // Payments predating the stamp read as version 0 (the original), per the chosen
    // migration rule. Where payments span versions the newest stamp is the one the
    // customer was last billed at.
    const paidVersion = ps.reduce((m, p) => Math.max(m, parseInt(p.invoiceEditCount) || 0), 0);
    const oldTotal = this.totalAtEditCount(inv, paidVersion);
    if (Math.abs(oldTotal - currentTotal) <= 0.005) return null;

    return {
      editCaused: Math.abs(oldTotal - paid) <= 0.005,
      oldTotal, currentTotal, paid, diff,
      editCount: inv.editCount || 0,
      paidVersion,
    };
  },

  // Record that `amount` of `paymentId`'s excess was cut to `targetInvNum`.
  // Appends to the audit trail (allocations[]) rather than mutating amount —
  // recomputes allocatedOut from the full list so repeated cuts accumulate
  // correctly regardless of call order.
  recordOverpayAllocation(paymentId, targetInvNum, amount) {
    const p = this.getPayments().find(x => x.id === paymentId);
    if (!p) return null;
    const allocations = [...(p.allocations || []), {
      invoiceNumber: targetInvNum, amount, at: new Date().toISOString()
    }];
    const allocatedOut = allocations.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
    return this.updatePayment(paymentId, { allocations, allocatedOut });
  },

  // Pulls `amount` of already-recorded credit away from sourceInvNum's payment(s)
  // and marks it allocated to targetInvNum, via recordOverpayAllocation — same
  // mechanism the payments.html overpay-cut flow uses, but for invoice-create's
  // "เพิ่มที่เลือกลงใบใหม่" balance-bar button, which folds an old overpaid
  // balance into a NEW invoice's total as a discount line instead of a separate
  // payment record. Without this, that button only shrank the new invoice's
  // total — the source invoice's own paid amount never changed, so the same
  // credit kept reappearing on the balance bar for every future invoice.
  // Spreads across the source invoice's payments oldest-first if the credit
  // spans more than one. Returns the amount actually allocated (may be less
  // than requested if the source has less available credit than expected).
  allocateOverpayCredit(sourceInvNum, targetInvNum, amount) {
    let remaining = amount;
    const pays = this.getPaymentsByInvoice(sourceInvNum)
      .filter(p => !p.cancelled && !this.isChequePending(p))
      .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    for (const p of pays) {
      if (remaining <= 0.005) break;
      const avail = this.effectivePaymentAmount(p);
      if (avail <= 0.005) continue;
      const take = Math.min(avail, remaining);
      this.recordOverpayAllocation(p.id, targetInvNum, take);
      remaining -= take;
    }
    return amount - remaining;
  },

  // A payment record with NO real money behind it — it exists purely to mark an
  // invoice's own debt as administratively retired because that debt was folded into
  // a DIFFERENT invoice's total instead. See carryForwardOwedBalance() below.
  isCarryForwardPayment(p) { return !!p.carryForward; },

  // Which MACHINE created a record, stamped at creation as ordinary app data alongside
  // createdBy (the user). Sync's own _by/_byName metadata cannot answer this: it records
  // the last device to WRITE a doc, so any later re-push overwrites it — and worse, the
  // device id itself used to travel between machines through the Local Folder Sync mirror,
  // which left three users across several devices all reporting as one id / "ASUS".
  // Stamped here it is immutable, survives re-pushes, and is queryable afterwards.
  creatorDeviceFields() {
    let id = '', name = '';
    // window.Sync throughout, not a bare `Sync` — consistent with the guard, and it keeps
    // this callable from anywhere without depending on the global being in scope.
    try { id = (window.Sync && window.Sync._deviceId) || ''; } catch (e) {}
    try {
      name = (window.Sync && typeof window.Sync._deviceName === 'function')
        ? (window.Sync._deviceName() || '') : '';
    } catch (e) { name = ''; }
    return { createdDevice: id, createdDeviceName: name };
  },

  // A remainder the customer will never pay, forgiven. Like carryForward it settles the
  // invoice without money changing hands — see isNonCashPayment.
  isWriteOffPayment(p) { return !!p.writeOff; },

  // Settles an invoice but is NOT money received. Both kinds must count toward
  // getInvoicePaidAmount (the invoice really is closed) and must NOT count toward income.
  // Before this existed nothing outside db.js/invoice-create.html knew about carryForward
  // at all, so every carry-forward was silently reported as revenue.
  isNonCashPayment(p) { return !!p.carryForward || !!p.writeOff; },

  // Cash actually received against an invoice — getInvoicePaidAmount minus the non-cash
  // entries. Use THIS for revenue/income figures and getInvoicePaidAmount for settlement;
  // conflating them is what made write-offs and carry-forwards look like takings.
  getInvoiceCashReceived(invoiceNumber, customerId) {
    let ps = this.getPaymentsByInvoice(invoiceNumber)
      .filter(p => !p.cancelled && !this.isChequePending(p) && !this.isNonCashPayment(p));
    if (customerId && ps.length && this._numberHasMultipleOwners(invoiceNumber)) {
      ps = ps.filter(p => p.customerId === customerId);
    }
    return ps.reduce((s, p) => s + this.effectivePaymentAmount(p), 0);
  },

  // ── Rounding ────────────────────────────────────────────────────────────────
  // The two directions are deliberately asymmetric, because the money is:
  //   under-paid → the shortfall was NEVER received, so forgiving it must not create
  //                income. A non-cash payment closes the invoice. (writeOffRemainder)
  //   over-paid  → the excess WAS received and is already recorded as a real payment,
  //                so it stays income; only the invoice total needs to rise to meet it.
  //                (roundUpInvoice — writes no payment at all)
  writeOffRemainder(invNum, custId, amount, { by, byUser, reason } = {}) {
    if (!(amount > 0.005)) return null;
    const p = {
      id: Utils.uuid(),
      invoiceNumber: invNum,
      customerId: custId,
      method: 'ตัดเศษ',
      amount,
      writeOff: true,
      writeOffReason: reason || '',
      notes: reason ? `ตัดเศษ: ${reason}` : 'ตัดเศษ (ไม่นับเป็นรายได้)',
      payDate: new Date().toISOString().slice(0, 10),
      createdAt: new Date().toISOString(),
      createdBy: by,
      createdByUser: byUser,
      imageHistory: [],
    };
    this.addPayment(p);
    return p;
  },

  // Raises the invoice total to meet what was actually paid. Applied to EVERY current
  // page: each page of a multi-page invoice carries the same whole-invoice totalAmount,
  // so updating only page 1 would leave the pages disagreeing. Stale duplicate records
  // are excluded via getCurrentPagesByNumber so a failed-delete leftover isn't touched.
  roundUpInvoice(invNum, custId, amount, { by, byUser, reason } = {}) {
    if (!(amount > 0.005)) return null;
    const pages = this.getCurrentPagesByNumber(invNum)
      .filter(p => !custId || p.customerId === custId);
    if (!pages.length) return null;
    const at = new Date().toISOString();
    let updated = null;
    for (const pg of pages) {
      updated = this.updateInvoice(pg.id, {
        totalAmount:   (parseFloat(pg.totalAmount) || 0) + amount,
        roundUpAdjust: (parseFloat(pg.roundUpAdjust) || 0) + amount,
        roundUpAt:     at,
        roundUpBy:     byUser,
        roundUpReason: reason || '',
      }) || updated;
    }
    return updated;
  },

  // Mirror of allocateOverpayCredit(), for the OWED side. Adding a ค้างชำระ balance
  // onto a new invoice via invoice-create.html's "เพิ่มที่เลือกลงใบใหม่" button folds
  // the old debt into the NEW invoice's total as a memo line (billing the customer
  // again for it there) — but unlike the overpaid case, there is no existing payment
  // to reallocate; the source invoice is simply underpaid. Without this, the source
  // invoice kept showing as owed forever (inflating every balance figure
  // indefinitely) while the SAME debt was now also billed on the new invoice — a real
  // double-billing risk if anyone later paid the source invoice directly too.
  //
  // Creates a payment record with NO cash behind it — amount is the debt being
  // retired, not money received — tagged carryForward:true / carryForwardTo so it
  // reads clearly as a non-cash transfer (not a receipt) everywhere a payment method
  // is shown (print, history). getInvoicePaidAmount() counts it like any other
  // payment, which is the whole point: it settles the source invoice's own balance.
  // System-wide the customer's total owed is unchanged by this — it is simply
  // consolidated onto the new invoice number instead of split across two.
  carryForwardOwedBalance(sourceInvNum, sourceCustId, targetInvNum, amount, by, byUser) {
    if (!(amount > 0.005)) return null;
    const p = {
      id: Utils.uuid(),
      invoiceNumber: sourceInvNum,
      customerId: sourceCustId,
      method: 'ยกยอดไปใบใหม่',
      amount,
      carryForward: true,
      carryForwardTo: targetInvNum,
      notes: `ยกยอดค้างชำระไปใบกำกับ ${targetInvNum}`,
      payDate: new Date().toISOString().slice(0, 10),
      createdAt: new Date().toISOString(),
      createdBy: by,
      createdByUser: byUser,
      imageHistory: [],
    };
    this.addPayment(p);
    return p;
  },

  // Finds every balance that was folded onto a NEWER invoice via invoice-create's
  // "เพิ่มที่เลือกลงใบใหม่" button but whose SOURCE invoice was never retired — the memo
  // line ("ค้างชำระ X" / "ชำระเกิน X") sits on some other invoice, yet X itself still
  // shows an outstanding balance, so the same money is counted in both places. Only
  // possible for additions made BEFORE the retirement mechanism existed for that type
  // (overpaid: v1.0.194, owed: v1.0.203) — anything folded since is retired at save time
  // and so never turns up here. Used by the Settings cleanup tool.
  //
  // Grouped by SOURCE number, not per memo line: if the same source was folded onto two
  // different invoices, its debt is still only owed once, and summing then capping (below)
  // handles that without double-settling.
  //
  // settleAmount is deliberately min(|folded|, |current|). If part of the source was paid
  // directly after it was folded, settling the full folded amount would overshoot the
  // invoice into a phantom credit; capping leaves any genuine remainder outstanding.
  // Signs must agree — a source folded as owed but now sitting overpaid (or vice versa) is
  // ambiguous, so it goes to `skipped` rather than being guessed at and silently dropped.
  findStaleFoldedBalances() {
    const invoices = this.getInvoices().filter(i => !i.cancelled);
    const byNum = {};
    invoices.forEach(inv => {
      (inv.items || []).forEach(it => {
        const m = /^(?:ค้างชำระ|ชำระเกิน) (.+)$/.exec(it.name || '');
        if (!m) return;
        const src = m[1];
        if (src === inv.invoiceNumber) return;   // self-reference — meaningless
        const e = byNum[src] || (byNum[src] = { folded: 0, targets: [], newestTarget: null, newestAt: null });
        e.folded += parseFloat(it.total) || 0;
        if (e.targets.indexOf(inv.invoiceNumber) === -1) e.targets.push(inv.invoiceNumber);
        if (!e.newestAt || new Date(inv.createdAt || 0) > new Date(e.newestAt)) {
          e.newestAt = inv.createdAt;
          e.newestTarget = inv.invoiceNumber;
        }
      });
    });

    const rows = [], skipped = [];
    Object.keys(byNum).forEach(src => {
      const e = byNum[src];
      // v1.0.243 — deterministic representative; see _isBetterInvoiceRep below.
      let pg1 = null;
      for (const i of invoices) if (i.invoiceNumber === src && this._isBetterInvoiceRep(pg1, i)) pg1 = i;
      if (!pg1) return;                          // source gone/cancelled — nothing to settle
      const total   = parseFloat(pg1.totalAmount) || 0;
      const current = total - this.getInvoicePaidAmount(src, pg1.customerId);
      if (Math.abs(current) <= 0.005) return;    // already retired — the healthy case
      const cust = this.getCustomerById(pg1.customerId);
      const row = {
        sourceNum: src, targetNum: e.newestTarget, targets: e.targets,
        custId: pg1.customerId, custName: cust ? cust.name : '(ไม่พบลูกค้า)',
        folded: e.folded, current, isOwed: current > 0,
        settleAmount: 0, mismatch: false,
      };
      if ((e.folded > 0) !== (current > 0)) { skipped.push(row); return; }
      row.settleAmount = Math.min(Math.abs(e.folded), Math.abs(current));
      row.mismatch = Math.abs(Math.abs(e.folded) - Math.abs(current)) > 0.005;
      rows.push(row);
    });
    return { rows, skipped };
  },

  // Retires ONE row from findStaleFoldedBalances() using the very same primitives a live
  // invoice save uses — no separate accounting path to drift out of step. Returns the
  // amount actually settled (allocateOverpayCredit may settle less than asked if the
  // source's payments hold less spare credit than expected).
  settleStaleFoldedBalance(row, by, byUser) {
    if (!row || !(row.settleAmount > 0.005)) return 0;
    if (row.isOwed) {
      this.carryForwardOwedBalance(row.sourceNum, row.custId, row.targetNum, row.settleAmount, by, byUser);
      return row.settleAmount;
    }
    return this.allocateOverpayCredit(row.sourceNum, row.targetNum, row.settleAmount);
  },

  // Also writes clearedDate into payDate. A cheque payment is created with payDate:''
  // (see payments.html collectPaymentData/multiPaySave) — there is no meaningful
  // "payment date" until it actually clears. Mirroring clearedDate into payDate here
  // means every EXISTING payDate reader (the before-invoice-date sanity check, the
  // printed payment receipt, the payment-detail view) automatically shows the right
  // date the moment it's cleared, with no per-method branching needed at any of those
  // call sites — single source of truth, not two fields kept in sync by hand.
  markChequeCleared(payId, clearedDate) {
    return this.updatePayment(payId, { chequeCleared: true, clearedDate, payDate: clearedDate });
  },

  // A customer's invoices with cancelled ones removed — the ONLY list any money
  // calculation may use. Cancelled invoices stay visible in list views (with a ยกเลิก
  // badge) but must never count toward owed/outstanding totals; getCustomerBalance()
  // always applied that rule, while six hand-rolled "unpaid" computations across
  // customers.html and payments.html each re-filtered by customerId alone and silently
  // kept them. The result was a customer card contradicting itself — the ค้างสุทธิ money
  // badge excluded a voided invoice while the "N ค้างชำระ" count and the red chip list
  // right beside it still counted it — plus reminder messages and printed statements
  // that billed for voided invoices, and an overpay allocation that would cut real
  // credit onto one. Route every such list through here instead of re-filtering.
  getActiveInvoicesByCustomer(custId) {
    return this.getInvoices().filter(i => i.customerId === custId && !i.cancelled);
  },

  // Net over/under-paid balance for a customer — the SAME calculation the
  // invoice-create balance bar uses (per invoice number: diff = page-1 total −
  // recorded paid). Returns { net, owed, over, owedCount, overCount }:
  //   owed  = Σ of positive diffs (still under-paid / customer owes)
  //   over  = Σ of |negative diffs| (over-paid / credit)
  //   net   = owed − over  (>0 net owed, <0 net credit)
  // Use this everywhere a customer balance is shown so the figures never drift.
  // Should `cand` replace `cur` as the single record representing an invoice number?
  // Prefer page 1; among records of the SAME page prefer the highest editCount. An edit
  // writes a new record and the old one's Firestore delete has repeatedly failed to land
  // (180769-001, 220769-007, 070869-001, 150869-004), so both can be present and the
  // stale one must never win. Plain `find(page === 1)` picked whichever came first and
  // reports' `if (!cur || page === 1)` picked whichever came LAST — so on the same data
  // the customer balance and the revenue report could each land on either amount, and
  // disagree with each other, since array order follows sync/load order. This rule is
  // deterministic: with no editCount difference the incumbent stays.
  // Normal multi-page invoices are unaffected — page 1 still wins exactly as before.
  _isBetterInvoiceRep(cur, cand) {
    if (!cur) return true;
    const cp = cur.page || 1, np = cand.page || 1;
    if (cp !== 1 && np === 1) return true;
    if (cp === 1 && np !== 1) return false;
    return (cand.editCount || 0) > (cur.editCount || 0);
  },

  // ── Superseded invoice pages left behind by a failed edit cleanup (v1.0.242) ──
  // saveInvoiceEdit() writes NEW page records and deletes the old ones from Firestore.
  // That delete is fire-and-forget, and the tombstone that hides the old doc meanwhile
  // expires after _tombstoneTTL (30 min) — at which point _applyTombstones CLEARS the
  // marker everywhere and RE-ADMITS the stale doc (sync.js ~line 274). So a delete that
  // did not land inside 30 minutes leaves the pre-edit page live forever, on every
  // device. Measured on live data: 10 of 26 ever-edited invoice numbers.
  //
  // Returns [{ invoiceNumber, customerId, page, keepId, dropIds }] for each group where
  // ONE record is strictly the newest. Deliberately conservative:
  //   • grouped by invoiceNumber + customerId + page, so a genuine multi-page invoice
  //     is never a candidate (different pages are different groups)
  //   • a TIE on editCount is skipped — that is a duplicate CREATE (double save), a
  //     different problem with no safe automatic winner
  //   • cancelled records are ignored entirely
  // Nothing is lost by dropping the superseded record: its full pre-edit state is kept
  // in the winner's editHistory[].previous (v1.0.185).
  // INV-TRACE verbosity (v1.0.242). The two SUCCESS-only traces (every _tauri.write,
  // and the HDD load on every page navigation) were 165 of the 200 entries the error
  // ring holds — it covered only the last 23.5 hours, so EDIT-DELETE-FAILED and the
  // other real diagnostics were evicted long before anyone read them. Failures,
  // blocked-empty writes and shrink traces are ALWAYS logged; the success chatter is
  // opt-in via localStorage.__invTrace = '1'.
  _traceVerbose() {
    try { return localStorage.getItem('__invTrace') === '1'; } catch { return false; }
  },

  // ── Duplicate-payment detection (v1.0.243) ──────────────────────────────────
  // Measured on live data: 26 groups of payments identical in invoice+customer+
  // amount+method. Only 4 were rapid double-clicks (0.1s–6.9s, one a TRIPLE); the
  // other 22 were 19 s to 30 min apart — staff re-entering a payment because they
  // thought it had not saved. A re-entry guard cannot catch those, so the save path
  // also asks before writing a payment that already exists.
  //
  // Returns the most recent matching payment within `windowMs`, or null. Matching is
  // deliberately strict — invoice, customer, amount and method must ALL be equal —
  // so a genuine second instalment of a different amount never prompts. Cancelled
  // payments are ignored: re-entering one that was voided is the correct action.
  // Advisory only; the caller decides. Nothing here blocks a save.
  _DUP_PAY_WINDOW_MS: 30 * 60 * 1000,

  findDuplicatePayment(data, nowMs, windowMs) {
    if (!data) return null;
    const win = windowMs == null ? this._DUP_PAY_WINDOW_MS : windowMs;
    const now = nowMs == null ? Date.now() : nowMs;
    const amt = parseFloat(data.amount);
    if (!(amt > 0) || !data.invoiceNumber) return null;
    let best = null, bestT = -Infinity;
    for (const p of this.getPayments()) {
      if (!p || p.cancelled || p.id === data.id) continue;
      if (p.invoiceNumber !== data.invoiceNumber) continue;
      if ((p.customerId || '') !== (data.customerId || '')) continue;
      if ((p.method || '') !== (data.method || '')) continue;
      if (Math.abs((parseFloat(p.amount) || 0) - amt) > 0.005) continue;
      const t = Date.parse(p.createdAt || '');
      if (!t || now - t > win || t > now) continue;
      if (t > bestT) { bestT = t; best = p; }
    }
    return best ? { payment: best, agoMs: now - bestT } : null;
  },

  // Creation time from a record id (Date.now().toString(36) + random). Returns null
  // when the id does not decode to a plausible timestamp — callers must then refuse to
  // act rather than assume an ordering. v1.0.245.
  _recCreatedMs(rec) {
    const m = String((rec && rec.id) || '').match(/^[0-9a-z]{8}/);
    if (!m) return null;
    const v = parseInt(m[0], 36);
    return (v > 1e12 && v < 2e13) ? v : null;
  },

  // ── Collided invoice numbers (v1.0.255) ─────────────────────────────────────
  // Nothing in the app SCANS for a number held by two different invoices — the
  // settings lookup asks the server about one number you already type in, which only
  // helps if something made you suspect it. A cross-customer collision at least shows
  // its own row on the invoice list; a SAME-customer one is invisible everywhere,
  // because getCurrentPagesByNumber collapses (customerId|page) to the top editCount
  // and a tie keeps first-seen — so the other invoice is never displayed, printed or
  // summed. That is the shape reported in production: device A saved and PRINTED while
  // its uploads were stuck, nothing reserved the number, and device B was handed the
  // same one legitimately.
  //
  // Local-only and read-only: it reads the records already in memory and costs ZERO
  // Firestore reads, which matters given this project's quota history. It tells you
  // WHICH numbers to investigate; the per-number lookup then asks the server.
  //
  // Reported, because neither record can be proven stale:
  //   tie   — one customer+page holds 2+ records at the SAME top editCount
  //   cross — one number is held by more than one customer
  // NOT reported, because they are normal or already handled:
  //   a real multi-page invoice (same customer, different page numbers)
  //   a superseded edit page (strictly lower editCount) — that is the sweep's job
  //   cancelled records
  //
  // printCount is carried per record because it is the deciding field: the copy that
  // was printed is in a customer's hands and must keep its number, so the OTHER one is
  // the one to renumber. Never pick by whichever reached the server first.
  findCollidedInvoiceNumbers(invoices) {
    const byNum = new Map();
    for (const i of (invoices || this.getInvoices())) {
      if (!i || i.cancelled || !i.invoiceNumber) continue;
      if (!byNum.has(i.invoiceNumber)) byNum.set(i.invoiceNumber, []);
      byNum.get(i.invoiceNumber).push(i);
    }
    const out = [];
    for (const [num, recs] of byNum) {
      if (recs.length < 2) continue;
      const customers = new Set(recs.map(r => r.customerId || ''));
      const groups = new Map();
      for (const r of recs) {
        const k = (r.customerId || '') + '|' + (r.page || 1);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      const tied = [];
      let superseded = 0;
      for (const g of groups.values()) {
        const top = Math.max(...g.map(r => r.editCount || 0));
        const atTop = g.filter(r => (r.editCount || 0) === top);
        if (atTop.length > 1) tied.push(...atTop);
        superseded += g.length - atTop.length;
      }
      const cross = customers.size > 1;
      if (!tied.length && !cross) continue;
      const detail = (tied.length ? tied : recs).map(r => ({
        id: r.id,
        customerId: r.customerId || '',
        page: r.page || 1,
        editCount: r.editCount || 0,
        totalAmount: parseFloat(r.totalAmount) || 0,
        createdAt: r.createdAt || '',
        printCount: r.printCount || 0,
        by: r._by || '',
      }));
      out.push({
        invoiceNumber: num,
        kind: cross && tied.length ? 'both' : (cross ? 'cross' : 'tie'),
        records: recs.length,
        customers: customers.size,
        supersededPages: superseded,
        // How many of the ambiguous copies were printed. 0 → safe to renumber either;
        // 1 → renumber the other one; 2+ → both are on paper, a human must decide.
        printed: detail.filter(d => d.printCount > 0).length,
        detail,
      });
    }
    return out.sort((a, b) => a.invoiceNumber.localeCompare(b.invoiceNumber));
  },

  findSupersededPages(invoices) {
    const groups = new Map();
    for (const i of (invoices || this.getInvoices())) {
      if (!i || !i.id || i.cancelled || !i.invoiceNumber) continue;
      const k = i.invoiceNumber + '|' + (i.customerId || '') + '|' + (i.page || 1);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(i);
    }
    const out = [];
    for (const recs of groups.values()) {
      if (recs.length < 2) continue;
      const max = recs.reduce((m, r) => Math.max(m, r.editCount || 0), 0);
      const top = recs.filter(r => (r.editCount || 0) === max);
      if (top.length !== 1) continue;            // tie → duplicate CREATE, leave alone
      const keep = top[0];

      // v1.0.245 — editCount ALONE is not enough, and assuming it was deleted brand-new
      // invoices (see the ⛔ note in CLAUDE.md). A new invoice has editCount 0, so against
      // an existing EDITED invoice on the same number+customer+page it looked like the
      // stale pre-edit page. Two independent proofs are now required, either of which
      // rules a new invoice out:
      //
      //   1. AGE — the record must genuinely PREDATE the one kept. Record ids are
      //      Date.now().toString(36) + random, so the first 8 chars decode to the
      //      creation time. A brand-new invoice is NEWER than the edited record it
      //      collides with, so it can never qualify. An id that does not decode is
      //      refused rather than guessed.
      //   2. PROVENANCE — its total must match a version the keeper actually records in
      //      editHistory[].previous. A superseded page IS a previous version of the
      //      keeper; an unrelated invoice that merely shares a number is not.
      //
      // Verified against live data: both held for all 7 groups still present in the
      // 4 Sep snapshot. Pre-v1.0.185 edits carry no previous[] snapshot, so they no
      // longer qualify — correct: without provenance there is no proof to delete on.
      const keepT = this._recCreatedMs(keep);
      const snaps = (keep.editHistory || [])
        .filter(h => h && h.previous)
        .map(h => parseFloat(h.previous.totalAmount))
        .filter(n => !isNaN(n));
      // Fast path only — the per-record checks below independently reject a null keepT
      // and an empty snapshot list. Removing this line changes nothing but speed.
      if (keepT == null || !snaps.length) continue;

      const drop = recs.filter(r => {
        if (r === keep) return false;
        if ((r.editCount || 0) >= (keep.editCount || 0)) return false;
        const t = this._recCreatedMs(r);
        if (t == null || !(t < keepT)) return false;                 // must be OLDER
        const amt = parseFloat(r.totalAmount) || 0;
        return snaps.some(x => Math.abs(x - amt) <= 0.005);          // must be a known version
      });
      if (!drop.length) continue;

      out.push({
        invoiceNumber: keep.invoiceNumber,
        customerId: keep.customerId || '',
        page: keep.page || 1,
        keepId: keep.id,
        dropIds: drop.map(r => r.id),
      });
    }
    return out;
  },

  getCustomerBalance(custId) {
    const invs = this.getActiveInvoicesByCustomer(custId);
    const nums = [...new Set(invs.map(i => i.invoiceNumber))];
    let owed = 0, over = 0, owedCount = 0, overCount = 0;
    for (const num of nums) {
      let pg1 = null;
      for (const i of invs) {
        if (i.invoiceNumber === num && this._isBetterInvoiceRep(pg1, i)) pg1 = i;
      }
      if (!pg1) continue;
      const diff = (parseFloat(pg1.totalAmount) || 0) - this.getInvoicePaidAmount(num, custId);
      if (diff > 0.005)      { owed += diff;  owedCount++; }
      else if (diff < -0.005){ over += -diff; overCount++; }
    }
    return { net: owed - over, owed, over, owedCount, overCount };
  },

  // ─── CAP STOCK ───────────────────────────────────────────────────────────────
  getCapColors()           { return this._get(this.K.CAP_COLORS); },
  saveCapColors(v)         { this._set(this.K.CAP_COLORS, v); },
  addCapColor(v)           { const a = this.getCapColors(); a.push(v); this.saveCapColors(a); },
  updateCapColor(id, p)    { const a = this.getCapColors(); const i = a.findIndex(x => x.id === id); if (i >= 0) { a[i] = {...a[i], ...p}; this.saveCapColors(a); return a[i]; } return null; },
  deleteCapColor(id)       { this.saveCapColors(this.getCapColors().filter(c => c.id !== id)); },

  getCapReceipts()         { return this._get(this.K.CAP_RECEIPTS); },
  saveCapReceipts(v)       { this._set(this.K.CAP_RECEIPTS, v); },
  addCapReceipt(v)         { const a = this.getCapReceipts(); a.unshift(v); this.saveCapReceipts(a); },
  deleteCapReceipt(id)     { this.saveCapReceipts(this.getCapReceipts().filter(r => r.id !== id)); },

  getCapDeductions()       { return this._get(this.K.CAP_DEDUCTIONS); },
  saveCapDeductions(v)     { this._set(this.K.CAP_DEDUCTIONS, v); },
  addCapDeduction(v)       { const a = this.getCapDeductions(); a.unshift(v); this.saveCapDeductions(a); },
  removeCapDeductionsByInvoice(invNum) {
    this.saveCapDeductions(this.getCapDeductions().filter(d => d.invoiceNumber !== invNum));
  },
  // Soft-void: keeps the deduction records (so restoreCapDeductionsByInvoice can put back
  // the EXACT original quantities) but excludes them from getCapCurrentStock — the caps
  // go back into available stock while the invoice is cancelled.
  voidCapDeductionsByInvoice(invNum) {
    const all = this.getCapDeductions();
    let changed = false;
    for (const d of all) {
      if (d.invoiceNumber === invNum && !d.voided) { d.voided = true; d.voidedAt = new Date().toISOString(); changed = true; }
    }
    if (changed) this.saveCapDeductions(all);
  },
  restoreCapDeductionsByInvoice(invNum) {
    const all = this.getCapDeductions();
    let changed = false;
    for (const d of all) {
      if (d.invoiceNumber === invNum && d.voided) { d.voided = false; d.voidedAt = null; changed = true; }
    }
    if (changed) this.saveCapDeductions(all);
  },
  getCapCurrentStock(colorId) {
    const receipts   = this.getCapReceipts().filter(r => r.colorId === colorId);
    const deductions = this.getCapDeductions().filter(d => d.colorId === colorId && !d.voided);
    const inQty  = receipts.reduce((s, r) => s + (r.qty || 0), 0);
    const outQty = deductions.reduce((s, d) => s + (d.qty || 0), 0);
    return inQty - outQty;
  },

  // ─── PRICE HISTORY ───────────────────────────────────────────────────────────
  getPriceHistory()        { return this._get(this.K.PRICE_HISTORY); },
  savePriceHistory(v)      { this._set(this.K.PRICE_HISTORY, v); },
  addPriceHistory(v)       { const a = this.getPriceHistory(); a.unshift(v); this.savePriceHistory(a); },
  getPriceHistoryFor(productId, customerId, shippingMethod) {
    return this.getPriceHistory().filter(h =>
      h.productId === productId &&
      (h.customerId || '') === (customerId || '') &&
      (h.shippingMethod || '') === (shippingMethod || '')
    );
  },

  // ─── ACTIVITY LOG ────────────────────────────────────────────────────────────
  // ── Notifications from OTHER devices (v1.0.274) ───────────────────────────
  // Sync._activityToast used to show a toast and keep nothing, so a notification you
  // did not happen to be looking at was gone for good — and those toasts only started
  // appearing at all in v1.0.272, when the window.Utils guard that had always been
  // false was fixed.
  //
  // This stores ONLY remote changes. This device's own actions are already in
  // wt_activity, and the แจ้งเตือน tab merges the two at render time rather than
  // writing a second copy, so the two lists cannot drift apart.
  //
  // Device-local and in Sync.NO_SYNC: it is a log of what arrived HERE, it grows with
  // every change on every device, and Firestore writes are the resource currently
  // running out. Kept 90 days.
  NOTIF_KEEP_DAYS: 90,

  getNotifications() { return this._get(this.K.NOTIFICATIONS); },

  logNotification(entry) {
    try {
      const log = this.getNotifications();
      log.unshift({
        id: Utils.uuid(),
        at: new Date().toISOString(),
        type:   entry.type   || '',      // which data type changed
        action: entry.action || 'edit',  // add | edit | del
        name:   entry.name   || '',      // the record, as the toast named it
        by:     entry.by     || '',      // the device it came from
      });
      const cutoff = new Date(Date.now() - this.NOTIF_KEEP_DAYS * 86400000).toISOString();
      let keep = log.filter(n => n.at >= cutoff);
      // A hard ceiling as well as the age window: a bulk sync can deliver hundreds at
      // once, and 90 days of that would be a large file on a device that only reads it
      // occasionally.
      if (keep.length > 5000) keep = keep.slice(0, 5000);
      this.setLocalOnly(this.K.NOTIFICATIONS, keep);
    } catch (e) { /* a notification log must never break a sync */ }
  },

  getActivity() { return this._get(this.K.ACTIVITY); },
  logActivity(userId, username, action, details) {
    const log = this.getActivity();
    const entry = { id: Utils.uuid(), userId, username, action, details: details || {}, timestamp: new Date().toISOString() };
    log.unshift(entry);
    try { if (typeof window !== 'undefined' && window.CloudLogs) window.CloudLogs.enqueue('activity', entry); } catch {}
    // Auto-archive entries older than 2 years
    const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear() - 2);
    const cutoffIso = cutoff.toISOString();
    const old  = log.filter(l => l.timestamp < cutoffIso);
    const keep = log.filter(l => l.timestamp >= cutoffIso);
    if (old.length) {
      const arch = this._get('wt_activity_archive');
      this._set('wt_activity_archive', [...old, ...arch].slice(0, 10000));
    }
    if (keep.length > 500) keep.splice(500);
    this._set(this.K.ACTIVITY, keep);
  },

  // ─── ACTIVITY ARCHIVE ────────────────────────────────────────────────────────
  getActivityArchive() { return this._get('wt_activity_archive'); },
  clearActivityArchive() { this._set('wt_activity_archive', []); },
  archiveOldLogs(months = 6) {
    const cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months);
    const cutoffIso = cutoff.toISOString();
    const all  = this.getActivity();
    const old  = all.filter(l => l.timestamp < cutoffIso);
    const keep = all.filter(l => l.timestamp >= cutoffIso);
    if (!old.length) return { archived: 0, remaining: keep.length };
    const arch = this.getActivityArchive();
    this._set('wt_activity_archive', [...old, ...arch].slice(0, 10000));
    this._set(this.K.ACTIVITY, keep);
    return { archived: old.length, remaining: keep.length };
  },

  // ─── INVOICE ARCHIVE ─────────────────────────────────────────────────────────
  // Archives invoices that are:
  //   • older than `months` months (based on createdAt / date field)
  //   • fully paid OR overpaid  (paidAmount >= totalAmount)
  // Downloads archived invoices as a local JSON file, then removes them
  // from the local invoices array.  Returns a result object with counts.
  async archiveOldInvoices(months = 3, opts = {}) {
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - months);
    const cutoffIso = cutoff.toISOString();

    const all = this.getInvoices();
    const toArchive = [];
    const toKeep    = [];

    for (const inv of all) {
      const dateStr = inv.createdAt || inv.date || '';
      if (!dateStr || dateStr >= cutoffIso) { toKeep.push(inv); continue; }

      // Calculate paid total (sum of non-cancelled payments)
      const paid  = this.getInvoicePaidAmount(inv.invoiceNumber, inv.customerId);
      const total = parseFloat(inv.totalAmount || inv.total || 0);

      if (total > 0 && paid >= total - 0.005) {
        toArchive.push(inv);
      } else {
        toKeep.push(inv);
      }
    }

    if (!toArchive.length) return { archived: 0, remaining: toKeep.length, filename: null };

    // Download a local JSON archive BEFORE removing records from storage
    const now      = new Date();
    const pad      = n => String(n).padStart(2, '0');
    const stamp    = `${now.getFullYear() + 543}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const filename = `archive_invoices_${stamp}.json`;
    const payload  = JSON.stringify({
      type: 'wt_invoice_archive',
      archivedAt: now.toISOString(),
      months,
      count: toArchive.length,
      invoices: toArchive,
    }, null, 2);

    if (typeof opts.downloadFn === 'function') {
      await opts.downloadFn(filename, payload);
    } else if (typeof document !== 'undefined' && typeof Blob !== 'undefined') {
      const blob = new Blob([payload], { type: 'application/json' });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    }

    // Remove archived invoices from local storage
    this.saveInvoices(toKeep);

    // Log the action
    if (typeof Auth !== 'undefined' && typeof Auth.session === 'function') {
      const u = Auth.session();
      this.logActivity(u?.userId || '', u?.username || 'system', 'archive_invoices', {
        archived: toArchive.length,
        months,
        filename,
      });
    }

    return { archived: toArchive.length, remaining: toKeep.length, filename };
  },

  // ─── LOGIN HISTORY ───────────────────────────────────────────────────────────
  getLogins() { return this._get(this.K.LOGINS); },
  logLogin(userId, username, success, geo = {}, deviceInfo = {}) {
    const log = this.getLogins();
    const entry = {
      id: Utils.uuid(), userId, username, success,
      ip: geo.ip || null,
      city: geo.city || null, region: geo.region || null, country: geo.country || null,
      browser: deviceInfo.browser || null, os: deviceInfo.os || null, device: deviceInfo.device || null,
      timestamp: new Date().toISOString()
    };
    log.unshift(entry);
    try { if (typeof window !== 'undefined' && window.CloudLogs) window.CloudLogs.enqueue('login', entry); } catch {}
    if (log.length > 1000) log.splice(1000);
    this._set(this.K.LOGINS, log);
  },

  // ─── INIT ────────────────────────────────────────────────────────────────────
  init() {
    // ── Tauri desktop: wipe localStorage entirely (keep only safe keys) ──────
    // Data lives in HDD files + memory cache.  localStorage is not written by
    // this build, but older builds (and sync.js metadata writes) could fill it.
    // Clear everything EXCEPT:
    //   wt_last_user      — login form pre-fill
    //   wt_restore_pending — unclean-exit banner
    //   wt_sync_pending   — offline Firestore write queue (beforeunload-enqueued
    //                       writes from the previous session must survive the wipe
    //                       so _flushQueueNow() can push them before _pullAll()
    //                       reads stale data back — e.g. a delete that looks like
    //                       it "came back" after a refresh)
    //   wt_sync_tombstones — deleted-record IDs; if wiped, a delete that hasn't
    //                       fully propagated to Firestore is restored by _pullAll()
    //                       (the "deleted customer comes back on refresh" bug)
    if (window.IS_TAURI) {
      // wt_sync_sids — persisted "ids ever seen on the server" per collection.
      // Must survive the wipe: it's how _pullAll tells a record DELETED on the
      // server (was in the set, now gone → drop) from one created locally and
      // not yet synced (never in the set → push). Without it, a deleted record
      // looks "new" on the next launch and gets re-uploaded ("delete comes back").
      // wt_device_label — this device's name (shown in the Firestore card). It is
      // device-local (never synced) and tiny, so keep it in localStorage and protect
      // it from the wipe. This avoids the HDD-load/cache-poison timing that left it
      // blank after restart (the "PC name gone on restart" bug).
      // Also keep device-local settings & durable queues:
      //   wt_pc_mirror_cfg        — PC Mirror destination folder, cursor & auto-daily toggle
      //   wt_sync_pending_deletes — durable queue for offline/failed explicit Firestore deletes
      //   wt_toast_muted          — per-device notification popup mute toggle
      //   wt_dark_mode            — per-device dark theme toggle
      const _keep = new Set([
        'wt_last_user', 'wt_restore_pending', 'wt_sync_pending', 'wt_sync_pending_deletes',
        'wt_sync_tombstones', 'wt_sync_sids', 'wt_device_label', 'wt_sync_delta_ts',
        'wt_pc_mirror_cfg', 'wt_toast_muted', 'wt_dark_mode', 'wt_cloud_log_queue',
        'wt_ph_d1_pending', 'wt_ph_d1_cursor', 'wt_ph_d1_seeded', 'wt_quota_sync_sig',
      ]);
      const _allLs = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && !_keep.has(k)) _allLs.push(k);
      }
      _allLs.forEach(k => { try { localStorage.removeItem(k); } catch {} });
      // Mark LZ migration done so the loop below is skipped on empty storage
      try { localStorage.setItem('wt_lz_migrated', '1'); } catch {}
    }

    // ── One-time LZString migration ─────────────────────────────────────────
    // Compresses any plain-JSON wt_* keys written before compression was added.
    // Collect keys first to avoid modifying localStorage while iterating it.
    if (!localStorage.getItem('wt_lz_migrated') && typeof LZString !== 'undefined') {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('wt_')) keys.push(k);
      }
      let migrated = 0;
      for (const key of keys) {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const fc = raw.charCodeAt(0);
        // Plain JSON first chars: [ { " t f n or digit (LZString output starts much higher)
        if (fc === 91 || fc === 123 || fc === 34 ||
            fc === 116 || fc === 102 || fc === 110 ||
            (fc >= 48 && fc <= 57)) {
          try { localStorage.setItem(key, LZString.compressToUTF16(raw)); migrated++; }
          catch (e) { console.warn('[DB] LZ migration failed for', key, e.message); }
        }
      }
      localStorage.setItem('wt_lz_migrated', '1');
      this._cache = {}; // invalidate cache — re-read from now-compressed storage
      if (migrated) console.log(`[DB] LZString migration: compressed ${migrated} legacy keys`);
    }

    // Seed defaults + migrate settings.
    // ⚠️ In Tauri this MUST run AFTER the HDD data is loaded into the cache
    // (preloadFromIDB → _tauri.init). If it runs now, the cache looks EMPTY
    // (HDD not loaded yet), every "if length === 0" seed fires, and _set writes
    // those defaults into the sessionStorage shadow — which _tauri.init then
    // applies OVER the real HDD data, resurrecting deleted records (the
    // "delete all customers → they come back + Customer synced" bug). So on
    // Tauri we defer; on web the cache is already valid from localStorage.
    if (!window.IS_TAURI) this._seedAndMigrate();

    // ── Kick off async IDB preload ────────────────────────────────────────────
    // Resolves almost instantly when no keys have overflowed.
    // Pages that render heavy data should await: DB.ready.then(render)
    this.ready = this.preloadFromIDB();

    // If overflow was already active from a prior session, show the warning
    // banner on every page load — not just at the moment overflow first occurs.
    this.ready.then(() => {
      if (this._idbKeys.size > 0) this._notifyIdbOverflow('');
    });
  },

  // Seed default catalog + migrate settings. Idempotent and safe to call once
  // per launch. Catalog seeding (products/customers/pricing) is gated behind a
  // PERSISTENT flag (wt_seed_done) stored in the DB store — HDD-backed in Tauri,
  // localStorage on web — so it runs only on the very first run ever and a
  // user's deletion is never undone on the next launch.
  _seedAndMigrate() {
    // Admin login always ensured (recovery — you can never be locked out)
    if (this.getUsers().length === 0) {
      this.addUser({
        id: Utils.uuid(),
        username: 'admin',
        password: Utils.hashPassword('admin1234'),
        name: 'ผู้ดูแลระบบ',
        role: 'admin',
        active: true,
        createdAt: new Date().toISOString()
      });
    }

    // ── Customers are NO LONGER auto-seeded/restored ─────────────────────────
    // The hardcoded customer list re-created customers on every empty/fresh
    // install, which made "delete all" appear to never stick (and resurrected
    // data after a reinstall). Customer master data now lives ONLY in Firestore
    // (customers_v2) and syncs down — the app never auto-creates customers. A
    // truly empty list stays empty. (_seedCustomers/_defaultCustomers are kept
    // as methods for a manual one-off restore if ever needed, but are not called
    // automatically.)
    //
    // Products/pricing: keep the one-time first-run seed (small reference data,
    // not the source of the delete pain). Gated by wt_seed_done.
    if (this._getObj('wt_seed_done', false) !== true) {
      if (this.getProducts().length === 0)  this._seedProducts();
      if (this.getPricing().length === 0)   this._seedPricing();
      this._set('wt_seed_done', true);
    }

    // ── migrate company info (replace placeholder / old demo values) ──────────
    const OLD_NAMES = ['บริษัท/ร้าน ของคุณ', 'บริษัท โกลด์สตาร์วอเตอร์เทคโนโลยี จำกัด'];
    const cur = this.getSettings();
    if (!cur.companyName || OLD_NAMES.includes(cur.companyName)) {
      this.saveSettings({
        ...cur,
        companyName: 'เพียวจตุรพร',
        address:     '21 หมู่ 2 ถนนถวัลย์ ตำบลบ้านพรุ อำเภอหาดใหญ่ จังหวัดสงขลา 90250',
        phone:       '082-2965453',
        taxId:       '0992000796640',
        showHeader:  true,
      });
    }
    const cfg = this.getSettings();
    // One-time migration: reset showHeader to false (new default is hidden).
    // Store flag inside settings so it survives Tauri HDD wiping localStorage.
    if (!cfg._headerDefaultV2) {
      this.saveSettings({ ...cfg, showHeader: false, _headerDefaultV2: true });
    } else if (cfg.showHeader === undefined) {
      this.saveSettings({ ...cfg, showHeader: false });
    }
    if (!cfg.autoBackup) {
      this.saveSettings({ ...cfg, autoBackup: { enabled: true, interval: 'daily', lastBackupAt: null } });
    }
  },

  _seedProducts() {
    const products = [
      { name: 'ขวด PET 350 มล.',          unitSize: 200  },
      { name: 'ขวด PET 350 มล. เกลี้ยง',  unitSize: 216  },
      { name: 'ขวด PET 500 มล.',          unitSize: 180  },
      { name: 'ขวด PET 600 มล.',          unitSize: 192  },
      { name: 'ขวด PET 600 มล. ห่อเล็ก', unitSize: 156  },
      { name: 'ขวด PET 600 มล. เกลี้ยง',  unitSize: 192  },
      { name: 'ขวด PET 830 มล.',          unitSize: 165  },
      { name: 'ขวด PET 1500 มล.',         unitSize: 102  },
      { name: 'ฝาขวด PET',               unitSize: 10500 },
      { name: 'ถุงขวด 350(ใส)',           unitSize: 25   },
      { name: 'ถุงขวด 600(ขุ่น)',          unitSize: 30   },
      { name: 'ถุงขวด 600(ใส)',           unitSize: 30   },
      { name: 'ถุงขวด 830(ขุ่น) เกรด A',  unitSize: 25   },
      { name: 'ถุงขวด 830(ขุ่น) เกรด B',  unitSize: 30   },
      { name: 'ถุงขวด 830(ใส)',           unitSize: 30   },
      { name: 'ถุงขวด 1500',             unitSize: 25   },
      { name: 'ฝาถัง 20 ลิตร',           unitSize: 1    },
      { name: 'ถังน้ำ 20 ลิตร',           unitSize: 1    },
      { name: 'PVC 350 (13.5x15)',        unitSize: 30   },
      { name: 'PVC 600 (16.5x16.5)',      unitSize: 30   },
      { name: 'PVC 830 (18.5x16)',        unitSize: 30   },
      { name: 'PVC 1500 (18.5x16)',       unitSize: 30   },
      { name: 'ฟิล์มม้วน',               unitSize: 1    },
      { name: 'บล็อกสกรีน 350 มล.',       unitSize: 1    },
      { name: 'บล็อกสกรีน 600 มล.',       unitSize: 1    },
      { name: 'บล็อกสกรีน 830 มล.',       unitSize: 1    },
      { name: 'บล็อกสกรีน 1500 มล.',      unitSize: 1    },
      { name: 'บล็อกสกรีน 20 ลิตร',       unitSize: 1    },
      { name: 'สีสกรีน',                  unitSize: 1    },
      { name: 'ค่าจัดส่ง',               unitSize: 1    },
      { name: 'ฝาถังใส',                 unitSize: 1    },
      { name: 'หักคืน',                  unitSize: 1    },
    ];
    const now = new Date().toISOString();
    products.forEach(p => {
      this.addProduct({ id: Utils.uuid(), name: p.name, unitSize: p.unitSize, defaultPrice: 0, createdAt: now });
    });
  },

  // Canonical default customer list with DETERMINISTIC ids (cust-seed-N by index).
  // Single source of truth used by both seeding and id-normalisation.
  _defaultCustomers() {
    const now = new Date().toISOString();
    const note = (text) => [{ id: Utils.uuid(), text, createdAt: now, createdBy: 'ระบบ' }];
    const customers = [
      { name: 'สงขลา เฮลส์ตรี๊',                    address: '56/4 ม.4 ต.เขาหัวช้าง อ.เมือง จ.สงขลา',                   phone: '065-4038205, 080-5207586',  taxId: '',             brand: '', notes: [] },
      { name: 'เชากลอกการค้า',                        address: '140 ม.8 ต.ท่าช้าง อ.หาดใหญ่ จ.สงขลา',                     phone: '089-4638851, 089-7367983',  taxId: '',             brand: '', notes: note('ภายใน 15 วัน(ส่ง) หรือก่อนส่งรอบใหม่') },
      { name: 'เบสลา',                                address: '238 ป.ดังแปดเดรา ต.สะเดา จ.สงขลา',                         phone: '087-2964671',               taxId: '',             brand: '', notes: [] },
      { name: 'เย็นใจ',                               address: '18 ม.5 ต.นาทวี ต.พิลา อ.สะเดา จ.สงขลา',                   phone: '089-2997000, 074-541177',   taxId: '',             brand: '', notes: [] },
      { name: 'เอ เอ็ม',                              address: '344 ม.5 ต.คลองขุด อ.เมืองสตูล จ.สตูล 91000',               phone: '081-2751436, 083-9084449',  taxId: '',             brand: '', notes: [] },
      { name: 'เอ็น เอ็ค',                            address: '222 ม.8 ต.บ้านพรุ อ.หาดใหญ่ จ.สงขลา',                     phone: '081-2769000',               taxId: '',             brand: '', notes: [] },
      { name: 'เอ็น วาย',                             address: '63 ต.ราษฎรถิ่น ม.5 อ.เมือง จ.สงขลา',                       phone: '081-7018954, 081-7386390',  taxId: '',             brand: '', notes: [] },
      { name: 'เอฟ พี วอเตอร์',                       address: '90/6 ม.2 ต.คลองแห อ.หาดใหญ่ จ.สงขลา',                    phone: '086-5981132, 080-1392135',  taxId: '',             brand: '', notes: [] },
      { name: 'เอสตรัง',                              address: '192/2 ต.พะวง อ.เมือง จ.สงขลา 90100',                       phone: '090-9021031',               taxId: '',             brand: '', notes: [] },
      { name: 'โกมลทิพย์',                            address: '23 ม.7 ต.คลองแห อ.หาดใหญ่ จ.สงขลา 90110',                 phone: '081-1872239',               taxId: '',             brand: '', notes: [] },
      { name: 'โรส',                                   address: '99/2 ม.4 ต.บ้านพรุ อ.จะนะ จ.สงขลา',                       phone: '093-7843800, 080-0392671',  taxId: '',             brand: '', notes: [] },
      { name: 'กร่อยทิพย์',                           address: '239 ม.1 ต.นาทวี อ.นาทวี จ.สงขลา',                          phone: '089-9777719',               taxId: '',             brand: '', notes: [] },
      { name: 'ร่วมน้ำใจ',                            address: '1/3 ม.3 ต.บ้านดัก อ.ระแม จ.ยะลา',                          phone: '088-4883667',               taxId: '',             brand: '', notes: [] },
      { name: 'ชิม ชิม (สตูล)',                        address: '204 ม.3 ต.ท่าแหน อ.ท่าแหน จ.สตูล',                         phone: '086-9555842, 063-0167343',  taxId: '',             brand: '', notes: [] },
      { name: 'บจก.กูดสแตนดาร์ด',                    address: '28 ต.บ้านพรุ อ.หาดใหญ่ จ.สงขลา',                           phone: '074-266767',                taxId: '',             brand: '', notes: [] },
      { name: 'ตามสะเร็บ',                            address: '373/1 ม.11 ต.คำแพงเพชร อ.รัตภูมิ จ.สงขลา',                phone: '086-9574905, 086-9434226',  taxId: '',             brand: '', notes: [] },
      { name: 'ทรัพย์มณี',                            address: '130 ต.บ้านพรุ อ.หาดใหญ่ จ.สงขลา',                          phone: '085-6748014, 093-7626973',  taxId: '',             brand: '', notes: [] },
      { name: 'ทองภิบาลทรัพย์',                       address: '37/2 ม.6 ต.สำนักทาม อ.สิงหนคร จ.สงขลา 90330',              phone: '081-6796564, 094-8614994',  taxId: '',             brand: '', notes: [] },
      { name: 'ทิพย์พฤษา',                            address: '38/3 ม.5 ต.บ้านพรุ อ.บางกล่า จ.สงขลา',                    phone: '080-8692243, 074-384085',   taxId: '',             brand: '', notes: [] },
      { name: 'นครทราซีย์',                           address: '16/8 ม.7 ต.เกาะแต้ว อ.เมือง จ.สงขลา',                     phone: '081-9598256, 089-2942970',  taxId: '',             brand: '', notes: [] },
      { name: 'บจก.ยูนิตคอมนาย',                      address: '86/125 ต.คลองแห อ.หาดใหญ่ จ.สงขลา 90110',                  phone: '089-6551965',               taxId: '',             brand: '', notes: [] },
      { name: 'บ้าซาร์',                              address: '305 ม.1 ต.เขาขาว จ.สตูล',                                  phone: '086-2995219, 086-2955999',  taxId: '',             brand: '', notes: [] },
      { name: 'บ้านนุสสิม',                           address: '190/13 ต.สะเดา จ.สงขลา',                                    phone: '086-9857665',               taxId: '',             brand: '', notes: [] },
      { name: 'นีลส์',                                address: '183 ม.5 ต.พนางตุง อ.เมือง จ.พัทลุง 93000',                 phone: '096-8346070, 074-670723',   taxId: '',             brand: '', notes: [] },
      { name: 'บูซา',                                  address: '23/2 ม.2 ต.ขาม',                                            phone: '082-8328353, 090-2257473',  taxId: '',             brand: '', notes: [] },
      { name: 'ปรีซา วอเตอร์ แอนด์ ไอซ์',             address: '86/381 ต.คลองแห อ.หาดใหญ่ จ.สงขลา',                        phone: '089-2957737, 093-7152323',  taxId: '',             brand: '', notes: [] },
      { name: 'ปากน้ำวอเตอร์',                        address: '137/1 ม.12 ต.รัตภูมิ อ.ควนเนียง จ.สงขลา',                  phone: '063-8094938, 081-6786416',  taxId: '',             brand: '', notes: [] },
      { name: 'พรทิพย์',                              address: '298 ต.คลองน้อย อ.เมือง จ.พัทลุง',                           phone: '082-4306106, 074-610661',   taxId: '',             brand: '', notes: [] },
      { name: 'พลอยใส',                               address: '63/3 ม.8 ต.วังใหญ่ อ.สิงหนคร จ.สงขลา',                     phone: '097-2260335, 090-3274056',  taxId: '',             brand: '', notes: [] },
      { name: 'พอเพียง',                              address: '55/5 ม.5 อ.สิงหนคร จ.สงขลา',                               phone: '089-7331744, 087-2961188',  taxId: '',             brand: '', notes: [] },
      { name: 'ที ที อีลสตรีกีป',                     address: '43/5 ม.4 ต.ปากรอ อ.สิงหนคร จ.สงขลา 90310',                 phone: '089-1470275',               taxId: '',             brand: '', notes: [] },
      { name: 'บีดี',                                  address: '149 ม.3 ต.พะตง อ.หาดใหญ่ จ.สงขลา 90250',                   phone: '086-2885617, 098-0179552',  taxId: '',             brand: '', notes: [] },
      { name: 'ร่วงข้าว',                             address: '15/2 ม.2 อ.สิงหนคร จ.สงขลา',                               phone: '091-8473055, 088-7845449',  taxId: '',             brand: '', notes: [] },
      { name: 'ริน',                                   address: '77 ม.3 อ.สิงหนคร จ.สงขลา 90190',                            phone: '085-0802212, 091-8495919',  taxId: '',             brand: '', notes: [] },
      { name: 'วอเตอร์กาแฟ',                          address: '55/1 ต.กูแม อ.บ้านพรุ จ.สงขลา 90250',                       phone: '081-9576852, 074-280535',   taxId: '',             brand: '', notes: [] },
      { name: 'ศรีกรีสรถพรรดิ์',                      address: '137 ม.9 ต.เขาขาว อ.รัตภูมิ จ.สงขลา',                       phone: '089-1953399, 089-1977999',  taxId: '',             brand: '', notes: [] },
      { name: 'ตรีอามาสบ้านพรุ',                      address: '180/8 ม.5 ต.คำแพงเพชร อ.รัตภูมิ จ.สงขลา 90108',            phone: '083-6575500',               taxId: '',             brand: '', notes: [] },
      { name: 'อาไลหักส์',                            address: '',                                                            phone: '',                          taxId: '',             brand: '', notes: note('รอข้อมูลที่อยู่และเบอร์โทร') },
      { name: 'ทาก.ดวงโซดิเครี่ยสุริย',               address: '238 ม.8 ต.บิตง อ.ทุ่งยางแดง จ.ปัตตานี',                     phone: '081-8965692, 081-7664985',  taxId: '',             brand: '', notes: [] },
      { name: 'ทาก.บัมบู บ้วงเรศกัน',                 address: '64/1 ม.2 อ.สะเดา จ.สงขลา',                                  phone: '089-8707084, 074-398903',   taxId: '',             brand: '', notes: [] },
      { name: 'ทาก.อาซีทิพย์ปัมบุง',                  address: '89 ส.8 ต.ตลาดหน้า อ.หาดใหญ่ จ.สงขลา',                      phone: '084-2570402, 082-4942891',  taxId: '',             brand: '', notes: [] },
      { name: 'หมากเพชร',                             address: '90 ม.3 ต.จะทิ้งพระ อ.สิงหนคร จ.สงขลา',                     phone: '089-4651101',               taxId: '',             brand: '', notes: [] },
      { name: 'อลาวาทิน',                             address: '10/2 ม.7 ต.ปากบาง อ.จะนะ จ.สงขลา',                         phone: '089-8760495, 096-0258729',  taxId: '',             brand: '', notes: [] },
      { name: 'อนุกิจ',                               address: '204 ม.3 ต.ท่าแหน อ.ท่าแหน จ.สตูล',                          phone: '089-6095164',               taxId: '',             brand: '', notes: [] },
      { name: 'อมาลิน',                               address: '73/7 ม.12 ต.ท่าช้าง อ.หาดใหญ่ จ.สงขลา 90110',               phone: '064-0651915, 064-0649539',  taxId: '',             brand: '', notes: note('เงินเข้าก่อนผลิต') },
      { name: 'อัมพร วอเตอร์',                        address: '40/7 ม.1 ต.สะกอม อ.จะนะ จ.สงขลา',                          phone: '082-8210985',               taxId: '',             brand: '', notes: [] },
      { name: 'กลุ่มออมทรัพย์เพื่อการผลิตปาน้ำนิต',  address: '300 ม.7 อ.รัตภูมิ จ.สงขลา',                                phone: '089-6576180',               taxId: '',             brand: '', notes: [] },
      { name: 'ขุมเย็น (นาทวี)',                       address: '31/1 ม.2 ต.นาทวี จ.สงขลา',                                  phone: '080-7161326',               taxId: '',             brand: '', notes: [] },
      { name: 'บจก.โพซิทีฟ (ประเทศไทย)',              address: '1 ม.2 ซ.พหลโยธิน อ.หาดใหญ่ จ.สงขลา',                       phone: '099-9372249',               taxId: '',             brand: '', notes: [] },
      { name: 'พันทิพย์',                             address: '83 ม.12 ต.ควนรู อ.รัตภูมิ จ.สงขลา 90180',                   phone: '074-256111',                taxId: '',             brand: '', notes: [] },
      { name: 'ขุมเย็น (บ้านโหนด)',                    address: '53 ม.6 ต.บ้านโหนด อ.นาทวี จ.สงขลา',                        phone: '088-3939277',               taxId: '',             brand: '', notes: [] },
      { name: 'ทาก.อาราเบีย-กี',                      address: '70/1 ม.4 ต.คลองทราย อ.นาทวี จ.สงขลา',                      phone: '089-0439998',               taxId: '',             brand: '', notes: [] },
      { name: 'แก้วสแดงสีดา',                         address: '80/1 ม.4 ต.ปลักหนู อ.สิงหนคร จ.สงขลา',                     phone: '087-8950894',               taxId: '',             brand: '', notes: [] },
      { name: 'โรงเรียนนาทวียานาคม',                  address: '100 ม.2 ต.คลองหอยโข่ง อ.นาทวี จ.สงขลา 90160',              phone: '074-371018',                taxId: '',             brand: '', notes: [] },
      { name: 'พี.เจ.คลีนวอเตอร์โปรดักส์',            address: '613 ม.2 ต.พะวง อ.เมือง จ.สงขลา 90100',                      phone: '074-802048, 080-8725468',   taxId: '',             brand: '', notes: [] },
      { name: 'กมลมล เจริยา',                         address: '204 ม.3 ต.ท่าแหน อ.ท่าแหน จ.สตูล',                          phone: '089-9748543',               taxId: '',             brand: '', notes: [] },
      { name: 'T&A Drinking Water',                    address: '5/14 ม.6 ต.รัษฎา อ.เมือง จ.สงขลา 83130',                   phone: '081-4944599',               taxId: '',             brand: '', notes: [] },
      { name: 'ขุมเย็น (น้ำน้อย)',                     address: '1 ม.6 ต.ท่าประดา อ.นาทวี จ.สงขลา 90160',                    phone: '093-3458563',               taxId: '',             brand: '', notes: [] },
      { name: 'อัมพร',                                address: '40/7 ม.4 ต.สะกอม อ.จะนะ จ.สงขลา',                          phone: '080-7064868',               taxId: '',             brand: '', notes: [] },
      { name: 'น้ำสะอาดรัตน์',                        address: '42/1 ม.4 ต.นาทวี อ.นาทวี จ.สงขลา 90310',                    phone: '088-3929385',               taxId: '',             brand: '', notes: [] },
      { name: 'เกาะนำรอนน้ำลิ้ม',                     address: '1 ม.6 ต.บ้านเหนือ อ.ควนเนียง จ.สงขลา',                     phone: '094-8057045',               taxId: '',             brand: '', notes: [] },
      { name: 'อบไม่แก่',                             address: '73/1 ม.7 ต.ท่าช้าง อ.หาดใหญ่ จ.สงขลา 90110',               phone: '089-5921565, 089-9772851',  taxId: '',             brand: '', notes: [] },
      { name: 'เอ็น คี',                              address: '29/2 ม.6 ต.บ้าหวี อ.จะนะ จ.สงขลา',                         phone: '089-7330580, 089-4620485',  taxId: '',             brand: '', notes: [] },
      { name: 'วิบูสาร',                              address: '95/4 ม.1 ต.วังใหญ่ อ.สิงหนคร จ.สงขลา',                     phone: '081-9032954, 081-4026706',  taxId: '',             brand: '', notes: [] },
      { name: 'ออมทรัพย์วังงาน',                      address: '',                                                            phone: '',                          taxId: '',             brand: '', notes: [] },
      { name: 'กัญญาวาร์',                            address: '17/2 ม.8 ต.วะโต อ.จะนะ จ.สงขลา',                           phone: '093-4152429, 085-6918507',  taxId: '',             brand: '', notes: [] },
      { name: 'ทาก.จินดาทิพย์',                       address: '35/11 ต.หาดทรายแก้ว อ.หาดใหญ่ จ.สงขลา',                    phone: '089-1094615, 095-4388887',  taxId: '',             brand: '', notes: [] },
      { name: 'บ้ำชน',                                address: '',                                                            phone: '',                          taxId: '',             brand: '', notes: [] },
      { name: 'โรงเรียนทุ่งหว้าวิทยาคม',              address: '90 หมู่1 ต.ทุ่งหว้า อ.นาทวี จ.สงขลา 90160',                 phone: '089-8796403, 085-5672905',  taxId: '',             brand: '', notes: [] },
      { name: 'ไรต์กลาร์ คาเฟ่',                      address: '40/7 ม.4 ต.สะกอม อ.จะนะ จ.สงขลา',                          phone: '081-479444, 074-556111',    taxId: '',             brand: '', notes: [] },
      { name: 'น้ำมินพาณิชย์',                        address: '127/308 ม.4 ต.คลองแห อ.หาดใหญ่ จ.สงขลา',                   phone: '098-8523293, 093-6953954',  taxId: '',             brand: '', notes: [] },
      { name: 'บริ้ง คอฟฟี่',                         address: '476 ม.3 ต.โตนดด้วน อ.พัทลุง จ.พัทลุง 93170',                phone: '065-9747892, 065-4932888',  taxId: '',             brand: '', notes: [] },
      { name: 'อาหารพลสพีก',                          address: '152/2 ม.2 ต.ปากพะยูน อ.ปากพะยูน จ.พัทลุง 93120',           phone: '084-1094064',               taxId: '',             brand: '', notes: [] },
      { name: 'สกา',                                   address: '222 หมู่3 ต.บ้านนา อ.บ้านนา จ.พัทลุง',                      phone: '095-4106559, 081-9576068',  taxId: '',             brand: '', notes: [] },
      { name: 'ตีรัย',                                address: '60 ม.11 บ้านทุ่งแม่ตลาด ต.บ้านนา อ.บ้านนา จ.พัทลุง',      phone: '081-3886974, 093-5169169',  taxId: '',             brand: '', notes: [] },
      { name: 'คีลีอัน วอเตอร์',                      address: '160/1 ม.3 ต.บ้านนา อ.บ้านนา จ.พัทลุง',                     phone: '081-6335029, 081-9895456',  taxId: '',             brand: '', notes: [] },
      { name: 'มดใจอาชาน',                            address: '500/5 หมู่5 ต.แม่ขรี อ.ตะโหมด จ.พัทลุง',                    phone: '089-8717994',               taxId: '',             brand: '', notes: [] },
      { name: 'อบไก้บสุทธิ์',                         address: '',                                                            phone: '085-5619798',               taxId: '',             brand: '', notes: [] },
      { name: 'สังทอง',                               address: '4/19 ม.6 ต.เขาหัวช้าง อ.เมือง จ.สงขลา',                    phone: '093-2799045',               taxId: '',             brand: '', notes: [] },
      { name: 'คูม เจาะจิกอลาซา',                    address: '',                                                            phone: '084-2596880, 082-6030253',  taxId: '',             brand: '', notes: [] },
      { name: 'คล',                                    address: '',                                                            phone: '',                          taxId: '',             brand: '', notes: [] },
      { name: 'ทาก.สุวรรณแก้ว',                       address: '83/6 ม.7 ต.กระแสสินธุ์ อ.สิงหนคร จ.สงขลา 90190',            phone: '063-9676056, 086-9683864',  taxId: '',             brand: '', notes: [] },
      { name: 'ไรต์กลาง',                             address: '70/1 ม.4 ต.คลองทราย อ.นาทวี จ.สงขลา',                      phone: '084-8486640, 088-3979959',  taxId: '',             brand: '', notes: [] },
      { name: 'ร้านเคหะดรัง',                         address: '24 ต.บ้านพรุ อ.หาดใหญ่ จ.สงขลา 90250',                      phone: '080-3840273, 064-3412218',  taxId: '',             brand: '', notes: note('ค้าง 1 ปี ไม่มีเงิน 1 เดือน') },
      { name: 'ท่าแหนปาใส',                           address: '189 ม.8 ต.ท่าแหน อ.ท่าแหน จ.สตูล 91150',                    phone: '080-3257990, 084-1415010',  taxId: '',             brand: '', notes: [] },
      { name: 'บจก. ดีจีน (ประเทศไทย)',               address: '6 ม.7 ซ.หน้าท่า ต.สะเดา อ.สะเดา จ.สงขลา',                  phone: '074-536818',                taxId: '0905557001788', brand: '', notes: [] },
      { name: 'น้ำมินนาไอร์แลนด์',                    address: '47/8 ม.7 ต.คลองแห อ.หาดใหญ่ จ.สงขลา',                      phone: '062-6966205',               taxId: '',             brand: '', notes: [] },
      { name: 'ตา',                                    address: '109/8 ม.1 ต.ดีลง ต.ยาง อ.ยะหา จ.ปัตตานี',                  phone: '063-9895698',               taxId: '',             brand: '', notes: [] },
      { name: 'น้ำไก่',                               address: '334 ม.4 ต.คำแพงเพชร อ.รัตภูมิ จ.สงขลา 90180',               phone: '064-8928598, 089-0049924',  taxId: '',             brand: '', notes: [] },
      { name: 'บจก.โกลด์สตาร์วอเตอร์เทคโนโลยี',      address: '91 ถ.บ้านพรุธานี10 ต.บ้านพรุ อ.หาดใหญ่ จ.สงขลา',           phone: '063-4962764, 096-6292544',  taxId: '',             brand: '', notes: note('จ่าย 50% ก่อน หลังส่งอีก 50%') },
      { name: 'ประกาศน้ำสีลัน',                       address: '90 ม.2 ต.คลองหอยโข่ง อ.รัตภูมิ จ.สงขลา 90105',              phone: '089-3985117',               taxId: '',             brand: '', notes: [] },
      { name: 'จิมทซัม',                              address: '103 ต.คลองอู่เรือ ต.บ้านพรุ จ.สงขลา',                       phone: '082-2961321',               taxId: '',             brand: '', notes: [] },
      { name: 'กุ๊กี้',                               address: '9/4 ม.6 ต.หูแร่ อ.คลองหอยโข่ง จ.สงขลา',                    phone: '081-6097394, 089-5958100',  taxId: '',             brand: '', notes: [] },
      { name: 'นาซา',                                  address: '119/1 ม.3 ต.ทุ่งใหญ่ อ.หาดใหญ่ จ.สงขลา',                   phone: '088-2371435, 099-7464614',  taxId: '',             brand: '', notes: [] },
      { name: 'กทิพย์',                               address: '46/3 ม.4 ต.โตนดด้วน อ.เมือง จ.สงขลา',                      phone: '089-0367919, 087-2909540',  taxId: '',             brand: '', notes: [] },
      { name: 'อาหมัด',                               address: '',                                                            phone: '062-2265759',               taxId: '',             brand: '', notes: [] },
      { name: 'ยิ้มแย้ม',                             address: '146 ม.14 ต.สตูล อ.เมืองสตูล จ.สตูล',                         phone: '099-4782177, 087-4752493',  taxId: '',             brand: '', notes: [] },
      { name: 'H2O ป้าก',                             address: '',                                                            phone: '099-9584119',               taxId: '',             brand: '', notes: [] },
    ];
    // DETERMINISTIC ids — every device produces the SAME id for the same
    // customer (random uuids previously caused cross-device id mismatch → deletes
    // never propagated + re-seed duplicates).
    return customers.map((c, i) => ({ id: 'cust-seed-' + (i + 1), ...c, createdAt: now }));
  },

  _seedCustomers() {
    const seeded   = this._defaultCustomers();
    const existing = this.getCustomers();
    const haveIds  = new Set(existing.filter(c => c && c.id).map(c => c.id));
    this.saveCustomers([...existing, ...seeded.filter(c => !haveIds.has(c.id))]);
  },

  // ── One-time: normalise seed-customer ids to the deterministic scheme ──────
  // Devices that kept the OLD random-uuid seed customers have different ids for
  // the same customer than devices that restored the deterministic set → a
  // delete on one never matches the other. Remap by NAME to the canonical
  // deterministic id so every device converges. Custom (non-seed) customers are
  // left untouched. Returns true if anything changed.
  _normalizeCustomerIds() {
    const nameToId = new Map(this._defaultCustomers().map(c => [c.name, c.id]));
    const cur = this.getCustomers();
    let changed = false;
    const remapped = cur.map(c => {
      if (!c) return c;
      const detId = nameToId.get(c.name);
      if (detId && c.id !== detId) { changed = true; return { ...c, id: detId }; }
      return c;
    });
    if (!changed) return false;
    // De-dupe by id (a device might have had both a random-id and deterministic copy)
    const byId = new Map();
    remapped.forEach(c => { if (c && c.id) byId.set(c.id, c); });
    this.saveCustomers([...byId.values()]);
    return true;
  },

  _seedPricing() {
    const products = this.getProducts();
    const pid = (name) => { const p = products.find(x => x.name === name); return p ? p.id : null; };
    const prices = [
      { name: 'ขวด PET 350 มล.',          price: 1.25 },
      { name: 'ขวด PET 350 มล. เกลี้ยง',  price: 1.25 },
      { name: 'ขวด PET 500 มล.',          price: 1.30 },
      { name: 'ขวด PET 600 มล.',          price: 1.35 },
      { name: 'ขวด PET 600 มล. ห่อเล็ก', price: 1.40 },
      { name: 'ขวด PET 600 มล. เกลี้ยง',  price: 1.40 },
      { name: 'ขวด PET 830 มล.',          price: 1.40 },
      { name: 'ขวด PET 1500 มล.',         price: 2.90 },
      { name: 'ฝาขวด PET',               price: 0.15 },
      { name: 'ถุงขวด 350(ใส)',           price: 75   },
      { name: 'ถุงขวด 600(ขุ่น)',          price: 75   },
      { name: 'ถุงขวด 600(ใส)',           price: 70   },
      { name: 'ถุงขวด 830(ขุ่น) เกรด A',  price: 92   },
      { name: 'ถุงขวด 830(ขุ่น) เกรด B',  price: 68   },
      { name: 'ถุงขวด 830(ใส)',           price: 55   },
      { name: 'ถุงขวด 1500',             price: 60   },
      { name: 'ฝาถัง 20 ลิตร',           price: 5    },
      { name: 'ถังน้ำ 20 ลิตร',           price: 68   },
      { name: 'PVC 350 (13.5x15)',        price: 75   },
      { name: 'PVC 600 (16.5x16.5)',      price: 70   },
      { name: 'PVC 830 (18.5x16)',        price: 70   },
      { name: 'PVC 1500 (18.5x16)',       price: 70   },
      { name: 'ฟิล์มม้วน',               price: 65   },
      { name: 'บล็อกสกรีน 350 มล.',       price: 700  },
      { name: 'บล็อกสกรีน 600 มล.',       price: 700  },
      { name: 'บล็อกสกรีน 830 มล.',       price: 700  },
      { name: 'บล็อกสกรีน 1500 มล.',      price: 700  },
      { name: 'บล็อกสกรีน 20 ลิตร',       price: 700  },
      { name: 'สีสกรีน',                  price: 500  },
      { name: 'ฝาถังใส',                 price: 5    },
    ];
    prices.forEach(item => {
      const productId = pid(item.name);
      if (productId) this.upsertPrice(productId, '', 'รับหน้าโรงงาน', item.price);
    });

    // Standard "จัดส่ง" prices (default for all customers unless overridden)
    const deliveryPrices = [
      { name: 'ขวด PET 350 มล.',          price: 1.35 },
      { name: 'ขวด PET 350 มล. เกลี้ยง',  price: 1.35 },
      { name: 'ขวด PET 600 มล.',          price: 1.45 },
      { name: 'ขวด PET 600 มล. ห่อเล็ก', price: 1.55 },
      { name: 'ขวด PET 600 มล. เกลี้ยง',  price: 1.55 },
      { name: 'ขวด PET 830 มล.',          price: 1.55 },
      { name: 'ขวด PET 1500 มล.',         price: 3.00 },
      { name: 'ฝาขวด PET',               price: 0.16 },
      { name: 'ถุงขวด 350(ใส)',           price: 75   },
      { name: 'ถุงขวด 600(ขุ่น)',          price: 75   },
      { name: 'ถุงขวด 600(ใส)',           price: 55   },
      { name: 'ถุงขวด 830(ขุ่น) เกรด A',  price: 86   },
      { name: 'ถุงขวด 830(ขุ่น) เกรด B',  price: 62   },
      { name: 'ถุงขวด 830(ใส)',           price: 55   },
      { name: 'ถุงขวด 1500',             price: 55   },
      { name: 'ฝาถัง 20 ลิตร',           price: 5    },
      { name: 'ถังน้ำ 20 ลิตร',           price: 70   },
      { name: 'PVC 350 (13.5x15)',        price: 70   },
      { name: 'PVC 600 (16.5x16.5)',      price: 70   },
      { name: 'PVC 830 (18.5x16)',        price: 70   },
      { name: 'PVC 1500 (18.5x16)',       price: 70   },
      { name: 'ฟิล์มม้วน',               price: 65   },
      { name: 'บล็อกสกรีน 350 มล.',       price: 700  },
      { name: 'บล็อกสกรีน 600 มล.',       price: 700  },
      { name: 'บล็อกสกรีน 830 มล.',       price: 700  },
      { name: 'บล็อกสกรีน 1500 มล.',      price: 700  },
      { name: 'บล็อกสกรีน 20 ลิตร',       price: 700  },
      { name: 'สีสกรีน',                  price: 500  },
      { name: 'ฝาถังใส',                 price: 5    },
    ];
    deliveryPrices.forEach(item => {
      const productId = pid(item.name);
      if (productId) this.upsertPrice(productId, '', 'จัดส่ง', item.price);
    });

    // Per-customer "จัดส่ง" prices (customer-specific overrides)
    const customers = this.getCustomers();
    const cid = (name) => { const c = customers.find(x => x.name === name); return c ? c.id : null; };
    const custPrices = [
      // สงขลา เฮลส์ตรี๊ - higher pricing tier
      { c: 'สงขลา เฮลส์ตรี๊', p: 'ขวด PET 350 มล.',          price: 1.55 },
      { c: 'สงขลา เฮลส์ตรี๊', p: 'ขวด PET 350 มล. เกลี้ยง',  price: 1.55 },
      { c: 'สงขลา เฮลส์ตรี๊', p: 'ขวด PET 600 มล. ห่อเล็ก', price: 1.40 },
      { c: 'สงขลา เฮลส์ตรี๊', p: 'ขวด PET 600 มล. เกลี้ยง',  price: 1.40 },
      { c: 'สงขลา เฮลส์ตรี๊', p: 'ขวด PET 830 มล.',          price: 1.55 },
      { c: 'สงขลา เฮลส์ตรี๊', p: 'ขวด PET 1500 มล.',         price: 2.95 },
      // เชากลอกการค้า - discount tier
      { c: 'เชากลอกการค้า', p: 'ขวด PET 350 มล.',          price: 1.15 },
      { c: 'เชากลอกการค้า', p: 'ขวด PET 350 มล. เกลี้ยง',  price: 1.15 },
      { c: 'เชากลอกการค้า', p: 'ขวด PET 600 มล.',          price: 1.25 },
      { c: 'เชากลอกการค้า', p: 'ขวด PET 830 มล.',          price: 1.30 },
      // เบสลา - discount tier
      { c: 'เบสลา', p: 'ขวด PET 350 มล.',          price: 1.15 },
      { c: 'เบสลา', p: 'ขวด PET 600 มล.',          price: 1.25 },
      { c: 'เบสลา', p: 'ขวด PET 600 มล. เกลี้ยง',  price: 1.40 },
      { c: 'เบสลา', p: 'ขวด PET 830 มล.',          price: 1.40 },
      { c: 'เบสลา', p: 'ขวด PET 1500 มล.',         price: 3.00 },
      // เย็นใจ
      { c: 'เย็นใจ', p: 'ขวด PET 600 มล. ห่อเล็ก', price: 1.45 },
      { c: 'เย็นใจ', p: 'ขวด PET 830 มล.',          price: 1.45 },
      { c: 'เย็นใจ', p: 'ขวด PET 1500 มล.',         price: 2.95 },
    ];
    custPrices.forEach(item => {
      const productId = pid(item.p);
      const customerId = cid(item.c);
      if (productId && customerId) this.upsertPrice(productId, customerId, 'จัดส่ง', item.price);
    });
  },

  // ─── RETURNS (รายการคืนสินค้า) ───────────────────────────────────────────────
  getReturns()          { return this._get(this.K.RETURNS); },
  saveReturns(v)        { this._set(this.K.RETURNS, v); },
  getReturnById(id)     { return this.getReturns().find(r => r.id === id) || null; },
  addReturn(r)          { const a = this.getReturns(); a.unshift(r); this.saveReturns(a); },
  updateReturn(id, patch) {
    const a = this.getReturns(), i = a.findIndex(r => r.id === id);
    if (i >= 0) { a[i] = { ...a[i], ...patch }; this.saveReturns(a); return a[i]; }
    return null;
  },
  deleteReturn(id)      { this.saveReturns(this.getReturns().filter(r => r.id !== id)); },
  // หา returns ที่ยังไม่ได้หักออกจากใบกำกับ (pendingDeduction)
  getPendingReturns()   { return this.getReturns().filter(r => !r.deductedInvoice); },

  // ─── ERROR LOG ───────────────────────────────────────────────────────────────
  getErrors()  { return this._get(this.K.ERRORS); },
  clearErrors(){ this._set(this.K.ERRORS, []); },
  logError(type, message, detail = {}) {
    try {
      const errors = this.getErrors();
      const entry = {
        id:        Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        timestamp: new Date().toISOString(),
        type,
        message:   String(message).slice(0, 500),
        page:      typeof window !== 'undefined' ? window.location.pathname.split('/').pop() : '',
        user:      (() => { try { const s = JSON.parse(sessionStorage.getItem('wt_session')); return s ? s.username : 'guest'; } catch { return 'guest'; } })(),
        detail
      };
      errors.unshift(entry);
      if (type !== 'INV-TRACE' && typeof window !== 'undefined' && window.CloudLogs) {
        try { window.CloudLogs.enqueue('error', entry); } catch {}
      }
      // เก็บแค่ 200 รายการล่าสุด
      if (errors.length > 200) errors.length = 200;
      this._set(this.K.ERRORS, errors);
    } catch(e) { /* ป้องกัน infinite loop ถ้า logError เกิด error เอง */ }
  },

  // ─── AUTO BACKUP ─────────────────────────────────────────────────────────────
  isBackupDue() {
    const ab = (this.getSettings() || {}).autoBackup;
    if (!ab || !ab.enabled) return false;
    if (!ab.lastBackupAt) return true;
    const diffDays = (Date.now() - new Date(ab.lastBackupAt)) / 86400000;
    return diffDays >= ({ daily: 1, weekly: 7, monthly: 30 }[ab.interval] || 7);
  },

  markBackupDone() {
    const cfg = this.getSettings();
    if (!cfg.autoBackup) cfg.autoBackup = {};
    cfg.autoBackup.lastBackupAt = new Date().toISOString();
    this.saveSettings(cfg);
  },

  buildBackupPayload() {
    const d = { exportDate: new Date().toISOString(), exportVersion: '2.1' };
    d.settings   = this.getSettings();
    d.payMethods = this.getPayMethods();
    d.pricing    = this.getPricing();
    d.users      = this.getUsers().map(u => ({ ...u, password: '[HASHED]' }));
    d.customers  = this.getCustomers();
    d.products   = this.getProducts();
    d.invoices   = this.getInvoices();
    d.payments   = this.getPayments();
    d.versions   = this.getVersions();
    d.activity   = this.getActivity();
    d.logins     = this.getLogins();
    // v2.1 — previously MISSING from every backup (returns/cap stock/price
    // history/transfer accounts/invoice counter silently absent from auto
    // backups and logout restore points; discovered during data recovery).
    d.returns          = this.getReturns();
    d.capColors        = this.getCapColors();
    d.capReceipts      = this.getCapReceipts();
    d.capDeductions    = this.getCapDeductions();
    d.priceHistory     = this.getPriceHistory();
    d.transferAccounts = this.getTransferAccounts();
    d.invCounter       = this._getObj(this.K.COUNTER, {});
    return d;
  },

  runAutoBackup(username) {
    if (!this.isBackupDue()) return;
    try {
      const json  = JSON.stringify(this.buildBackupPayload(), null, 2);
      const d     = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
      const fn    = `auto_backup_${stamp}.json`;
      const blob  = new Blob([json], { type: 'application/json' });
      const url   = URL.createObjectURL(blob);
      const a     = document.createElement('a');
      a.href = url; a.download = fn;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      this.markBackupDone();
      if (username) this.logActivity('system', username, 'Auto Backup', { file: fn });
    } catch(e) { console.warn('Auto backup failed:', e); }
  },

  // ─── DATA SNAPSHOTS ──────────────────────────────────────────────────────────
  // Stores up to 3 full-data snapshots (via DB._set — HDD-backed on Desktop,
  // LZString/IDB-backed on Web) for quick rollback.
  // Excludes: activity logs, login history, JS errors (too large / non-critical).
  _SNAP_DATA_KEYS: [
    'wt_users','wt_customers','wt_products','wt_pricing','wt_invoices',
    'wt_payments','wt_inv_counter','wt_settings','wt_versions','wt_pay_methods',
    'wt_transfer_accounts','wt_cap_colors','wt_cap_receipts','wt_cap_deductions','wt_price_history','wt_returns'
  ],
  _SNAP_OBJ_KEYS: new Set(['wt_settings', 'wt_inv_counter']),

  getSnapshots()       { return this._get('wt_snapshots'); },
  saveSnapshots(arr)   { this._set('wt_snapshots', arr); },

  createSnapshot(label, createdBy) {
    const data = {};
    this._SNAP_DATA_KEYS.forEach(k => {
      try {
        const raw = this._SNAP_OBJ_KEYS.has(k) ? this._getObj(k, null) : this._get(k);
        // Deep-clone so later in-place mutations on DB._cache never alter the snapshot
        data[k] = (raw !== null && raw !== undefined) ? JSON.parse(JSON.stringify(raw)) : null;
      } catch { data[k] = null; }
    });
    const invs = Array.isArray(data.wt_invoices) ? data.wt_invoices : [];
    const snap = {
      id: Utils.uuid(),
      label: label || '',
      createdAt: new Date().toISOString(),
      appVersion: (typeof APP_VERSION !== 'undefined') ? APP_VERSION.version : '?',
      createdBy: createdBy || '',
      stats: {
        customers: Array.isArray(data.wt_customers) ? data.wt_customers.length : 0,
        invoices:  [...new Set(invs.map(i => i.invoiceNumber))].length,
        payments:  Array.isArray(data.wt_payments)  ? data.wt_payments.length  : 0,
        products:  Array.isArray(data.wt_products)  ? data.wt_products.length  : 0,
        returns:   Array.isArray(data.wt_returns)   ? data.wt_returns.length   : 0,
      },
      data,
    };
    const snaps = this.getSnapshots();
    snaps.unshift(snap);
    if (snaps.length > 3) snaps.splice(3);   // keep latest 3
    this.saveSnapshots(snaps);
    return snap;
  },

  async rollbackToSnapshot(id, opts = {}) {
    const snap = this.getSnapshots().find(s => s.id === id);
    if (!snap || !snap.data) return false;

    // 1. Download a safety pre-rollback JSON backup BEFORE overwriting anything
    let preBackupFile = '';
    try {
      const now = new Date();
      const pad = n => String(n).padStart(2, '0');
      preBackupFile = `pre_rollback_${now.getFullYear() + 543}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.json`;
      const payload = JSON.stringify(this.buildBackupPayload(), null, 2);
      if (typeof opts.downloadFn === 'function') {
        await opts.downloadFn(preBackupFile, payload);
      } else if (typeof document !== 'undefined' && typeof Blob !== 'undefined') {
        const blob = new Blob([payload], { type: 'application/json' });
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement('a');
        a.href = url; a.download = preBackupFile;
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 3000);
      }
    } catch (e) {
      console.warn('[DB.rollbackToSnapshot] pre-rollback backup failed:', e.message || e);
    }

    // 2. Write every key via DB._set() (cache + HDD/LZString/IDB + Firestore sync)
    //    Temporarily lift the mass-delete guard so an explicit admin rollback sticks.
    const prevAllow = (window.Sync && 'allowMassDelete' in Sync) ? Sync.allowMassDelete : false;
    if (window.Sync) Sync.allowMassDelete = true;
    let restoredKeys = 0;
    try {
      Object.entries(snap.data).forEach(([k, v]) => {
        if (v !== null && v !== undefined) {
          this._set(k, JSON.parse(JSON.stringify(v)));
          restoredKeys++;
        }
      });

      // 3. Wait for Desktop HDD writes + Cloud Sync flush before reload
      if (typeof this.waitForHddWrites === 'function') {
        await this.waitForHddWrites(10000);
      }
      if (window.Sync && typeof Sync.flushNow === 'function') {
        await Sync.flushNow();
      }
    } finally {
      if (window.Sync) Sync.allowMassDelete = prevAllow;
    }

    return { ok: true, restoredKeys, preBackupFile };
  },

  deleteSnapshot(id) {
    this.saveSnapshots(this.getSnapshots().filter(s => s.id !== id));
  },
};
