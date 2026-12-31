// pc-mirror.js — Incremental PC Auto-Mirror (Cloudflare R2 + D1 manifest → local computer)
//
// Keeps a complete local mirror of every PDF, full-resolution image, and daily JSON
// database backup on the user's computer:
//   <folder>/
//     ├── data/backup_<BE_YYYY-MM-DD>.json
//     ├── image/        (payment slips, cheques, signed invoices)
//     ├── pdf/          (full raw .pdf files)
//     ├── pdf_page/     (full-res invoice page images)
//     ├── label/        (bottle labels)
//     ├── return/       (product return photos)
//     └── cap_receipt/  (bottle-cap receipt photos)
//
// Works on:
//   • Tauri Desktop: native folder picker + fs.createDir / fs.writeBinaryFile / fs.writeTextFile
//     (folders under Documents / Desktop / Downloads persist across restarts within fs.scope)
//   • Web (Chrome/Edge): File System Access API (showDirectoryPicker + IDB handle)
//   • Any arbitrary drive (e.g. D:\InvoiceArchive) / Task Scheduler: use scripts/pc-mirror.js
(function () {
  if (window.PcMirror) return;

  const CFG_KEY = 'wt_pc_mirror_cfg';
  const IDB_HANDLE_KEY = 'pc_mirror_dir';

  function _todayBE() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear() + 543}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function _safeFileName(row) {
    const raw = (row.filename && String(row.filename).trim()) || '';
    const extMatch = /\.([a-z0-9]{1,8})$/i.exec(raw || row.r2_key || '');
    const ext = extMatch ? ('.' + extMatch[1].toLowerCase()) : '';
    const inv = row.invoice_number ? String(row.invoice_number).replace(/[^A-Za-z0-9._-]/g, '_') + '_' : '';
    const id  = String(row.id || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
    const base = inv && !id.startsWith(inv) ? (inv + id) : id;
    return base.endsWith(ext) ? base : (base + ext);
  }

  function _safeKindDir(kind) {
    const k = String(kind || 'image').replace(/[^a-z0-9_-]/gi, '').toLowerCase();
    return k || 'image';
  }

  function _loadCfg() {
    try {
      const raw = localStorage.getItem(CFG_KEY);
      if (raw) return JSON.parse(raw);
    } catch {}
    return {
      folderPath: '',
      folderName: '',
      autoDaily: false,
      lastSyncAt: '',
      lastManifestTs: 0,
      mirroredCount: 0,
      lastBackupDate: '',
    };
  }

  function _saveCfg(cfg) {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch {}
  }

  // ── Web File System Access API writer ───────────────────────────────────────
  async function _getWebHandle(requestPerm) {
    if (typeof IDB === 'undefined' || !IDB.get) return null;
    const h = await IDB.get(IDB_HANDLE_KEY).catch(() => null);
    if (!h) return null;
    if (typeof h.queryPermission === 'function') {
      let perm = await h.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted' && requestPerm && typeof h.requestPermission === 'function') {
        perm = await h.requestPermission({ mode: 'readwrite' });
      }
      if (perm !== 'granted') return null;
    }
    return h;
  }

  async function _writeWebFile(rootHandle, subdir, filename, contents) {
    const dir = await rootHandle.getDirectoryHandle(subdir, { create: true });
    const fh  = await dir.getFileHandle(filename, { create: true });
    const wr  = await fh.createWritable();
    await wr.write(contents);
    await wr.close();
  }

  // ── Tauri Desktop fs writer ─────────────────────────────────────────────────
  async function _writeTauriFile(basePath, subdir, filename, contents, isBinary) {
    const { join } = window.__TAURI__.path;
    const { createDir, writeBinaryFile, writeTextFile } = window.__TAURI__.fs;
    const subPath = await join(basePath, subdir);
    await createDir(subPath, { recursive: true });
    const filePath = await join(subPath, filename);
    if (isBinary) {
      await writeBinaryFile(filePath, contents);
    } else {
      await writeTextFile(filePath, contents);
    }
  }

  let _running = false;

  const PcMirror = {
    getConfig() { return _loadCfg(); },

    setAutoDaily(enabled) {
      const cfg = _loadCfg();
      cfg.autoDaily = !!enabled;
      _saveCfg(cfg);
      return cfg;
    },

    resetCursor() {
      const cfg = _loadCfg();
      cfg.lastManifestTs = 0;
      cfg.mirroredCount = 0;
      _saveCfg(cfg);
      return cfg;
    },

    async selectFolder() {
      const cfg = _loadCfg();
      if (window.IS_TAURI && window.__TAURI__?.dialog?.open) {
        let defaultPath;
        try { defaultPath = await window.__TAURI__.path.documentDir(); } catch {}
        const picked = await window.__TAURI__.dialog.open({
          directory: true,
          multiple: false,
          defaultPath,
          title: 'เลือกโฟลเดอร์สำหรับสำรองไฟล์จาก R2 (แนะนำใต้ Documents / Desktop / Downloads)',
        });
        if (!picked) return null;
        const folderPath = Array.isArray(picked) ? picked[0] : picked;
        cfg.folderPath = folderPath;
        cfg.folderName = folderPath.split(/[\\/]/).filter(Boolean).pop() || folderPath;
        _saveCfg(cfg);
        return cfg;
      }

      if (typeof window.showDirectoryPicker === 'function') {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        if (typeof IDB !== 'undefined' && IDB.set) {
          await IDB.set(IDB_HANDLE_KEY, handle);
        }
        cfg.folderPath = handle.name;
        cfg.folderName = handle.name;
        _saveCfg(cfg);
        return cfg;
      }

      throw new Error('เบราว์เซอร์นี้ไม่รองรับการเลือกโฟลเดอร์ (ใช้แอป Desktop หรือ Chrome/Edge หรือ scripts/pc-mirror.js)');
    },

    async checkPending() {
      if (!window.R2 || typeof R2.manifest !== 'function') {
        throw new Error('R2 client ยังไม่พร้อม');
      }
      const cfg = _loadCfg();
      const res = await R2.manifest({ since: cfg.lastManifestTs || 0, limit: 1000 });
      return {
        pending: res.count || 0,
        hasMore: !!res.hasMore,
        orgId: res.orgId || R2.orgId(),
      };
    },

    // Pull all new files from R2 (via D1 manifest cursor) + write daily JSON data backup.
    // opts: { onProgress, requestPerm, writer } — `writer` allows unit testing without DOM/Tauri.
    async runSync(opts = {}) {
      if (_running) throw new Error('กำลังซิงค์อยู่แล้ว');
      if (!window.R2 || typeof R2.manifest !== 'function' || typeof R2.fetchBlob !== 'function') {
        throw new Error('R2 client ยังไม่พร้อม');
      }

      const cfg = _loadCfg();
      let writer = opts.writer || null;

      if (!writer) {
        if (window.IS_TAURI && window.__TAURI__?.fs) {
          if (!cfg.folderPath) throw new Error('ยังไม่ได้เลือกโฟลเดอร์ปลายทาง');
          writer = {
            writeBinary: (sub, fn, bytes) => _writeTauriFile(cfg.folderPath, sub, fn, bytes, true),
            writeText:   (sub, fn, text)  => _writeTauriFile(cfg.folderPath, sub, fn, text, false),
          };
        } else {
          const handle = await _getWebHandle(opts.requestPerm !== false);
          if (!handle) throw new Error('ยังไม่ได้เลือกโฟลเดอร์ หรือยังไม่ได้อนุญาตสิทธิ์เข้าถึงโฟลเดอร์');
          writer = {
            writeBinary: (sub, fn, bytes) => _writeWebFile(handle, sub, fn, bytes),
            writeText:   (sub, fn, text)  => _writeWebFile(handle, sub, fn, text),
          };
        }
      }

      _running = true;
      let downloaded = 0;
      let skippedDeleted = 0;
      let backupFile = '';
      try {
        let cursor = cfg.lastManifestTs || 0;
        let hasMore = true;
        let totalSeen = 0;

        while (hasMore) {
          const page = await R2.manifest({ since: cursor, limit: 200 });
          const files = page.files || [];
          totalSeen += files.length;
          hasMore = !!page.hasMore && files.length > 0;

          for (const row of files) {
            if (row.deleted_at != null) {
              skippedDeleted++;
              if (row.updated_at > cursor) cursor = row.updated_at;
              continue;
            }
            const subdir = _safeKindDir(row.kind);
            const fname  = _safeFileName(row);
            if (typeof opts.onProgress === 'function') {
              opts.onProgress({ done: downloaded, total: totalSeen, current: `${subdir}/${fname}` });
            }
            const { blob } = await R2.fetchBlob(row.id);
            const bytes = new Uint8Array(await blob.arrayBuffer());
            await writer.writeBinary(subdir, fname, bytes);

            downloaded++;
            cfg.mirroredCount = (cfg.mirroredCount || 0) + 1;
            if (row.updated_at > cursor) cursor = row.updated_at;
            cfg.lastManifestTs = cursor;
            _saveCfg(cfg);
          }

          if (files.length === 0) break;
        }

        // Write daily full JSON data backup alongside the mirrored media files
        if (typeof DB !== 'undefined' && typeof DB.buildBackupPayload === 'function') {
          const today = _todayBE();
          backupFile = `backup_${today}.json`;
          if (typeof opts.onProgress === 'function') {
            opts.onProgress({ done: downloaded, total: totalSeen, current: `data/${backupFile}` });
          }
          const json = JSON.stringify(DB.buildBackupPayload(), null, 2);
          await writer.writeText('data', backupFile, json);
          cfg.lastBackupDate = today;
        }

        cfg.lastSyncAt = new Date().toISOString();
        cfg.lastError = '';
        _saveCfg(cfg);
        return {
          ok: true,
          downloaded,
          skippedDeleted,
          backupFile,
          mirroredCount: cfg.mirroredCount,
          lastSyncAt: cfg.lastSyncAt,
        };
      } catch (err) {
        const msg = (err && err.message) ? err.message : String(err || 'unknown error');
        cfg.lastError = msg.slice(0, 240);
        cfg.lastErrorAt = new Date().toISOString();
        _saveCfg(cfg);
        try {
          if (typeof DB !== 'undefined' && DB.logError) {
            DB.logError('PC-MIRROR-FAIL', msg.slice(0, 240), { folder: cfg.folderPath || '', downloaded });
          }
        } catch {}
        throw err;
      } finally {
        _running = false;
      }
    },

    // Non-blocking once-per-day auto-mirror on app open (when enabled by the user).
    async maybeAutoSync() {
      const cfg = _loadCfg();
      if (!cfg.autoDaily || !cfg.folderPath) return null;
      if (cfg.lastBackupDate === _todayBE()) return null;
      try {
        // Silent: do not prompt for browser permission unexpectedly on web
        return await this.runSync({ requestPerm: false });
      } catch (e) {
        console.warn('[PcMirror] auto-sync skipped:', e.message || e);
        return null;
      }
    },

    _safeFileName,
    _todayBE,
  };

  window.PcMirror = PcMirror;
})();
