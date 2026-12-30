// test-write-amplification-fix.js — run:  node test-write-amplification-fix.js
//
// Regression test for the ~2,000x Firestore write-amplification bug discovered via
// UX3402Z's ตรวจการเขียน report (11,058 payments + 3,958 invoices in 7 saves):
//   1. Session Guard (_seedStateFromLocalStorage) seeds _lastSyncedRecs → 1 save = 1 write.
//   2. 5-min COL_SKIP_MS skip seeds _lastSyncedRecs → 1 edit = 1 write.
//   3. Early save before _pullAll() (_recordDocDeletions) seeds _lastSyncedRecs → 1 save = 1 write.
//   4. _enqueue() captures changedIds and next-page _flushQueueNow() writes ONLY changedIds.
//   5. Legacy queue entries (without changedIds) are never masked by _seedRecFingerprints.
//   6. _flushWstatsNow() persists immediately and settings.js does not mislabel older days as "วันนี้".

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

function sliceMethod(src, sig) {
  const start = src.indexOf(sig);
  if (start < 0) throw new Error('Method not found: ' + sig);
  let i = src.indexOf('{', start);
  let depth = 0, inStr = false, quote = '', esc = false, inLineC = false, inBlkC = false;
  for (; i < src.length; i++) {
    const ch = src[i], nx = src[i + 1];
    if (inLineC) { if (ch === '\n') inLineC = false; continue; }
    if (inBlkC) { if (ch === '*' && nx === '/') { inBlkC = false; i++; } continue; }
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '/' && nx === '/') { inLineC = true; i++; continue; }
    if (ch === '/' && nx === '*') { inBlkC = true; i++; continue; }
    if (ch === '\'' || ch === '"' || ch === '`') { inStr = true; quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('Unbalanced braces for: ' + sig);
}

const syncSrc = read('sync.js');
const settingsSrc = read('settings.js');

const methodsCode = [
  sliceMethod(syncSrc, '  _wstatsToday() {'),
  sliceMethod(syncSrc, '  _loadWstats() {'),
  sliceMethod(syncSrc, '  countWrite(label, n) {'),
  sliceMethod(syncSrc, '  _flushWstatsNow() {'),
  sliceMethod(syncSrc, '  _recordDocDeletions(key, prevVal, nextVal) {'),
  sliceMethod(syncSrc, '  async _writeKey(key, val) {'),
  sliceMethod(syncSrc, '  _seedRecFingerprints(colName, arr, lsKey, extraSkipIds) {'),
  sliceMethod(syncSrc, '  _seedStateFromLocalStorage() {'),
  sliceMethod(syncSrc, '  _enqueue(key, val, reason) {'),
  sliceMethod(syncSrc, '  _getQueue() {'),
  sliceMethod(syncSrc, '  _removeFromQueue(key) {'),
  sliceMethod(syncSrc, '  _isPermanentWriteError(e) {'),
  sliceMethod(syncSrc, '  _reasonFromError(e) {'),
  sliceMethod(syncSrc, '  _noteQueueFailure(key, e) {'),
  sliceMethod(syncSrc, '  async _flushQueueNow() {'),
].join(',\n');

function makeEnv(initialLocal = {}) {
  const lsStore = {};
  const localData = { ...initialLocal };
  const writtenDocs = []; // { col, id, data }
  const countWrites = [];
  const dbLocalWrites = [];

  const localStorageStub = {
    getItem: k => (Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null),
    setItem: (k, v) => { lsStore[k] = String(v); },
    removeItem: k => { delete lsStore[k]; },
  };

  const fakeDb = {
    batch() {
      const ops = [];
      return {
        set(ref, data) { ops.push({ type: 'set', col: ref._col, id: ref._id, data }); },
        delete(ref) { ops.push({ type: 'del', col: ref._col, id: ref._id }); },
        async commit() {
          for (const op of ops) writtenDocs.push(op);
        },
      };
    },
  };

  const fakeOrgRef = {
    collection(colName) {
      return {
        doc(id) { return { _col: colName, _id: id }; },
      };
    },
  };

  const ctx = {
    localStorage: localStorageStub,
    navigator: {},
    window: { dispatchEvent() {} },
    CustomEvent: class CustomEvent { constructor(t, i) { this.type = t; this.detail = i && i.detail; } },
    firebase: { firestore: { FieldValue: { serverTimestamp: () => '__TS__' } } },
    DB: {
      _getObj: (k, def) => (localData[k] !== undefined ? localData[k] : def),
      setLocalOnly: (k, v) => { localData[k] = v; dbLocalWrites.push({ k, v: JSON.parse(JSON.stringify(v)) }); },
      logError() {},
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 99,
    clearTimeout() {},
    Date, Set, Map, Array, Object, JSON, RegExp, String, Number, Math, Promise, Error,
  };

  const S = vm.runInNewContext(`({ ${methodsCode} })`, ctx);
  Object.assign(S, {
    COLLECTIONS: { wt_invoices: 'invoices', wt_payments: 'payments' },
    DOCUMENTS: { wt_settings: 'settings' },
    NO_SYNC: new Set(['wt_activity', 'wt_logins', 'wt_errors', 'wt_write_stats', 'wt_notifications', 'wt_price_history']),
    _pendingLsKey: 'wt_sync_pending',
    _tombstoneTTL: 30 * 60 * 1000,
    _skipInitialMs: 800,
    _ignoreUntil: {},
    _serverIds: {},
    _pullIds: {},
    _lastDocJson: {},
    _lastDocIds: {},
    _lastSyncedRecs: {},
    _wstats: null,
    _wstatsDirty: false,
    _wstatsTimer: null,
    _deviceId: 'dev_test',
    _online: true,
    ready: true,
    _db: fakeDb,
    _orgRef: () => fakeOrgRef,
    _deviceName: () => 'TestPC',
    _localRead: k => (localData[k] !== undefined ? JSON.stringify(localData[k]) : null),
    _lsWrite: (k, v) => { localData[k] = v; },
    _getTombstones: () => ({}),
    _addTombstones() {},
    _clearTombstones() {},
    _loadSavedServerIds: col => new Set((localData[col === 'invoices' ? 'wt_invoices' : 'wt_payments'] || []).map(r => r.id)),
    _saveServerIds() {},
    _loadSavedPullIds: col => new Set((localData[col === 'invoices' ? 'wt_invoices' : 'wt_payments'] || []).map(r => r.id)),
    _badge() {},
    _emitUploadState() {},
  });

  const origCountWrite = S.countWrite.bind(S);
  S.countWrite = (label, n) => { countWrites.push({ label, n }); return origCountWrite(label, n); };

  return { S, lsStore, localData, writtenDocs, countWrites, dbLocalWrites };
}

function makePayments(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 'pay_' + i,
    invoiceNumber: '291269-' + String(i).padStart(4, '0'),
    amount: 100 + i,
    createdAt: '2026-12-16T00:00:00.000Z',
  }));
}

function makeInvoices(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 'inv_' + i,
    invoiceNumber: '291269-' + String(i).padStart(4, '0'),
    totalAmount: 500 + i,
    createdAt: '2026-12-16T00:00:00.000Z',
  }));
}

(async () => {
  console.log('\n── 1. Session Guard (_seedStateFromLocalStorage) prevents 2,211x write amplification ──');
  {
    const existing = makePayments(2211);
    const env = makeEnv({ wt_payments: existing });
    env.S._seedStateFromLocalStorage();
    const afterSave = [...existing, { id: 'pay_new_1', invoiceNumber: '301269-0001', amount: 750, createdAt: '2026-12-30T09:00:00.000Z' }];
    await env.S._writeKey('wt_payments', afterSave);
    t('adding 1 payment after Session Guard writes ONLY 1 doc (not 2,212)',
      env.writtenDocs.length === 1 && env.writtenDocs[0].id === 'pay_new_1',
      `wrote ${env.writtenDocs.length} doc(s)`);
  }

  console.log('\n── 2. 5-min COL_SKIP_MS skip prevents 1,979x invoice write amplification ──');
  {
    const existing = makeInvoices(1979);
    const env = makeEnv({ wt_invoices: existing });
    env.S._seedRecFingerprints('invoices', existing, 'wt_invoices');
    const edited = existing.map(r => r.id === 'inv_500' ? { ...r, totalAmount: 9999 } : r);
    await env.S._writeKey('wt_invoices', edited);
    t('editing 1 invoice after COL_SKIP_MS skip writes ONLY 1 doc (not 1,979)',
      env.writtenDocs.length === 1 && env.writtenDocs[0].id === 'inv_500',
      `wrote ${env.writtenDocs.length} doc(s)`);
    t('_pullAll COL_SKIP_MS branch calls _seedRecFingerprints',
      /msSincePull\s*<\s*COL_SKIP_MS[\s\S]{0,1500}_seedRecFingerprints\(colName,\s*localArr,\s*lsKey\)/.test(syncSrc));
  }

  console.log('\n── 3. Early save before _pullAll() finishes (_recordDocDeletions) ──');
  {
    const prev = makePayments(2000);
    const next = [...prev, { id: 'pay_early', invoiceNumber: '301269-0002', amount: 300, createdAt: '2026-12-30T09:01:00.000Z' }];
    const env = makeEnv({ wt_payments: prev });
    // _lastSyncedRecs is completely empty (simulating save before _pullAll completes)
    env.S._recordDocDeletions('wt_payments', prev, next);
    await env.S._writeKey('wt_payments', next);
    t('early save before _pullAll() writes ONLY 1 doc (not 2,001)',
      env.writtenDocs.length === 1 && env.writtenDocs[0].id === 'pay_early',
      `wrote ${env.writtenDocs.length} doc(s)`);
  }

  console.log('\n── 4. beforeunload _enqueue() + next-page _flushQueueNow() writes ONLY changedIds ──');
  {
    const base = makePayments(2000);
    // Page 1: seeded _lastSyncedRecs, user edits pay_42 and adds pay_new_2, then closes page within 600ms
    const page1 = makeEnv({ wt_payments: base });
    page1.S._seedStateFromLocalStorage();
    const modified = base.map(r => r.id === 'pay_42' ? { ...r, amount: 7777 } : r);
    modified.push({ id: 'pay_new_2', invoiceNumber: '301269-0003', amount: 888, createdAt: '2026-12-30T09:05:00.000Z' });
    page1.S._enqueue('wt_payments', modified, { kind: 'unload' });
    const q = page1.S._getQueue();
    t('_enqueue records exact changedIds [pay_42, pay_new_2]',
      q.length === 1 && Array.isArray(q[0].changedIds) && q[0].changedIds.sort().join(',') === 'pay_42,pay_new_2',
      JSON.stringify(q[0] && q[0].changedIds));

    // Page 2: fresh page load (_lastSyncedRecs = {}), runs _flushQueueNow() BEFORE _pullAll()
    const page2 = makeEnv({ wt_payments: modified });
    page2.lsStore.wt_sync_pending = page1.lsStore.wt_sync_pending;
    await page2.S._flushQueueNow();
    t('next-page _flushQueueNow writes ONLY 2 dirty docs (not 2,001) and clears queue',
      page2.writtenDocs.length === 2 &&
      page2.writtenDocs.map(d => d.id).sort().join(',') === 'pay_42,pay_new_2' &&
      !page2.lsStore.wt_sync_pending,
      `wrote ${page2.writtenDocs.length} doc(s): ${page2.writtenDocs.map(d => d.id).join(',')}`);
  }

  console.log('\n── 5. Safety: legacy queued entry (no changedIds) is NEVER masked ──');
  {
    const base = makePayments(5);
    const env = makeEnv({ wt_payments: base });
    env.lsStore.wt_sync_pending = JSON.stringify([{ key: 'wt_payments', val: base, ts: Date.now() }]);
    env.S._seedStateFromLocalStorage();
    t('_seedRecFingerprints does NOT mask collection when legacy queue entry lacks changedIds',
      !env.S._lastSyncedRecs.payments || env.S._lastSyncedRecs.payments.size === 0);
  }

  console.log('\n── 6. Listener echo prevention + _flushWstatsNow() + settings.js label ──');
  {
    t('onSnapshot listener updates _lastSyncedRecs for server-confirmed fsArr',
      syncSrc.includes('for (const r of fsArr)') && syncSrc.includes('_lfp.set(r.id, JSON.stringify(rc))'));

    const env = makeEnv({});
    env.S.countWrite('payments', 3);
    t('countWrite marks _wstatsDirty before 4s debounce', env.S._wstatsDirty === true && env.dbLocalWrites.length === 0);
    env.S._flushWstatsNow();
    t('_flushWstatsNow persists wt_write_stats immediately without waiting 4s',
      env.S._wstatsDirty === false && env.dbLocalWrites.length === 1 && env.dbLocalWrites[0].k === 'wt_write_stats');

    t('sync.js calls _flushWstatsNow on beforeunload, pagehide, and flushNow',
      (syncSrc.match(/_flushWstatsNow\(\)/g) || []).length >= 4);

    // Run real runWriteStatsCheck from settings.js with old date 2026-12-16
    const fnSrc = sliceMethod(settingsSrc, 'function runWriteStatsCheck() {');
    let painted = [];
    const runCheck = vm.runInNewContext(`(${fnSrc})`, {
      APP_VERSION: { version: '1.0.285' },
      window: { Sync: { _wstatsToday: () => '2026-12-30', _quotaResetAt: () => null, _flushWstatsNow() {} } },
      Sync: { _wstatsToday: () => '2026-12-30', _quotaResetAt: () => null, _flushWstatsNow() {} },
      DB: { _getObj: () => ({ '2026-12-16': { _total: 15064, payments: 11058, invoices: 3958, images: 48 } }) },
      _hddPaint: lines => { painted = lines; },
      Date, Object, String, Math,
    });
    runCheck();
    const outText = painted.join('\n');
    t('runWriteStatsCheck does NOT mislabel 2026-12-16 as "ตัวที่กินมากสุดวันนี้"',
      !outText.includes('ตัวที่กินมากสุดวันนี้') && outText.includes('ยังไม่มีการเขียนวันนี้ (2026-12-30)') && outText.includes('2026-12-16'));
  }

  console.log(`\nResult: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
