// test-pc-mirror-migrate.js — Phase 4: PC Auto-Mirror + Resumable Firebase→R2 Migration
//
// Exercises the REAL pc-mirror.js, scripts/pc-mirror.js, and the migration functions
// sliced out of settings.js:
//   1. PcMirror.runSync() paginates D1 manifest, downloads full binaries into per-kind
//      subfolders, advances cursor incrementally, and writes daily backup JSON.
//   2. Re-running runSync() downloads 0 duplicate files; mid-sync failure preserves cursor.
//   3. PcMirror.maybeAutoSync() respects autoDaily toggle and once-per-day guard.
//   4. scripts/pc-mirror.js parses CLI args and sanitizes filenames cleanly.
//   5. Firebase → R2 migration uploads full-res to R2 BEFORE shrinking Firestore to
//      thumbnail, and stops immediately on first R2 error without touching the failed doc.
//   6. Packaging guards (sw.js Network-Only, bump-version.js, settings.html, dashboard.html).
//
// Run: node test-pc-mirror-migrate.js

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

(async () => {
  section('1. PcMirror incremental sync + daily JSON backup + crash-safe cursor');
  {
    const ls = new Map();
    const written = [];
    const manifestRows = [
      { id: 'f1', kind: 'image', invoice_number: '241269-001', filename: 'slip.jpg', r2_key: 'orgs/test/image/f1.jpg', updated_at: 1000, deleted_at: null },
      { id: 'f2', kind: 'pdf',   invoice_number: '241269-001', filename: 'inv.pdf',  r2_key: 'orgs/test/pdf/f2.pdf',   updated_at: 2000, deleted_at: null },
      { id: 'f3', kind: 'label', invoice_number: '',           filename: 'lbl.jpg',  r2_key: 'orgs/test/label/f3.jpg', updated_at: 3000, deleted_at: null },
    ];
    let failOnId = null;

    const sandbox = {
      window: {},
      localStorage: {
        getItem: k => ls.has(k) ? ls.get(k) : null,
        setItem: (k, v) => ls.set(k, String(v)),
        removeItem: k => ls.delete(k),
      },
      DB: { buildBackupPayload: () => ({ invoices: [{ id: 'i1' }], customers: [{ id: 'c1' }] }) },
      R2: {
        orgId: () => 'test',
        async manifest({ since = 0 }) {
          const rest = manifestRows.filter(r => r.updated_at > since);
          // Return at most 2 per page to exercise pagination
          const slice = rest.slice(0, 2);
          return { ok: true, orgId: 'test', count: slice.length, hasMore: rest.length > 2, files: slice };
        },
        async fetchBlob(id) {
          if (id === failOnId) throw new Error('simulated R2 error');
          return { blob: new Blob([new Uint8Array([1, 2, 3, id.charCodeAt(1)])]) };
        },
      },
      Uint8Array, Blob, Date, Math, console: { log() {}, warn() {}, error() {} },
    };
    sandbox.window.R2 = sandbox.R2;
    vm.runInNewContext(read('pc-mirror.js'), sandbox);
    const PcMirror = sandbox.window.PcMirror;

    const writer = {
      async writeBinary(sub, fn, bytes) { written.push({ type: 'bin', sub, fn, len: bytes.byteLength }); },
      async writeText(sub, fn, text)    { written.push({ type: 'txt', sub, fn, len: text.length }); },
    };

    // Mid-sync failure on f2 → f1 saved & cursor=1000 persisted, f2/f3 not lost
    failOnId = 'f2';
    let caught = null;
    try { await PcMirror.runSync({ writer }); } catch (e) { caught = e; }
    t('mid-sync R2 error aborts cleanly', !!caught && /simulated R2 error/.test(caught.message));
    t('f1 was written and cursor persisted at 1000 before failure',
      written.length === 1 && written[0].sub === 'image' && PcMirror.getConfig().lastManifestTs === 1000,
      { written, cursor: PcMirror.getConfig().lastManifestTs });

    // Resume after error → downloads only f2 & f3 + daily JSON backup
    failOnId = null;
    const res = await PcMirror.runSync({ writer });
    t('resume downloaded remaining 2 files (f2, f3) + backup JSON',
      res.downloaded === 2 && res.mirroredCount === 3 && /^backup_\d{4}-\d{2}-\d{2}\.json$/.test(res.backupFile),
      res);
    t('files landed in per-kind subfolders (image/, pdf/, label/, data/)',
      written.map(w => w.sub).join(',') === 'image,pdf,label,data', written.map(w => w.sub));

    // Re-run with no new files → 0 downloads
    const res2 = await PcMirror.runSync({ writer });
    t('re-run downloads 0 duplicate files (cursor = 3000)', res2.downloaded === 0 && PcMirror.getConfig().lastManifestTs === 3000);

    // maybeAutoSync guards
    t('maybeAutoSync skips when autoDaily is false', (await PcMirror.maybeAutoSync()) === null);
    PcMirror.setAutoDaily(true);
    t('maybeAutoSync skips when already backed up today', (await PcMirror.maybeAutoSync()) === null);
  }

  section('2. Standalone CLI scripts/pc-mirror.js helpers');
  {
    const cli = require('./scripts/pc-mirror.js');
    const a = cli.parseArgs(['node', 'pc-mirror.js', '--dir', 'D:\\InvoiceArchive', '--org', 'test', '--reset']);
    t('parseArgs parses --dir, --org, --reset', a.dir === 'D:\\InvoiceArchive' && a.org === 'test' && a.reset === true, a);
    const fn = cli.safeFileName({ id: 'abc', invoice_number: '241269-001', filename: 'slip.jpg', r2_key: 'orgs/main/image/abc.jpg' });
    t('safeFileName prefixes invoice number and preserves extension', fn === '241269-001_abc.jpg', fn);
  }

  section('3. Resumable Firebase → R2 migration (R2-first, stop-on-error)');
  {
    const settingsJs = read('settings.js');
    const start = settingsJs.indexOf('let _r2MigPlan = null;');
    const end   = settingsJs.indexOf('/* ─── Archive Old Invoices', start);
    const slice = settingsJs.slice(start, end);

    const FULL1 = 'data:image/jpeg;base64,FULLIMAGE1';
    const FULL2 = 'data:image/jpeg;base64,FULLIMAGE2';
    const THUMB = 'data:image/jpeg;base64,TINYTHUMB';

    const fsImages = {
      img1: { data: FULL1, kind: 'image' },
      img2: { data: FULL2, kind: 'image' },
      imgAlready: { thumb: THUMB, r2Key: 'orgs/test/image/imgAlready.jpg' },
    };
    const fsPdfPages = {
      '241269-001': { image: FULL1 },
      '241269-002': { image: THUMB, r2PageId: 'pdfpage_241269-002' },
    };
    const versions = [{ id: 'v1', image: FULL1 }];
    const r2Uploaded = [];
    const events = [];
    let failOnR2Id = 'img2';

    const el = () => ({ className: '', innerHTML: '', textContent: '', disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } });
    const sandbox = {
      window: {},
      document: { getElementById: () => el() },
      session: { userId: 'u1', username: 'admin' },
      esc: s => String(s || ''),
      refreshR2Stats() {},
      Utils: { showAlert() {}, confirm: async () => true },
      DB: {
        getVersions: () => versions,
        updateVersion: (id, patch) => { const v = versions.find(x => x.id === id); if (v) Object.assign(v, patch); },
        getReturns: () => [],
        getCapReceipts: () => [],
        logActivity() {},
      },
      Images: {
        isInline: v => typeof v === 'string' && v.startsWith('data:'),
        makeThumbnail: async () => THUMB,
        async store(b64, opts) {
          events.push('store:' + opts.kind);
          return 'img:inline1';
        },
      },
      R2: {
        async uploadDataUrl(id, dataUrl, opts) {
          events.push('r2:' + id);
          if (id === failOnR2Id) throw new Error('R2 quota/network fail');
          r2Uploaded.push(id);
          return { ok: true, r2Key: `orgs/test/${opts.kind}/${id}.jpg`, size: 999, sha256: 'hh', mime: 'image/jpeg' };
        },
      },
      Sync: {
        ready: true,
        _deviceId: 'dev1',
        countWrite() {},
        _orgRef() {
          return {
            collection(name) {
              const store = name === 'images' ? fsImages : fsPdfPages;
              return {
                async get() {
                  return {
                    forEach(cb) {
                      Object.entries(store).forEach(([id, d]) => cb({ id, data: () => d }));
                    },
                  };
                },
                doc(id) {
                  return {
                    async set(d, opt) {
                      events.push(`fs:${name}/${id}`);
                      store[id] = opt && opt.merge ? { ...store[id], ...d } : d;
                    },
                  };
                },
              };
            },
          };
        },
      },
      console, Date, Math, Promise, Array, Object, String, Number,
    };
    sandbox.window.Sync = sandbox.Sync;
    sandbox.window.R2 = sandbox.R2;
    sandbox.window.Images = sandbox.Images;

    vm.runInNewContext(slice + '\nwindow._getPlan = () => _r2MigPlan;', sandbox);

    await sandbox.scanR2Migration();
    const plan = sandbox.window._getPlan();
    t('scan found 2 legacy images, 1 legacy pdf_page, 1 inline label (skipped already-migrated)',
      plan.fsImages.length === 2 && plan.fsPdfPages.length === 1 && plan.inlineItems.length === 1,
      { imgs: plan.fsImages.length, pdfs: plan.fsPdfPages.length, inline: plan.inlineItems.length });

    // Run batch with R2 failing on img2 → img1 migrates (R2 before FS!), stops on img2 untouched!
    await sandbox.runR2MigrationBatch(20);
    t('img1 uploaded to R2 BEFORE Firestore shrunk to thumb + r2Key',
      events.indexOf('r2:img1') < events.indexOf('fs:images/img1') &&
      fsImages.img1.thumb === THUMB && !fsImages.img1.data && fsImages.img1.r2Key === 'orgs/test/image/img1.jpg');
    t('stopped on img2 error WITHOUT touching img2 full data in Firestore',
      fsImages.img2.data === FULL2 && !fsImages.img2.r2Key && plan.fsImages.length === 1);

    // Clear fault and resume via runR2MigrationAll() → finishes img2, pdf_page, and inline version label
    failOnR2Id = null;
    await sandbox.runR2MigrationAll();
    t('resume via Move All finished img2, pdf_pages/241269-001, and inline version label',
      fsImages.img2.r2Key === 'orgs/test/image/img2.jpg' &&
      fsPdfPages['241269-001'].r2PageId === 'pdfpage_241269-001' &&
      fsPdfPages['241269-001'].image === THUMB &&
      versions[0].image === 'img:inline1' &&
      plan.fsImages.length === 0 && plan.fsPdfPages.length === 0 && plan.inlineItems.length === 0);

    // Pause / Resume + 4x parallel test with 6 fresh images
    for (let i = 1; i <= 6; i++) fsImages['p' + i] = { data: FULL1, kind: 'image' };
    await sandbox.scanR2Migration();
    const pPlan = sandbox.window._getPlan();
    let inFlight = 0, maxInFlight = 0, uploadedCount = 0;
    sandbox.R2.uploadDataUrl = async (id, _d, opts) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise(r => setTimeout(r, 10));
      inFlight--;
      uploadedCount++;
      if (uploadedCount === 1) sandbox.pauseR2Migration();
      return { ok: true, r2Key: `orgs/test/${opts.kind}/${id}.jpg`, size: 999, sha256: 'hh', mime: 'image/jpeg' };
    };
    await sandbox.runR2MigrationAll();
    t('runs uploads in parallel (maxInFlight > 1)', maxInFlight > 1, { maxInFlight });
    t('pauseR2Migration stops cleanly with remaining items intact', pPlan.fsImages.length > 0 && pPlan.fsImages.length < 6, { remaining: pPlan.fsImages.length });
    sandbox.R2.uploadDataUrl = async (id, _d, opts) => ({ ok: true, r2Key: `orgs/test/${opts.kind}/${id}.jpg`, size: 999, sha256: 'hh', mime: 'image/jpeg' });
    await sandbox.runR2MigrationAll();
    t('Move All resumes after pause and finishes all remaining items', pPlan.fsImages.length === 0);
  }

  section('4. Packaging & wiring guards');
  {
    t('sw.js serves pc-mirror.js Network-Only', read('sw.js').includes("endsWith('/pc-mirror.js')"));
    t('bump-version.js includes pc-mirror.js in BUST_FILES', read('scripts/bump-version.js').includes("'pc-mirror.js'"));
    t('settings.html loads pc-mirror.js and has both Phase 4 cards',
      read('settings.html').includes('pc-mirror.js') &&
      read('settings.html').includes('id="pcMirrorCard"') &&
      read('settings.html').includes('id="r2MigrateCard"'));
    t('dashboard.html wires daily auto-mirror on sync:ready',
      read('dashboard.html').includes('pc-mirror.js') &&
      read('dashboard.html').includes('PcMirror.maybeAutoSync'));
    const tauriConf = JSON.parse(read('src-tauri/tauri.conf.json'));
    const fsCfg = tauriConf.tauri.allowlist.fs || {};
    t('Tauri fs.scope allows user-selected drives (e.g. E:\\) without enabling removeFile',
      Array.isArray(fsCfg.scope) && fsCfg.scope.includes('**') && !fsCfg.removeFile && fsCfg.all !== true);
    const dbSrc = read('db.js');
    const keepMatch = /const _keep = new Set\(\[([\s\S]*?)\]\);/.exec(dbSrc);
    const keepStr = keepMatch ? keepMatch[1] : '';
    t('db.js Tauri _keep preserves wt_pc_mirror_cfg, wt_sync_pending_deletes, and wt_toast_muted',
      keepStr.includes("'wt_pc_mirror_cfg'") &&
      keepStr.includes("'wt_sync_pending_deletes'") &&
      keepStr.includes("'wt_toast_muted'"));
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
