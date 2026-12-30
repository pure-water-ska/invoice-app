// test-r2-nonblocking-upload.js — run:  node test-r2-nonblocking-upload.js
//
// Verifies:
//   1. Images.store() never hangs when Firestore .set() stalls (quota backoff) once R2 succeeds,
//      and satisfies requireRemote:true when R2 accepted the file.
//   2. Device B resolveThumb() & resolveFull() fall back to R2 when Firestore images/{id} is
//      missing (uploaded during quota outage), and cache locally in IDB.
//   3. Normal flow: resolveThumb() makes 0 R2 calls when Firestore already has the thumbnail.
//   4. Both R2 + Firestore failing with requireRemote:true still throws cleanly.
//   5. settings.js scanR2Migration() + runR2MigrationBatch() migrate leftover inline base64
//      images inside wt_invoices (signedImage) and wt_payments (transferImage/chequeImage/imageHistory).
//   6. payments.html passes invoiceNumber as the 3rd argument to _drvUpload().

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = __dirname;
let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};
const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');

const FULL_IMG  = 'data:image/jpeg;base64,' + Buffer.from('FAKE_FULL_SIGNED_INVOICE_BYTES_123456').toString('base64');
const THUMB_IMG = 'data:image/jpeg;base64,' + Buffer.from('FAKE_THUMB').toString('base64');

function makeImageStoreEnv({ serverFs, serverR2, hangFsSet = false, r2Fail = false, thumbOverride = null } = {}) {
  const idbStore = {};
  const fetchCalls = [];
  let idSeq = 0;

  const sandbox = {
    window: {},
    console: { log() {}, warn() {}, error() {} },
    FIREBASE_CONFIG: { orgId: 'main' },
    Utils: { uuid: () => 'id' + (++idSeq) },
    IDB: {
      images: {
        get: async k => (Object.prototype.hasOwnProperty.call(idbStore, k) ? idbStore[k] : null),
        set: async (k, v) => { idbStore[k] = v; },
        delete: async k => { delete idbStore[k]; },
      },
    },
    Sync: {
      ready: true,
      _orgId: 'main',
      _deviceId: 'dev_u',
      countWrite() {},
      _orgRef: () => ({
        collection: col => ({
          doc: id => ({
            set: async data => {
              if (hangFsSet) return new Promise(() => {}); // simulates Firestore quota-backoff hang!
              if (!serverFs[col]) serverFs[col] = {};
              serverFs[col][id] = data;
            },
            get: async () => {
              const d = serverFs[col] && serverFs[col][id];
              return { exists: !!d, data: () => d };
            },
          }),
        }),
      }),
    },
    firebase: {
      auth: () => ({ currentUser: { getIdToken: async () => 'tok_123' } }),
    },
    fetch: async (url, init = {}) => {
      fetchCalls.push({ url, method: init.method || 'GET', headers: init.headers || {} });
      if (r2Fail) throw new Error('R2 offline');
      const m = /\/orgs\/([^/]+)\/files\/([^/?]+)/.exec(url);
      if (!m) return new Response(JSON.stringify({ error: 'bad url' }), { status: 404 });
      const id = decodeURIComponent(m[2]);
      if (init.method === 'PUT') {
        const bytes = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
        serverR2[id] = { bytes, mime: init.headers['Content-Type'] || 'image/jpeg' };
        return new Response(JSON.stringify({ ok: true, id, r2Key: `orgs/main/image/${id}.jpg`, size: bytes.length, mime: 'image/jpeg', sha256: 'abc' }), { status: 200 });
      }
      if (init.method === 'GET' || !init.method) {
        const rec = serverR2[id];
        if (!rec) return new Response('not found', { status: 404 });
        return new Response(rec.bytes, { status: 200, headers: { 'Content-Type': rec.mime, 'X-File-Size': String(rec.bytes.length) } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    Blob, Response, Uint8Array, Buffer, atob, btoa,
    setTimeout, clearTimeout, Date, Map, Set, Array, Object, JSON, Math, Number, String, Error, Promise,
    URLSearchParams, encodeURIComponent,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(read('image-store.js'), sandbox);
  if (thumbOverride) sandbox.Images.makeThumbnail = async () => thumbOverride;
  return { Images: sandbox.Images, R2: sandbox.R2, idbStore, fetchCalls };
}

(async () => {
  console.log('\n── 1. Non-blocking R2 upload when Firestore hangs (quota backoff) ──');
  const serverFs = { images: {} };
  const serverR2 = {};
  {
    const devA = makeImageStoreEnv({ serverFs, serverR2, hangFsSet: true, thumbOverride: THUMB_IMG });
    const t0 = Date.now();
    const ref = await devA.Images.store(FULL_IMG, {
      kind: 'image',
      invoiceNumber: '151269-004',
      filename: 'signed_151269-004.jpg',
      requireRemote: true,
      firestoreTimeoutMs: 60,
    });
    const elapsed = Date.now() - t0;
    t('Images.store returns img:id1 promptly without hanging when Firestore stalls',
      ref === 'img:id1' && elapsed < 1000, `ref=${ref}, ${elapsed}ms`);
    t('full-res file landed in R2 with X-Invoice-Number header',
      !!serverR2.id1 && devA.fetchCalls[0].headers['X-Invoice-Number'] === '151269-004');
    t('Firestore images/id1 was NOT written (simulated hang), yet requireRemote succeeded via R2',
      !serverFs.images.id1);
  }

  console.log('\n── 2. Device B R2 fallback when Firestore doc is missing ──');
  {
    const devB = makeImageStoreEnv({ serverFs, serverR2, thumbOverride: THUMB_IMG });
    const thumb = await devB.Images.resolveThumb('img:id1');
    t('Device B resolveThumb falls back to R2 and returns generated thumbnail',
      thumb === THUMB_IMG && devB.fetchCalls.length === 1, `fetches=${devB.fetchCalls.length}`);
    t('Device B cached thumbnail + full image in local IDB',
      devB.idbStore['thumb:id1'] === THUMB_IMG && devB.idbStore['id1'] === FULL_IMG);

    const thumb2 = await devB.Images.resolveThumb('img:id1');
    t('second resolveThumb hits cache with 0 additional R2 requests',
      thumb2 === THUMB_IMG && devB.fetchCalls.length === 1);

    // Fresh Device C calling resolveFull directly with missing Firestore doc
    const devC = makeImageStoreEnv({ serverFs, serverR2 });
    const full = await devC.Images.resolveFull('img:id1');
    t('Device C resolveFull downloads full-res directly from R2 when Firestore doc missing',
      full === FULL_IMG && devC.fetchCalls.length === 1);
  }

  console.log('\n── 3. Normal flow & double-failure safety ──');
  {
    const fsNormal = { images: { norm1: { thumb: THUMB_IMG, r2Key: 'orgs/main/image/norm1.jpg', size: 123 } } };
    const devN = makeImageStoreEnv({ serverFs: fsNormal, serverR2: {} });
    const thumb = await devN.Images.resolveThumb('img:norm1');
    t('normal flow: resolveThumb uses Firestore thumbnail with ZERO R2 fetches',
      thumb === THUMB_IMG && devN.fetchCalls.length === 0);

    const devFail = makeImageStoreEnv({ serverFs: {}, serverR2: {}, hangFsSet: true, r2Fail: true });
    let threw = false;
    try {
      await devFail.Images.store(FULL_IMG, { requireRemote: true, firestoreTimeoutMs: 50 });
    } catch { threw = true; }
    t('requireRemote:true still throws when BOTH R2 and Firestore fail', threw);
  }

  console.log('\n── 4. Expanded R2 Migration catches inline invoice & payment images ──');
  {
    const settingsSrc = read('settings.js');
    const startIdx = settingsSrc.indexOf('/* ─── Resumable Firebase → Cloudflare R2 Migration');
    const endIdx = settingsSrc.indexOf('/* ───', startIdx + 20);
    const migCode = settingsSrc.slice(startIdx, endIdx > 0 ? endIdx : undefined);

    const invoices = [
      { id: 'inv1', invoiceNumber: '151269-004', signedImage: FULL_IMG },
      { id: 'inv2', invoiceNumber: '151269-005', signedImage: 'img:already' },
    ];
    const payments = [
      {
        id: 'pay1',
        invoiceNumber: '151269-004',
        transferImage: FULL_IMG,
        chequeImage: '',
        signedImage: '',
        imageHistory: [{ id: 'h1', type: 'transfer', image: FULL_IMG }],
      },
    ];
    const storedCalls = [];
    const dom = {};
    const mkEl = () => ({ className: '', innerHTML: '', textContent: '', disabled: false, style: {}, classList: { toggle() {}, add() {}, remove() {} } });
    const ctx = {
      document: {
        getElementById: id => (dom[id] || (dom[id] = mkEl())),
        dispatchEvent() {},
      },
      Event: class Event { constructor(n) { this.type = n; } },
      refreshR2Stats() {},
      session: { userId: 'u1', username: 'admin' },
      window: {},
      Utils: { confirm: async () => true, showAlert() {} },
      R2: { uploadDataUrl: async () => ({ r2Key: 'k', size: 10, mime: 'image/jpeg', sha256: 'x' }) },
      Images: {
        isInline: v => typeof v === 'string' && v.startsWith('data:'),
        makeThumbnail: async () => THUMB_IMG,
        store: async (b64, opts) => {
          storedCalls.push(opts);
          return 'img:mig_' + storedCalls.length;
        },
      },
      Sync: {
        ready: true,
        _deviceId: 'd1',
        countWrite() {},
        _orgRef: () => ({
          collection: () => ({ get: async () => ({ forEach() {} }) }),
        }),
      },
      DB: {
        getInvoices: () => invoices,
        updateInvoice: (id, patch) => { const x = invoices.find(i => i.id === id); if (x) Object.assign(x, patch); },
        getPayments: () => payments,
        updatePayment: (id, patch) => { const x = payments.find(p => p.id === id); if (x) Object.assign(x, patch); },
        getVersions: () => [],
        getReturns: () => [],
        getCapReceipts: () => [],
        logActivity() {},
      },
      console, Date, Math, Number, String, Array, Object, Promise, Set,
    };
    ctx.window = ctx;
    vm.runInNewContext(migCode + '\nwindow.__getPlan = () => _r2MigPlan;', ctx);

    await ctx.scanR2Migration();
    const plan = ctx.__getPlan();
    t('scanR2Migration finds 3 inline items (1 invoice signedImage + 1 payment transferImage + 1 payment imageHistory)',
      plan.inlineItems.length === 3, `found ${plan.inlineItems.length}`);

    await ctx.runR2MigrationAll();
    t('runR2MigrationAll migrates all 3 inline items to R2 refs with invoiceNumber preserved',
      invoices[0].signedImage === 'img:mig_1' &&
      payments[0].transferImage === 'img:mig_2' &&
      payments[0].imageHistory[0].image === 'img:mig_3' &&
      storedCalls.every(c => c.invoiceNumber === '151269-004' && c.requireRemote === true) &&
      plan.inlineItems.length === 0,
      JSON.stringify({ inv: invoices[0].signedImage, pay: payments[0].transferImage, hist: payments[0].imageHistory[0].image }));
  }

  console.log('\n── 5. payments.html passes invoiceNumber to _drvUpload ──');
  {
    const payHtml = read('payments.html');
    t('_uploadPaymentImages passes inv to _drvUpload',
      payHtml.includes('`transfer_${inv}_${ts}.jpg`, inv)') &&
      payHtml.includes('`cheque_${inv}_${ts}.jpg`, inv)') &&
      payHtml.includes('`hist_${h.type}_${inv}_${ts}.jpg`, inv)'));
    t('uploadSignedInvoice and confirmImageUpdate pass invNum to _drvUpload',
      payHtml.includes('`signed_${invNum}_${Date.now()}.jpg`, invNum)') &&
      payHtml.includes('`img_${type}_${payId}_${Date.now()}.jpg`, invNum)'));
  }

  console.log(`\nResult: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
