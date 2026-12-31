// image-store.js — Thumbnail-first media store + Cloudflare R2 / D1 client (Phase 3)
//
// Architecture (Option 3 — Firestore thumbnails + R2 full-res on demand):
//   • New images → tiny ~15–25 KB JPEG thumbnail stored in Firestore `images/{id}`
//     (`{ thumb, r2Key, kind, mime, size, sha256, filename, invoiceNumber, _ts, _by }`)
//     while the FULL-RES image/PDF is uploaded to Cloudflare R2 via the authenticated
//     Worker (`https://wt-invoice-files.pure-water-ska.workers.dev`).
//   • Local IndexedDB (`IDB.images`) caches thumbnails (`thumb:<id>`) and the
//     uploading device's local copy (`<id>`) for offline resilience.
//   • List/card views call `Images.resolveThumb(ref)` — NEVER hits R2.
//   • Clicking "โหลดภาพชัดเต็ม" / "ดาวน์โหลด" calls `Images.resolveFull(ref)` or
//     `Images.downloadFull(ref)` — fetches full-res from R2 only on demand, and
//     transparently falls back to legacy Firestore `{ data }` for older records.
//   • Legacy Google Drive refs (`drv|<fileId>|...`) stay readable via plain external
//     links (`Images.legacyDriveUrl`) with zero Drive API/OAuth dependency.
(function () {
  const COL = 'images';
  const PREFIX = 'img:';
  const THUMB_PREFIX = 'thumb:';
  const WORKER_URL = 'https://wt-invoice-files.pure-water-ska.workers.dev';

  const _thumbMem = new Map();  // id → thumbnail (or legacy data) data URL
  const _fullMem  = new Map();  // id → full-res data URL (session cache)
  const _metaMem  = new Map();  // id → { hasR2, r2Key, size, mime, filename, kind }

  function _capPut(map, key, val, limit) {
    if (map.size >= limit && !map.has(key)) map.clear();
    map.set(key, val);
  }

  function _orgCol() {
    if (window.Sync && Sync.ready && typeof Sync._orgRef === 'function') {
      try { return Sync._orgRef().collection(COL); } catch (e) {}
    }
    return null;
  }

  function _safeId(s) {
    return String(s || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  }

  function _dataUrlToBytes(dataUrl) {
    const idx = dataUrl.indexOf(',');
    const header = idx >= 0 ? dataUrl.slice(0, idx) : '';
    const b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
    const mimeMatch = /:([^;]+);/.exec(header);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, mime };
  }

  function _blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      if (typeof FileReader !== 'undefined') {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(fr.error || new Error('FileReader failed'));
        fr.readAsDataURL(blob);
      } else {
        blob.arrayBuffer().then(buf => {
          const bytes = new Uint8Array(buf);
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          resolve(`data:${blob.type || 'application/octet-stream'};base64,${btoa(bin)}`);
        }).catch(reject);
      }
    });
  }

  function _triggerDownloadBlob(blob, filename) {
    if (typeof document === 'undefined' || typeof URL === 'undefined') return false;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'file';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return true;
  }

  function _fmtBytes(n) {
    const v = Number(n) || 0;
    if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
    if (v >= 1024) return Math.round(v / 1024) + ' KB';
    return v + ' B';
  }

  // Bound Firestore read/write awaits so quota-exhausted backoff or flaky networks
  // never freeze image uploads/loads once R2 + local IDB already have the file.
  const FIRESTORE_OP_TIMEOUT_MS = 5000;
  function _withTimeout(promise, ms, label) {
    if (typeof setTimeout !== 'function') return Promise.resolve(promise);
    const limit = Number(ms) > 0 ? Number(ms) : FIRESTORE_OP_TIMEOUT_MS;
    let timer = null;
    return Promise.race([
      Promise.resolve(promise).finally(() => { if (timer && typeof clearTimeout === 'function') clearTimeout(timer); }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label || 'firestore'} timed out after ${limit}ms`)), limit);
      }),
    ]);
  }

  // ── Cloudflare R2 + D1 Worker Client ────────────────────────────────────────
  const R2 = {
    WORKER_URL,

    orgId() {
      if (typeof FIREBASE_CONFIG !== 'undefined' && FIREBASE_CONFIG && FIREBASE_CONFIG.orgId) {
        return FIREBASE_CONFIG.orgId;
      }
      if (window.Sync && Sync._orgId) return Sync._orgId;
      return 'main';
    },

    async getAuthToken() {
      try {
        if (window.firebase && typeof firebase.auth === 'function') {
          const user = firebase.auth().currentUser;
          if (user && typeof user.getIdToken === 'function') {
            return await user.getIdToken();
          }
        }
      } catch (e) { console.warn('[R2] getAuthToken failed:', e.message || e); }
      return '';
    },

    _fetchFn() {
      return typeof fetch === 'function' ? fetch : null;
    },

    async health() {
      const f = this._fetchFn();
      if (!f) return { ok: false, status: 0, ms: 0, error: 'fetch unavailable' };
      const t0 = Date.now();
      try {
        const res = await f(this.WORKER_URL + '/health');
        const ms = Date.now() - t0;
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok && !!data.ok, status: res.status, ms, data };
      } catch (e) {
        return { ok: false, status: 0, ms: Date.now() - t0, error: e.message || String(e) };
      }
    },

    async uploadBlob(id, body, opts = {}) {
      const f = this._fetchFn();
      if (!f) throw new Error('fetch unavailable');
      const token = await this.getAuthToken();
      if (!token) throw new Error('Firebase Auth token unavailable');
      const safeId = _safeId(id);
      const url = `${this.WORKER_URL}/orgs/${encodeURIComponent(this.orgId())}/files/${encodeURIComponent(safeId)}`;
      const headers = {
        'Authorization': 'Bearer ' + token,
        'Content-Type': opts.mime || (body && body.type) || 'application/octet-stream',
        'X-File-Kind': opts.kind || 'image',
      };
      if (opts.invoiceNumber) headers['X-Invoice-Number'] = encodeURIComponent(String(opts.invoiceNumber));
      if (opts.filename) headers['X-File-Name'] = encodeURIComponent(String(opts.filename));

      const res = await f(url, { method: 'PUT', headers, body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `R2 upload HTTP ${res.status}`);
      }
      return data;
    },

    async uploadDataUrl(id, dataUrl, opts = {}) {
      const { bytes, mime } = _dataUrlToBytes(dataUrl);
      return this.uploadBlob(id, bytes, { ...opts, mime: opts.mime || mime });
    },

    async fetchBlob(id, opts = {}) {
      const f = this._fetchFn();
      if (!f) throw new Error('fetch unavailable');
      const token = await this.getAuthToken();
      if (!token) throw new Error('Firebase Auth token unavailable');
      const safeId = _safeId(id);
      const qs = opts.download ? '?download=1' : '';
      const url = `${this.WORKER_URL}/orgs/${encodeURIComponent(this.orgId())}/files/${encodeURIComponent(safeId)}${qs}`;
      const res = await f(url, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + token },
      });
      if (!res.ok) throw new Error(`R2 download HTTP ${res.status}`);
      const blob = await res.blob();
      return {
        blob,
        mime: res.headers.get('Content-Type') || blob.type || 'application/octet-stream',
        size: parseInt(res.headers.get('X-File-Size') || '0', 10) || blob.size || 0,
        sha256: res.headers.get('X-File-Sha256') || '',
      };
    },

    async fetchDataUrl(id) {
      const { blob } = await this.fetchBlob(id);
      return _blobToDataUrl(blob);
    },

    async downloadFile(id, filename) {
      const { blob } = await this.fetchBlob(id, { download: true });
      return _triggerDownloadBlob(blob, filename || _safeId(id));
    },

    async del(id) {
      const f = this._fetchFn();
      if (!f) return { ok: false };
      const token = await this.getAuthToken();
      if (!token) return { ok: false };
      const safeId = _safeId(id);
      const url = `${this.WORKER_URL}/orgs/${encodeURIComponent(this.orgId())}/files/${encodeURIComponent(safeId)}`;
      const res = await f(url, { method: 'DELETE', headers: { 'Authorization': 'Bearer ' + token } });
      return res.json().catch(() => ({ ok: res.ok }));
    },

    async stats() {
      const f = this._fetchFn();
      if (!f) throw new Error('fetch unavailable');
      const token = await this.getAuthToken();
      if (!token) throw new Error('Firebase Auth token unavailable');
      const url = `${this.WORKER_URL}/orgs/${encodeURIComponent(this.orgId())}/stats`;
      const res = await f(url, { headers: { 'Authorization': 'Bearer ' + token } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `R2 stats HTTP ${res.status}`);
      return data;
    },

    async manifest(opts = {}) {
      const f = this._fetchFn();
      if (!f) throw new Error('fetch unavailable');
      const token = await this.getAuthToken();
      if (!token) throw new Error('Firebase Auth token unavailable');
      const qs = new URLSearchParams();
      qs.set('since', String(opts.since || 0));
      if (opts.limit) qs.set('limit', String(opts.limit));
      if (opts.includeDeleted) qs.set('includeDeleted', '1');
      if (opts.kind) qs.set('kind', opts.kind);
      const url = `${this.WORKER_URL}/orgs/${encodeURIComponent(this.orgId())}/manifest?${qs.toString()}`;
      const res = await f(url, { headers: { 'Authorization': 'Bearer ' + token } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `R2 manifest HTTP ${res.status}`);
      return data;
    },
  };

  // ── Images Store (Thumbnail-first + On-demand Full-res R2) ──────────────────
  const Images = {
    isRef(v) { return typeof v === 'string' && v.lastIndexOf(PREFIX, 0) === 0; },
    isInline(v) { return typeof v === 'string' && v.lastIndexOf('data:', 0) === 0; },

    // Legacy Google Drive reference ("drv|<fileId>|<uploadedAt>"). Drive API wiring
    // was removed in Phase 1; old records keep working as plain external links with
    // zero OAuth/SDK dependency.
    isLegacyDrive(v) { return typeof v === 'string' && v.lastIndexOf('drv|', 0) === 0; },
    legacyDriveUrl(v) {
      if (!this.isLegacyDrive(v)) return null;
      const fileId = v.split('|')[1];
      return fileId ? ('https://drive.google.com/file/d/' + encodeURIComponent(fileId) + '/view') : null;
    },

    // Downscale a data URL into a tiny ~15–25 KB JPEG thumbnail for Firestore & fast
    // list rendering. Falls back to the input unchanged in headless/Node environments.
    makeThumbnail(dataUrl, maxPx = 360, quality = 0.72) {
      if (!this.isInline(dataUrl) || typeof document === 'undefined' || typeof Image === 'undefined') {
        return Promise.resolve(dataUrl);
      }
      return new Promise((resolve) => {
        try {
          const img = new Image();
          img.onload = () => {
            try {
              let w = img.naturalWidth || img.width;
              let h = img.naturalHeight || img.height;
              if (!w || !h) { resolve(dataUrl); return; }
              if (w > maxPx || h > maxPx) {
                const ratio = Math.min(maxPx / w, maxPx / h);
                w = Math.max(1, Math.round(w * ratio));
                h = Math.max(1, Math.round(h * ratio));
              }
              const canvas = document.createElement('canvas');
              canvas.width = w;
              canvas.height = h;
              const ctx = canvas.getContext('2d');
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, w, h);
              ctx.drawImage(img, 0, 0, w, h);
              resolve(canvas.toDataURL('image/jpeg', quality));
            } catch { resolve(dataUrl); }
          };
          img.onerror = () => resolve(dataUrl);
          img.src = dataUrl;
        } catch { resolve(dataUrl); }
      });
    },

    // Store a base64 data URL and return an "img:<id>" reference.
    // Phase 3 flow:
    //   1. Save full-res locally in IDB (offline resilience) + generate tiny thumbnail.
    //   2. Upload full-res to Cloudflare R2 (indexed in D1).
    //   3. Write Firestore `images/{id}`:
    //      - If R2 succeeded → `{ thumb, r2Key, kind, mime, size, sha256, ... }` (tiny!)
    //      - If R2 unavailable/offline → `{ data: base64, kind, ... }` (safe fallback)
    async store(base64, opts = {}) {
      if (!base64 || typeof base64 !== 'string') return base64 || '';
      if (this.isRef(base64)) return base64;
      if (!this.isInline(base64)) return base64;

      const id = (typeof Utils !== 'undefined' && Utils.uuid)
        ? Utils.uuid()
        : ('i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
      const kind = opts.kind || 'image';
      const invoiceNumber = opts.invoiceNumber || '';
      const filename = opts.filename || '';

      // 1. Local IDB full copy first (durable offline on uploading device)
      try { if (typeof IDB !== 'undefined' && IDB.images) await IDB.images.set(id, base64); } catch (e) { console.warn('[Images] IDB set failed', e); }
      _capPut(_fullMem, id, base64, 16);

      // 2. Generate tiny thumbnail (~15–25 KB)
      const thumb = await this.makeThumbnail(base64, opts.thumbPx || 360, opts.thumbQuality || 0.72);
      _capPut(_thumbMem, id, thumb, 48);
      try { if (typeof IDB !== 'undefined' && IDB.images && thumb !== base64) await IDB.images.set(THUMB_PREFIX + id, thumb); } catch (e) {}

      // 3. Upload full-res to Cloudflare R2 (best-effort; falls back cleanly if offline/unauthenticated)
      let r2Meta = null;
      if (opts.skipR2 !== true) {
        try {
          r2Meta = await R2.uploadDataUrl(id, base64, { kind, invoiceNumber, filename });
        } catch (e) {
          console.warn('[Images] R2 upload skipped/failed (will use Firestore fallback):', e.message || e);
          try { if (typeof DB !== 'undefined' && DB.logError) DB.logError('R2-UPLOAD-FAIL', `Images.store(${kind}): ${e.message || e}`, { id, kind, invoiceNumber, filename }); } catch {}
        }
      }
      if (r2Meta) {
        _metaMem.set(id, {
          hasR2: true,
          r2Key: r2Meta.r2Key || '',
          size: r2Meta.size || 0,
          mime: r2Meta.mime || 'image/jpeg',
          filename,
          kind,
        });
      }

      // 4. Write Firestore images/{id} (bounded by timeout so Firestore quota backoff never hangs uploads)
      let fsOK = false;
      try {
        const col = _orgCol();
        if (col) {
          const docPayload = r2Meta
            ? {
                thumb,
                r2Key: r2Meta.r2Key,
                kind,
                mime: r2Meta.mime || 'image/jpeg',
                size: r2Meta.size || 0,
                sha256: r2Meta.sha256 || '',
                filename,
                invoiceNumber,
                _ts: Date.now(),
                _by: (window.Sync && Sync._deviceId) || '',
              }
            : {
                data: base64,
                kind,
                _ts: Date.now(),
                _by: (window.Sync && Sync._deviceId) || '',
              };
          await _withTimeout(col.doc(id).set(docPayload), opts.firestoreTimeoutMs || FIRESTORE_OP_TIMEOUT_MS, 'images.set');
          if ((window.Sync && Sync.countWrite)) Sync.countWrite('images', 1);
          fsOK = true;
          _metaMem.set(id, {
            hasR2: !!r2Meta,
            r2Key: r2Meta ? r2Meta.r2Key : '',
            size: r2Meta ? (r2Meta.size || 0) : base64.length,
            mime: r2Meta ? (r2Meta.mime || 'image/jpeg') : 'image/jpeg',
            filename,
            kind,
          });
        }
      } catch (e) {
        console.warn('[Images] Firestore put failed/timed out (kept R2/local):', e.message);
        try { if (typeof DB !== 'undefined' && DB.logError) DB.logError('IMAGE-FS-TIMEOUT', `images/${id}: ${e.message || e}`, { id, kind, invoiceNumber, r2Ok: !!r2Meta }); } catch {}
      }

      // Remote durability is satisfied if EITHER R2 accepted the full-res file OR Firestore wrote the doc.
      const remoteOK = !!r2Meta || fsOK;
      if (opts && opts.requireRemote && !remoteOK) {
        try { if (typeof IDB !== 'undefined' && IDB.images) await IDB.images.delete(id); } catch (e) {}
        _fullMem.delete(id);
        _thumbMem.delete(id);
        throw new Error('image upload to server failed (offline/quota)');
      }
      return PREFIX + id;
    },

    // Store an invoice PDF page preview + optional full .pdf binary (for pdf-import & invoice-create).
    // Writes tiny page thumbnail to Firestore `pdf_pages/{invNum}` (always pointing to the LATEST
    // revision) and uploads full-res page + raw PDF to R2.
    // When opts.editCount (number, e.g. 0, 1, 2) is provided, stores immutable per-revision R2 IDs
    // (`pdf_{invNum}_E0`, `pdf_{invNum}_E1`, …) so editing never overwrites previous PDFs in R2
    // or PC Auto-Mirror.
    async storePdf(invoiceNumber, pageJpeg, pdfBlob, filename, opts = {}) {
      const safeNum = _safeId(invoiceNumber);
      const hasRev = opts && typeof opts.editCount === 'number' && Number.isFinite(opts.editCount) && opts.editCount >= 0;
      const revSuffix = hasRev ? ('_E' + Math.floor(opts.editCount)) : '';
      const r2PageId = 'pdfpage_' + safeNum + revSuffix;
      const r2PdfId  = 'pdf_' + safeNum + revSuffix;
      let pageThumb = pageJpeg || '';
      let pageR2 = null;
      let pdfR2  = null;

      if (pageJpeg) {
        pageThumb = await this.makeThumbnail(pageJpeg, 480, 0.74);
        try {
          pageR2 = await R2.uploadDataUrl(r2PageId, pageJpeg, {
            kind: 'pdf_page',
            invoiceNumber,
            filename: `${safeNum}${revSuffix}_page.jpg`,
          });
        } catch (e) {
          console.warn('[Images.storePdf] R2 page upload failed:', e.message || e);
          try { if (typeof DB !== 'undefined' && DB.logError) DB.logError('R2-UPLOAD-FAIL', `storePdf page (${invoiceNumber}): ${e.message || e}`, { r2PageId, invoiceNumber }); } catch {}
        }
      }

      if (pdfBlob) {
        try {
          pdfR2 = await R2.uploadBlob(r2PdfId, pdfBlob, {
            kind: 'pdf',
            mime: 'application/pdf',
            invoiceNumber,
            filename: filename || `${safeNum}${revSuffix}.pdf`,
          });
        } catch (e) {
          console.warn('[Images.storePdf] R2 PDF upload failed:', e.message || e);
          try { if (typeof DB !== 'undefined' && DB.logError) DB.logError('R2-UPLOAD-FAIL', `storePdf pdf (${invoiceNumber}): ${e.message || e}`, { r2PdfId, invoiceNumber }); } catch {}
        }
      }

      if (window.Sync && Sync.ready && typeof Sync._orgRef === 'function') {
        const docData = {
          image: pageR2 ? pageThumb : (pageJpeg || ''),
          invoiceNumber,
          uploadedAt: new Date().toISOString(),
          _by: Sync._deviceId || '',
        };
        if (hasRev) docData.editCount = Math.floor(opts.editCount);
        if (pageR2) {
          docData.r2PageId = r2PageId;
          docData.r2PageKey = pageR2.r2Key;
          docData.pageSize = pageR2.size || 0;
        }
        if (pdfR2) {
          docData.r2PdfId = r2PdfId;
          docData.r2PdfKey = pdfR2.r2Key;
          docData.pdfFilename = filename || `${safeNum}${revSuffix}.pdf`;
          docData.pdfSize = pdfR2.size || 0;
        }
        if (Sync.countWrite) Sync.countWrite('pdf_pages', 1);
        try {
          await _withTimeout(Sync._orgRef().collection('pdf_pages').doc(invoiceNumber).set(docData), FIRESTORE_OP_TIMEOUT_MS, 'pdf_pages.set');
        } catch (e) {
          console.warn('[Images] Firestore pdf_pages put failed/timed out (kept R2):', e.message);
          try { if (typeof DB !== 'undefined' && DB.logError) DB.logError('IMAGE-FS-TIMEOUT', `pdf_pages/${invoiceNumber}: ${e.message || e}`, { invoiceNumber, r2PdfOk: !!pdfR2 }); } catch {}
        }
      }

      return { pageR2, pdfR2, r2PageId, r2PdfId };
    },

    // Read metadata for an img:<id> ref (from memory or Firestore).
    async getMeta(value) {
      if (!this.isRef(value)) return { hasR2: false, size: 0, mime: 'image/jpeg', filename: '', kind: 'image' };
      const id = value.slice(PREFIX.length);
      if (_metaMem.has(id)) return _metaMem.get(id);
      try {
        const col = _orgCol();
        if (col) {
          const doc = await _withTimeout(col.doc(id).get(), FIRESTORE_OP_TIMEOUT_MS, 'images.getMeta');
          if (window.Sync && typeof Sync.countRead === 'function') Sync.countRead('images:meta', 1);
          if (doc.exists && doc.data()) {
            const d = doc.data();
            const meta = {
              hasR2: !!d.r2Key,
              r2Key: d.r2Key || '',
              size: d.size || (d.data ? d.data.length : 0),
              mime: d.mime || 'image/jpeg',
              filename: d.filename || '',
              kind: d.kind || 'image',
            };
            _metaMem.set(id, meta);
            return meta;
          }
        }
      } catch (e) {}
      return { hasR2: false, size: 0, mime: 'image/jpeg', filename: '', kind: 'image' };
    },

    // Fast preview resolution — IDB / Firestore thumbnail first (zero R2 calls in normal flow),
    // with automatic R2 fallback if Firestore doc wasn't written (e.g. uploaded during quota outage).
    async resolveThumb(value) {
      if (!value) return '';
      if (this.isInline(value)) return value;
      if (!this.isRef(value)) return value;
      const id = value.slice(PREFIX.length);
      if (_thumbMem.has(id)) return _thumbMem.get(id);
      if (_fullMem.has(id)) return _fullMem.get(id);
      try {
        if (typeof IDB !== 'undefined' && IDB.images) {
          const th = await IDB.images.get(THUMB_PREFIX + id);
          if (th) { _capPut(_thumbMem, id, th, 48); return th; }
          const localFull = await IDB.images.get(id);
          if (localFull) { _capPut(_thumbMem, id, localFull, 48); return localFull; }
        }
      } catch (e) { console.warn('[Images] IDB get failed', e); }
      try {
        const col = _orgCol();
        if (col) {
          const doc = await _withTimeout(col.doc(id).get(), FIRESTORE_OP_TIMEOUT_MS, 'images.resolveThumb');
          if (window.Sync && typeof Sync.countRead === 'function') Sync.countRead('images:thumb', 1);
          if (doc.exists && doc.data()) {
            const d = doc.data();
            _metaMem.set(id, {
              hasR2: !!d.r2Key,
              r2Key: d.r2Key || '',
              size: d.size || (d.data ? d.data.length : 0),
              mime: d.mime || 'image/jpeg',
              filename: d.filename || '',
              kind: d.kind || 'image',
            });
            const payload = d.thumb || d.data || '';
            if (payload) {
              try {
                if (typeof IDB !== 'undefined' && IDB.images) {
                  await IDB.images.set(d.thumb ? (THUMB_PREFIX + id) : id, payload);
                }
              } catch (e) {}
              _capPut(_thumbMem, id, payload, 48);
              return payload;
            }
          }
        }
      } catch (e) { console.warn('[Images] Firestore resolveThumb failed', e.message); }

      // Fallback: if Firestore thumbnail doc was missing (e.g. uploaded while Firestore quota
      // was exhausted), fetch from R2 once, generate & cache thumbnail locally in IDB.
      try {
        const fullDataUrl = await R2.fetchDataUrl(id);
        if (fullDataUrl) {
          const thumb = await this.makeThumbnail(fullDataUrl, 360, 0.72);
          _capPut(_fullMem, id, fullDataUrl, 16);
          _capPut(_thumbMem, id, thumb, 48);
          _metaMem.set(id, {
            hasR2: true,
            r2Key: '',
            size: fullDataUrl.length,
            mime: 'image/jpeg',
            filename: '',
            kind: 'image',
          });
          try {
            if (typeof IDB !== 'undefined' && IDB.images) {
              await IDB.images.set(THUMB_PREFIX + id, thumb);
              await IDB.images.set(id, fullDataUrl);
            }
          } catch (e) {}
          return thumb;
        }
      } catch (e) { /* not in R2 or offline */ }
      return '';
    },

    // Default resolve() returns thumbnail/cached copy (fast & backward-compatible).
    async resolve(value) {
      return this.resolveThumb(value);
    },

    // On-demand full-resolution fetch: returns local full copy if present, otherwise
    // downloads full-res from Cloudflare R2 (or falls back to Firestore `data` for
    // older unmigrated records).
    async resolveFull(value) {
      if (!value) return '';
      if (this.isInline(value)) return value;
      if (!this.isRef(value)) return value;
      const id = value.slice(PREFIX.length);
      if (_fullMem.has(id)) return _fullMem.get(id);

      // Check local full IDB copy (present on the device that originally uploaded it)
      try {
        if (typeof IDB !== 'undefined' && IDB.images) {
          const local = await IDB.images.get(id);
          if (local) { _capPut(_fullMem, id, local, 16); return local; }
        }
      } catch (e) {}

      // Check Firestore metadata → if R2-backed (or if Firestore doc is missing/timed out),
      // download full-res from R2 on demand.
      const meta = await this.getMeta(value);
      if ((meta && meta.hasR2) || !meta || !meta.size) {
        try {
          const fullDataUrl = await R2.fetchDataUrl(id);
          if (fullDataUrl) {
            _capPut(_fullMem, id, fullDataUrl, 16);
            return fullDataUrl;
          }
        } catch (e) {
          console.warn('[Images] R2 resolveFull failed, falling back to thumbnail:', e.message || e);
        }
      }

      // Legacy Firestore doc (or offline fallback)
      return this.resolveThumb(value);
    },

    // Download the original full-resolution file to the user's disk on click.
    async downloadFull(value, fallbackFilename) {
      if (!value) return false;
      if (this.isLegacyDrive(value)) {
        const url = this.legacyDriveUrl(value);
        if (url && typeof window !== 'undefined') window.open(url, '_blank', 'noopener');
        return !!url;
      }
      if (this.isRef(value)) {
        const id = value.slice(PREFIX.length);
        const meta = await this.getMeta(value);
        const dlName = fallbackFilename || meta.filename || `${id}.jpg`;
        if (meta && meta.hasR2) {
          return R2.downloadFile(id, dlName);
        }
        const dataUrl = await this.resolveFull(value);
        if (!dataUrl) return false;
        const { bytes, mime } = _dataUrlToBytes(dataUrl);
        return _triggerDownloadBlob(new Blob([bytes], { type: mime }), dlName);
      }
      if (this.isInline(value)) {
        const { bytes, mime } = _dataUrlToBytes(value);
        return _triggerDownloadBlob(new Blob([bytes], { type: mime }), fallbackFilename || 'image.jpg');
      }
      return false;
    },

    // Populate all lazy <img data-imgref="img:..."> elements inside a root container.
    loadThumbs(root) {
      if (typeof document === 'undefined') return;
      const scope = root || document;
      scope.querySelectorAll('img[data-imgref]').forEach(async img => {
        const ref = img.dataset.imgref;
        if (!ref || img.getAttribute('src')) return;
        try {
          const b = await this.resolveThumb(ref);
          if (b) img.src = b;
        } catch (e) {}
      });
    },

    // Shared thumbnail-first Lightbox viewer (for versions.html, returns.html, cap-stock.html).
    // Opens immediately with the fast thumbnail, and offers on-demand "โหลดภาพชัดเต็ม"
    // + "ดาวน์โหลด" buttons when backed by R2.
    openViewer(src, opts = {}) {
      if (!src || typeof document === 'undefined') return;
      if (this.isLegacyDrive(src)) {
        const u = this.legacyDriveUrl(src);
        if (u) window.open(u, '_blank', 'noopener');
        return;
      }
      let ov = document.getElementById('wtImgViewer');
      if (!ov) {
        ov = document.createElement('div');
        ov.id = 'wtImgViewer';
        ov.style.cssText = 'position:fixed;inset:0;z-index:99990;background:rgba(0,0,0,.88);display:none;flex-direction:column;align-items:center;justify-content:center;padding:12px;';
        ov.innerHTML = `
          <div style="width:100%;max-width:960px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;background:rgba(24,24,27,.95);border:1px solid #3f3f46;border-radius:10px 10px 0 0;color:#fff;font-size:13px" onclick="event.stopPropagation()">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong id="wtIvTitle">รูปภาพ</strong>
              <span id="wtIvBadge" class="badge bg-warning text-dark" style="font-size:11px">⚡ ภาพตัวอย่าง</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <button type="button" id="wtIvFullBtn" class="btn btn-sm btn-primary py-0 px-2" style="display:none"><i class="bi bi-zoom-in me-1"></i>โหลดภาพชัดเต็ม</button>
              <button type="button" id="wtIvDlBtn" class="btn btn-sm btn-success py-0 px-2"><i class="bi bi-download me-1"></i>ดาวน์โหลด</button>
              <button type="button" id="wtIvCloseBtn" class="btn btn-sm btn-outline-light py-0 px-2"><i class="bi bi-x-lg"></i></button>
            </div>
          </div>
          <div style="width:100%;max-width:960px;background:#111;border:1px solid #3f3f46;border-top:0;border-radius:0 0 10px 10px;padding:12px;display:flex;flex-direction:column;align-items:center;justify-content:center;max-height:82vh;overflow:auto" onclick="event.stopPropagation()">
            <img id="wtIvImg" src="" style="max-width:100%;max-height:74vh;object-fit:contain;border-radius:6px">
            <div id="wtIvStatus" style="color:#a1a1aa;font-size:12px;margin-top:8px"></div>
          </div>`;
        ov.addEventListener('click', () => { ov.style.display = 'none'; });
        document.body.appendChild(ov);
        document.getElementById('wtIvCloseBtn').addEventListener('click', () => { ov.style.display = 'none'; });
      }

      const imgEl   = document.getElementById('wtIvImg');
      const titleEl = document.getElementById('wtIvTitle');
      const badgeEl = document.getElementById('wtIvBadge');
      const fullBtn = document.getElementById('wtIvFullBtn');
      const dlBtn   = document.getElementById('wtIvDlBtn');
      const stEl    = document.getElementById('wtIvStatus');

      titleEl.textContent = opts.title || 'รูปภาพ';
      imgEl.src = '';
      stEl.textContent = '';
      fullBtn.style.display = 'none';
      fullBtn.disabled = false;
      fullBtn.innerHTML = '<i class="bi bi-zoom-in me-1"></i>โหลดภาพชัดเต็ม';
      badgeEl.className = 'badge bg-secondary';
      badgeEl.textContent = 'กำลังโหลด...';
      ov.style.display = 'flex';

      const dlName = opts.filename || 'image.jpg';
      dlBtn.onclick = async () => {
        dlBtn.disabled = true;
        stEl.textContent = 'กำลังดาวน์โหลดไฟล์เต็ม...';
        try { await this.downloadFull(src, dlName); stEl.textContent = 'ดาวน์โหลดแล้ว'; }
        catch (e) { stEl.textContent = 'ดาวน์โหลดไม่สำเร็จ: ' + (e.message || e); }
        dlBtn.disabled = false;
      };

      if (this.isRef(src)) {
        const id = src.slice(PREFIX.length);
        const alreadyFull = _fullMem.has(id);
        (alreadyFull ? this.resolveFull(src) : this.resolveThumb(src)).then(async b => {
          if (b) imgEl.src = b;
          const meta = await this.getMeta(src);
          if (meta.hasR2 && !alreadyFull) {
            badgeEl.className = 'badge bg-warning text-dark';
            badgeEl.textContent = '⚡ ภาพตัวอย่าง (Firestore)';
            fullBtn.style.display = '';
            fullBtn.innerHTML = `<i class="bi bi-zoom-in me-1"></i>โหลดภาพชัดเต็ม${meta.size ? ` (${_fmtBytes(meta.size)})` : ''}`;
            stEl.textContent = 'แสดงภาพตัวอย่างแบบเร็ว — กด "โหลดภาพชัดเต็ม" หรือ "ดาวน์โหลด" เพื่อดึงไฟล์เต็มจาก R2';
            fullBtn.onclick = async () => {
              fullBtn.disabled = true;
              fullBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังโหลดจาก R2...';
              try {
                const full = await this.resolveFull(src);
                if (full) imgEl.src = full;
                badgeEl.className = 'badge bg-success';
                badgeEl.textContent = `✓ ภาพชัดเต็ม (R2${meta.size ? ' · ' + _fmtBytes(meta.size) : ''})`;
                fullBtn.style.display = 'none';
                stEl.textContent = 'โหลดภาพชัดเต็มจาก R2 แล้ว';
              } catch (e) {
                fullBtn.disabled = false;
                fullBtn.innerHTML = '<i class="bi bi-zoom-in me-1"></i>ลองโหลดใหม่';
                stEl.textContent = 'โหลดไม่สำเร็จ: ' + (e.message || e);
              }
            };
          } else {
            badgeEl.className = 'badge bg-success';
            badgeEl.textContent = meta.hasR2
              ? `✓ ภาพชัดเต็ม (R2${meta.size ? ' · ' + _fmtBytes(meta.size) : ''})`
              : '✓ ภาพเต็ม';
            stEl.textContent = '';
          }
        }).catch(() => { stEl.textContent = 'ไม่พบรูปภาพ'; });
      } else {
        imgEl.src = src;
        badgeEl.className = 'badge bg-success';
        badgeEl.textContent = '✓ ภาพเต็ม';
      }
    },

    // ── Recovery: push a local-only image up under its EXISTING id (v1.0.257) ──
    async pushLocalToServer(ref) {
      if (!this.isRef(ref)) return { status: 'not-a-ref' };
      const id = ref.slice(PREFIX.length);
      const col = _orgCol();
      if (!col) return { status: 'no-conn' };

      let local = null;
      try { if (typeof IDB !== 'undefined' && IDB.images) local = await IDB.images.get(id); }
      catch (e) { return { status: 'failed', error: 'IDB: ' + (e.message || e) }; }
      if (!local) return { status: 'no-local' };

      try {
        const doc = await col.doc(id).get();
        if (doc.exists && doc.data() && (doc.data().data || doc.data().thumb)) return { status: 'already' };
      } catch (e) { return { status: 'failed', error: 'read: ' + (e.message || e) }; }

      try {
        if ((window.Sync && Sync.countWrite)) Sync.countWrite('images:recover', 1);
        await col.doc(id).set({
          data: local, _ts: Date.now(),
          _by: (window.Sync && Sync._deviceId) || '',
          _recovered: true,
        });
        return { status: 'uploaded', bytes: local.length };
      } catch (e) { return { status: 'failed', error: 'write: ' + (e.message || e) }; }
    },

    async hasLocal(ref) {
      if (!this.isRef(ref)) return false;
      try {
        if (typeof IDB === 'undefined' || !IDB.images) return false;
        return !!(await IDB.images.get(ref.slice(PREFIX.length)));
      } catch (e) { return false; }
    },

    // Remove an image (local IDB + Firestore + Cloudflare R2).
    async del(value) {
      if (!this.isRef(value)) return;
      const id = value.slice(PREFIX.length);
      _thumbMem.delete(id);
      _fullMem.delete(id);
      _metaMem.delete(id);
      try {
        if (typeof IDB !== 'undefined' && IDB.images) {
          await IDB.images.delete(id);
          await IDB.images.delete(THUMB_PREFIX + id);
        }
      } catch (e) {}
      try {
        const col = _orgCol();
        if (col) {
          await col.doc(id).delete();
          if ((window.Sync && Sync.countWrite)) Sync.countWrite('images:delete', 1);
        }
      } catch (e) {}
      try { await R2.del(id); } catch (e) {}
    },

    _fmtBytes,
  };

  window.R2 = R2;
  window.Images = Images;
})();
