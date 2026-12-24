// test-r2-client-ui.js — Phase 3: Thumbnail-first R2 media store & page wiring
//
// Exercises the REAL image-store.js (window.R2 + window.Images) across two simulated
// devices (uploading device A → viewing device B) with mocked Cloudflare Worker fetch
// and Firestore:
//   1. Uploading stores full-res in R2 and ONLY the thumbnail + r2Key in Firestore.
//   2. Device B calling resolveThumb() reads Firestore thumbnail with ZERO R2 fetches.
//   3. Device B calling resolveFull() fetches full-res from R2 on demand.
//   4. Offline/failed R2 falls back safely to Firestore { data } without data loss.
//   5. storePdf() uploads both full-res page JPEG + raw PDF binary to R2 and stores
//      only the thumbnail + r2PageId + r2PdfId in Firestore pdf_pages.
//   6. del() cleans IDB, Firestore, and Cloudflare R2.
//   7. All 6 media pages + Settings R2 card + bump-version.js are properly wired.
//
// Run: node test-r2-client-ui.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
const t = (name, cond, shown) => {
  if (cond) { pass++; console.log('  PASS  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
  else { fail++; console.log('  FAIL  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
};
const section = s => console.log('\n' + s);
const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');

function makeDevice({ orgId = 'test', serverFs = {}, serverR2 = {}, r2Fail = false, thumbOverride = null } = {}) {
  const idbMem = new Map();
  const fetchCalls = [];
  let seq = 0;

  const sandbox = {
    window: {},
    console: { log() {}, warn() {}, error() {} },
    Date, Math, Map, Set, Uint8Array, ArrayBuffer, Blob, URLSearchParams,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    FIREBASE_CONFIG: { orgId },
    Utils: { uuid: () => 'id' + (++seq) },
    IDB: {
      images: {
        async set(k, v) { idbMem.set(k, v); },
        async get(k) { return idbMem.has(k) ? idbMem.get(k) : null; },
        async delete(k) { idbMem.delete(k); },
      }
    },
    firebase: {
      auth: () => ({ currentUser: { getIdToken: async () => 'fake-fb-jwt-token' } }),
    },
    Sync: {
      ready: true,
      _orgId: orgId,
      _deviceId: 'dev-' + orgId,
      countWrite() {},
      _orgRef() {
        return {
          collection(colName) {
            if (!serverFs[colName]) serverFs[colName] = {};
            return {
              doc(id) {
                return {
                  async set(d) { serverFs[colName][id] = d; },
                  async get() { return { exists: id in serverFs[colName], data: () => serverFs[colName][id] }; },
                  async delete() { delete serverFs[colName][id]; },
                };
              }
            };
          }
        };
      }
    },
    async fetch(url, opts = {}) {
      fetchCalls.push({ url, method: opts.method || 'GET', headers: opts.headers || {} });
      if (r2Fail) throw new Error('network offline');
      const u = new URL(url);
      if (u.pathname === '/health') {
        return { ok: true, status: 200, json: async () => ({ ok: true, service: 'wt-invoice-files' }) };
      }
      const m = /^\/orgs\/([^/]+)\/files\/([^/]+)$/.exec(u.pathname);
      if (m) {
        const key = `${m[1]}|${m[2]}`;
        if (opts.method === 'PUT') {
          const bytes = opts.body instanceof Uint8Array
            ? opts.body
            : new Uint8Array(await opts.body.arrayBuffer());
          const mime = (opts.headers && opts.headers['Content-Type']) || 'application/octet-stream';
          const kind = (opts.headers && opts.headers['X-File-Kind']) || 'image';
          serverR2[key] = { bytes, mime, kind };
          return {
            ok: true, status: 200,
            json: async () => ({
              ok: true, id: m[2], orgId: m[1],
              r2Key: `orgs/${m[1]}/${kind}/${m[2]}.jpg`,
              mime, size: bytes.byteLength, sha256: 'abc123',
            }),
          };
        }
        if (opts.method === 'GET' || !opts.method) {
          const obj = serverR2[key];
          if (!obj) return { ok: false, status: 404 };
          return {
            ok: true, status: 200,
            headers: { get: k => ({ 'Content-Type': obj.mime, 'X-File-Size': String(obj.bytes.byteLength), 'X-File-Sha256': 'abc123' }[k] || null) },
            blob: async () => new Blob([obj.bytes], { type: obj.mime }),
          };
        }
        if (opts.method === 'DELETE') {
          delete serverR2[key];
          return { ok: true, status: 200, json: async () => ({ ok: true, deleted: true }) };
        }
      }
      if (/^\/orgs\/[^/]+\/stats$/.test(u.pathname)) {
        return { ok: true, status: 200, json: async () => ({ ok: true, orgId, totalCount: Object.keys(serverR2).length, totalBytes: 1234, byKind: { image: { count: 1, bytes: 1234 } } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    },
  };
  sandbox.window.Sync = sandbox.Sync;
  sandbox.window.firebase = sandbox.firebase;

  vm.runInNewContext(read('image-store.js'), sandbox);
  if (thumbOverride) sandbox.window.Images.makeThumbnail = async () => thumbOverride;
  return {
    Images: sandbox.window.Images,
    R2: sandbox.window.R2,
    idbMem,
    fetchCalls,
  };
}

(async () => {
  const FULL_IMG  = 'data:image/jpeg;base64,' + Buffer.from('FULL-RESOLUTION-SLIP-BYTES-1234567890').toString('base64');
  const THUMB_IMG = 'data:image/jpeg;base64,' + Buffer.from('TINY-THUMB').toString('base64');

  section('1. Upload on Device A → thumbnail in Firestore, full-res in R2');
  const serverFs = {};
  const serverR2 = {};
  {
    const devA = makeDevice({ orgId: 'test', serverFs, serverR2, thumbOverride: THUMB_IMG });
    const ref = await devA.Images.store(FULL_IMG, { kind: 'image', invoiceNumber: '241269-001', filename: 'slip.jpg' });
    t('returns img:<id> ref', ref === 'img:id1', ref);
    t('sent PUT to /orgs/test/files/id1 with Bearer token and X-File-Kind',
      devA.fetchCalls.length === 1 &&
      devA.fetchCalls[0].method === 'PUT' &&
      devA.fetchCalls[0].url.endsWith('/orgs/test/files/id1') &&
      devA.fetchCalls[0].headers.Authorization === 'Bearer fake-fb-jwt-token' &&
      devA.fetchCalls[0].headers['X-File-Kind'] === 'image');
    const fsDoc = serverFs.images.id1;
    t('Firestore images/{id} holds ONLY tiny thumb + r2Key (NOT full data)',
      fsDoc && fsDoc.thumb === THUMB_IMG && !fsDoc.data && fsDoc.r2Key === 'orgs/test/image/id1.jpg',
      { hasThumb: !!fsDoc?.thumb, hasData: !!fsDoc?.data, r2Key: fsDoc?.r2Key });
  }

  section('2. Viewing on Device B → resolveThumb skips R2, resolveFull fetches R2 on demand');
  {
    const devB = makeDevice({ orgId: 'test', serverFs, serverR2 });
    const thumb = await devB.Images.resolveThumb('img:id1');
    t('resolveThumb returns Firestore thumbnail', thumb === THUMB_IMG);
    t('resolveThumb made ZERO requests to R2', devB.fetchCalls.length === 0, devB.fetchCalls.length);

    const meta = await devB.Images.getMeta('img:id1');
    t('getMeta reports hasR2 = true and file size', meta.hasR2 === true && meta.size > 0, meta);

    const full = await devB.Images.resolveFull('img:id1');
    t('resolveFull fetches full-res bytes from R2 on demand', full === FULL_IMG);
    t('resolveFull called GET /orgs/test/files/id1 exactly once',
      devB.fetchCalls.length === 1 && devB.fetchCalls[0].method === 'GET' && devB.fetchCalls[0].url.endsWith('/orgs/test/files/id1'));

    // Second resolveFull hits session memory cache (no second R2 fetch)
    const full2 = await devB.Images.resolveFull('img:id1');
    t('second resolveFull uses in-memory cache (still 1 R2 fetch total)',
      full2 === FULL_IMG && devB.fetchCalls.length === 1);
  }

  section('3. Offline R2 fallback keeps data safe in Firestore');
  {
    const devOff = makeDevice({ orgId: 'test', serverFs: {}, serverR2: {}, r2Fail: true, thumbOverride: THUMB_IMG });
    const fsOffline = {};
    const devOff2 = makeDevice({ orgId: 'test', serverFs: fsOffline, serverR2: {}, r2Fail: true, thumbOverride: THUMB_IMG });
    const ref = await devOff2.Images.store(FULL_IMG, { kind: 'label' });
    t('when R2 fails, falls back to storing full data in Firestore',
      ref === 'img:id1' && fsOffline.images.id1.data === FULL_IMG && !fsOffline.images.id1.r2Key);
  }

  section('4. storePdf() uploads full page + raw PDF binary to R2, thumbnail to Firestore');
  {
    const pdfFs = {};
    const pdfR2 = {};
    const devPdf = makeDevice({ orgId: 'test', serverFs: pdfFs, serverR2: pdfR2, thumbOverride: THUMB_IMG });
    const pdfBlob = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' });
    const res = await devPdf.Images.storePdf('241269-001', FULL_IMG, pdfBlob, '241269-001.pdf');
    t('uploaded both pdf_page and raw pdf to R2', !!res.pageR2 && !!res.pdfR2 && 'test|pdfpage_241269-001' in pdfR2 && 'test|pdf_241269-001' in pdfR2);
    const doc = pdfFs.pdf_pages['241269-001'];
    t('Firestore pdf_pages doc holds thumbnail + r2PageId + r2PdfId',
      doc && doc.image === THUMB_IMG && doc.r2PageId === 'pdfpage_241269-001' && doc.r2PdfId === 'pdf_241269-001',
      { r2PageId: doc?.r2PageId, r2PdfId: doc?.r2PdfId });
  }

  section('5. del() cleans IDB, Firestore, and Cloudflare R2');
  {
    const devDel = makeDevice({ orgId: 'test', serverFs, serverR2 });
    await devDel.Images.del('img:id1');
    t('deleted from Firestore and R2', !('id1' in serverFs.images) && !('test|id1' in serverR2));
  }

  section('6. All 6 media pages, Settings R2 card, and bump-version.js are wired');
  {
    const pay = read('payments.html');
    t('payments.html has thumbnail-first lightbox controls & copy auto-upgrade',
      pay.includes('id="lightboxFullBtn"') && pay.includes('id="lightboxDlBtn"') &&
      pay.includes('loadLightboxFull') && pay.includes('downloadLightboxImage') &&
      pay.includes('Images.resolveFull(_lbCurrentSrc)'));
    t('payments.html PDF viewer supports R2 full page & raw PDF download',
      pay.includes('btnPdfLoadFull') && pay.includes('btnPdfDownloadRaw'));

    const invs = read('invoices.html');
    t('invoices.html PDF viewer supports R2 full page & raw PDF download',
      invs.includes('btnPdfLoadFull') && invs.includes('btnPdfDownloadRaw'));

    const ic = read('invoice-create.html');
    t('invoice-create.html loads image-store.js and uses Images.storePdf',
      ic.includes('image-store.js') && ic.includes('Images.storePdf'));

    const pi = read('pdf-import.html');
    t('pdf-import.html loads image-store.js and uses Images.storePdf',
      pi.includes('image-store.js') && pi.includes('Images.storePdf'));

    const ver = read('versions.html');
    t('versions.html offloads labels to R2 (kind: label) with lazy thumbs & openViewer',
      ver.includes('image-store.js') && ver.includes("kind: 'label'") && ver.includes('Images.loadThumbs') && ver.includes('Images.openViewer'));

    const ret = read('returns.html');
    t('returns.html offloads return photos (kind: return) with lazy thumbs & openViewer',
      ret.includes('image-store.js') && ret.includes("kind: 'return'") && ret.includes('Images.loadThumbs') && ret.includes('Images.openViewer'));

    const cap = read('cap-stock.html');
    t('cap-stock.html offloads cap receipts (kind: cap_receipt) with lazy thumbs & openViewer',
      cap.includes('image-store.js') && cap.includes("kind: 'cap_receipt'") && cap.includes('Images.loadThumbs') && cap.includes('Images.openViewer'));

    const sh = read('settings.html');
    const sj = read('settings.js');
    t('settings.html + settings.js include admin-only Cloudflare R2 card',
      sh.includes('id="r2Card"') && sj.includes('function refreshR2Stats') && sj.includes('function testR2Connection'));

    const bump = read('scripts/bump-version.js');
    t('bump-version.js versions image-store.js across all HTML pages',
      bump.includes("'image-store.js'"));
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
