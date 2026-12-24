// test-remove-drive-r2-seam.js — Phase 1: Google Drive removal + R2-ready seam
//
// Verifies that:
//   1. All Google Drive wiring/SDK/UI/CI files and hooks are removed (zero active Drive API).
//   2. Legacy "drv|<fileId>|..." and inv.driveFileId records remain readable as plain
//      external links with zero OAuth/SDK dependency.
//   3. image-store.js exposes the R2-ready seam (resolveThumb, resolveFull, isLegacyDrive,
//      legacyDriveUrl) and reads Phase-3 { thumb } Firestore docs cleanly.
//   4. DB.archiveOldInvoices() downloads a local JSON archive BEFORE removing old paid
//      invoices, and logs with Auth.session() (not the broken Auth.getSession()).
//
// Run: node test-remove-drive-r2-seam.js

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

section('1. Obsolete Google Drive files are deleted & no active wiring remains');
{
  ['drive-store.js', 'drive-db-sync.js', 'drive-config.example.js'].forEach(f => {
    t(f + ' is deleted', !fs.existsSync(path.join(__dirname, f)));
  });

  const appFiles = [
    'db.js', 'nav.js', 'sw.js', 'payments.html', 'pdf-import.html',
    'settings.html', 'settings.js', '.github/workflows/pages.yml',
    'scripts/tauri-copy-dist.js',
  ];
  for (const f of appFiles) {
    const src = read(f);
    t(f + ' has no DriveStore / DriveDbSync reference',
      !/\b(DriveStore|DriveDbSync)\b/.test(src));
    t(f + ' has no drive-store.js / drive-db-sync.js loader',
      !/drive-store\.js|drive-db-sync\.js/.test(src));
  }
  t('settings.html has no driveCard or migratePaymentImages button',
    !/id="driveCard"|migratePaymentImages|btnMigrateImgs/.test(read('settings.html')));
  t('settings.js has no Drive UI or migratePaymentImages functions',
    !/function\s+(initDriveCard|driveSignIn|drivePushAll|drivePullAll|migratePaymentImages)\b/.test(read('settings.js')));
  t('nav.js has no driveBadgeItem or loadDriveStoreGlobal',
    !/driveBadgeItem|loadDriveStoreGlobal/.test(read('nav.js')));
  t('pages.yml does not inject GOOGLE_CLIENT_ID',
    !/GOOGLE_CLIENT_ID/.test(read('.github/workflows/pages.yml')));
  t('tauri-copy-dist.js does not write a drive-config.js stub',
    !/writeFileSync\([\s\S]*?drive-config\.js/.test(read('scripts/tauri-copy-dist.js')));
}

section('2. image-store.js exposes R2-ready seam & legacy Drive URL helper');
async function testImageStore() {
  const idbMem = new Map();
  const fsDocs = new Map();
  fsDocs.set('r2thumb1', { thumb: 'data:image/jpeg;base64,TINYTHUMB', r2Key: 'orgs/main/images/r2thumb1.jpg' });

  const sandbox = {
    window: {},
    console,
    Date,
    Math,
    Map,
    Utils: { uuid: () => 'u12345' },
    IDB: {
      images: {
        async set(id, val) { idbMem.set(id, val); },
        async get(id) { return idbMem.get(id) || null; },
        async delete(id) { idbMem.delete(id); },
      }
    },
    Sync: {
      ready: true,
      _deviceId: 'dev1',
      countWrite() {},
      _orgRef() {
        return {
          collection() {
            return {
              doc(id) {
                return {
                  async set(d) { fsDocs.set(id, d); },
                  async get() { return { exists: fsDocs.has(id), data: () => fsDocs.get(id) }; },
                  async delete() { fsDocs.delete(id); },
                };
              }
            };
          }
        };
      }
    }
  };
  sandbox.window.Sync = sandbox.Sync;
  vm.runInNewContext(read('image-store.js'), sandbox);
  const Images = sandbox.window.Images;

  t('isLegacyDrive detects drv| refs', Images.isLegacyDrive('drv|abc123|2025-11-01') === true);
  t('isLegacyDrive rejects img: refs', Images.isLegacyDrive('img:u12345') === false);
  t('legacyDriveUrl builds plain Drive view URL',
    Images.legacyDriveUrl('drv|abc123|2025-11-01') === 'https://drive.google.com/file/d/abc123/view',
    Images.legacyDriveUrl('drv|abc123|2025-11-01'));
  t('legacyDriveUrl returns null on malformed ref',
    Images.legacyDriveUrl('drv||2025') === null && Images.legacyDriveUrl('img:x') === null);

  const ref = await Images.store('data:image/jpeg;base64,FULLIMG', { filename: 'slip.jpg' });
  t('store returns img:<id> ref', ref === 'img:u12345', ref);
  t('resolveThumb returns stored image', (await Images.resolveThumb(ref)) === 'data:image/jpeg;base64,FULLIMG');
  t('resolveFull returns stored image', (await Images.resolveFull(ref)) === 'data:image/jpeg;base64,FULLIMG');
  t('resolveThumb reads Phase-3 { thumb } doc from Firestore',
    (await Images.resolveThumb('img:r2thumb1')) === 'data:image/jpeg;base64,TINYTHUMB');
}

section('3. payments.html renders legacy drv| as external link & uses resolveFull/resolveThumb');
function testPaymentsHelpers() {
  const html = read('payments.html');
  const start = html.indexOf('function _isDrv(');
  const end = html.indexOf('async function _uploadPaymentImages(');
  const slice1 = html.slice(start, end);

  const lbStart = html.indexOf('let _lbCurrentSrc =');
  const lbEnd = html.indexOf('function _lbToast(');
  const slice2 = html.slice(lbStart, lbEnd);

  const urlStart = html.indexOf('function _drvViewUrl(');
  const urlEnd = html.indexOf('function _qrPlaceholder(');
  const slice3 = html.slice(urlStart, urlEnd);

  const opened = [];
  const resolvedThumb = [];
  const resolvedFull = [];
  const lbImg = { src: '' };
  const lb = { style: { display: 'none' } };
  const dummyBtn = { style: {}, disabled: false, innerHTML: '' };
  const dummyBadge = { className: '', textContent: '' };

  const sandbox = {
    window: {
      Images: {
        isLegacyDrive: v => typeof v === 'string' && v.startsWith('drv|'),
        legacyDriveUrl: v => {
          const id = v.split('|')[1];
          return id ? `https://drive.google.com/file/d/${encodeURIComponent(id)}/view` : null;
        },
        isRef: v => typeof v === 'string' && v.startsWith('img:'),
        isInline: v => typeof v === 'string' && v.startsWith('data:'),
        async store(b64) { return 'img:stored1'; },
        async resolveThumb(r) { resolvedThumb.push(r); return 'data:image/jpeg;base64,TH'; },
        async resolveFull(r) { resolvedFull.push(r); return 'data:image/jpeg;base64,FL'; },
        async getMeta() { return { hasR2: true, size: 409600 }; },
        _fmtBytes: n => Math.round(n / 1024) + ' KB',
      },
      open(url, target, feat) { opened.push({ url, target, feat }); },
    },
    document: {
      getElementById(id) {
        if (id === 'lightboxImg') return lbImg;
        if (id === 'lightbox') return lb;
        if (id === 'lightboxBadge') return dummyBadge;
        if (id === 'lightboxFullBtn' || id === 'lightboxDlBtn') return dummyBtn;
        return null;
      },
      querySelectorAll() { return []; },
    },
    _lbToast() {},
    console,
  };
  sandbox.Images = sandbox.window.Images;

  vm.runInNewContext(slice1 + '\n' + slice2 + '\n' + slice3, sandbox);

  const drvHtml = sandbox._imgTagHtml('drv|FILE99|2025-01-01', 'img-thumb', 'สลิป');
  t('legacy drv| renders as plain external <a> link (no broken <img data-drv>)',
    drvHtml.includes('https://drive.google.com/file/d/FILE99/view') && !drvHtml.includes('data-drv'),
    drvHtml.slice(0, 100));

  const imgHtml = sandbox._imgTagHtml('img:abc', 'img-thumb', 'สลิป');
  t('img:<id> renders lazy data-imgref thumbnail', imgHtml.includes('data-imgref="img:abc"'));

  sandbox.openLightboxSrc('drv|FILE99|2025-01-01');
  t('openLightboxSrc on legacy drv| opens external Drive tab directly',
    opened.length === 1 && opened[0].url === 'https://drive.google.com/file/d/FILE99/view' && lb.style.display === 'none',
    opened[0]);

  sandbox.openLightboxSrc('img:abc');
  t('openLightboxSrc on img:<id> opens thumbnail-first via Images.resolveThumb()',
    resolvedThumb.length === 1 && resolvedThumb[0] === 'img:abc', resolvedThumb);

  sandbox.loadLightboxFull();
  t('loadLightboxFull() fetches full-res on demand via Images.resolveFull()',
    resolvedFull.length === 1 && resolvedFull[0] === 'img:abc', resolvedFull);

  t('inv.driveFileId plain external link is still preserved in payments.html',
    /if \(inv\.driveFileId\)\s*\{\s*window\.open\('https:\/\/drive\.google\.com\/file\/d\/'/.test(html));
}

section('4. DB.archiveOldInvoices() downloads local JSON BEFORE deleting & uses Auth.session()');
async function testArchive() {
  const ls = new Map();
  const events = [];
  let downloaded = null;

  const sandbox = {
    window: {},
    localStorage: {
      getItem: k => ls.has(k) ? ls.get(k) : null,
      setItem: (k, v) => ls.set(k, String(v)),
      removeItem: k => ls.delete(k),
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Utils: { uuid: () => 'act1' },
    Auth: { session: () => ({ userId: 'u1', username: 'admin' }) },
    console,
    Date,
    Math,
    Set,
    Map,
    Promise,
  };
  vm.runInNewContext(read('db.js') + '\nwindow.DB = DB;', sandbox);
  const DB = sandbox.window.DB;

  const oldDate = new Date(Date.now() - 150 * 86400000).toISOString();
  const newDate = new Date(Date.now() - 10 * 86400000).toISOString();
  DB.saveInvoices([
    { id: 'i1', invoiceNumber: 'OLD-PAID',   customerId: 'c1', totalAmount: 100, createdAt: oldDate },
    { id: 'i2', invoiceNumber: 'OLD-UNPAID', customerId: 'c1', totalAmount: 200, createdAt: oldDate },
    { id: 'i3', invoiceNumber: 'NEW-PAID',   customerId: 'c1', totalAmount: 300, createdAt: newDate },
  ]);
  DB.savePayments([
    { id: 'p1', invoiceNumber: 'OLD-PAID', customerId: 'c1', amount: 100, method: 'เงินสด' },
    { id: 'p2', invoiceNumber: 'NEW-PAID', customerId: 'c1', amount: 300, method: 'เงินสด' },
  ]);

  const origSave = DB.saveInvoices.bind(DB);
  DB.saveInvoices = (arr) => { events.push('save:' + arr.length); return origSave(arr); };

  const res = await DB.archiveOldInvoices(3, {
    async downloadFn(filename, payload) {
      events.push('download:' + filename);
      downloaded = { filename, data: JSON.parse(payload) };
    }
  });

  t('archived exactly 1 old paid invoice, kept 2',
    res.archived === 1 && res.remaining === 2, res);
  t('filename uses archive_invoices_<BE_YYYYMMDD>.json format',
    /^archive_invoices_\d{8}\.json$/.test(res.filename), res.filename);
  t('JSON download ran BEFORE saveInvoices removed records',
    events[0] && events[0].startsWith('download:') && events[1] === 'save:2', events);
  t('downloaded JSON contains type wt_invoice_archive and the archived invoice',
    downloaded && downloaded.data.type === 'wt_invoice_archive' &&
    downloaded.data.count === 1 && downloaded.data.invoices[0].invoiceNumber === 'OLD-PAID');
  t('remaining invoices keep OLD-UNPAID and NEW-PAID',
    DB.getInvoices().map(i => i.invoiceNumber).join(',') === 'OLD-UNPAID,NEW-PAID');
  t('activity log recorded archive_invoices via Auth.session()',
    DB.getActivity().some(a => a.action === 'archive_invoices' && a.username === 'admin'));
}

(async () => {
  await testImageStore();
  testPaymentsHelpers();
  await testArchive();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
