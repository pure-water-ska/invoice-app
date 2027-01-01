// test-delta-listener-reads.js — run:  node test-delta-listener-reads.js
//
// End-to-end verification of Option 1 (Firestore Read Reduction & Delta Sync Fix):
//   1. _toFsTimestamp() returns Firestore Timestamp (or Date fallback) so `_ts > bound`
//      matches documents written via FieldValue.serverTimestamp().
//   2. _archiveCutoffISO() pins to the 1st of the UTC month (cache-stable).
//   3. _pullAll() uses Timestamp bound, 7-day full-pull backstop (3d -> delta, 8d -> full),
//      and drops remote deletions from data/_deletions during delta merge.
//   4. _setupListeners() attaches delta cursor listener (`_ts > cursor - 1h`) when
//      warm, falls back to `createdAt >= cutoff` when cold/empty, preserves all older
//      local records on empty or partial delta snapshots, and counts honest reads.
//   5. Cross-device collection deletions (invoices/payments) propagate via data/_deletions
//      on _writeKey, _flushPendingDeletes, and live unsubDel without tripping the
//      3-item DOCUMENT poison cap while still guarding against bulk wipes.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = __dirname;
let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};

class FakeTimestamp {
  constructor(ms) { this._ms = ms; }
  toMillis() { return this._ms; }
  static fromMillis(ms) { return new FakeTimestamp(ms); }
}

function makeSyncEnv() {
  const lsMap = new Map();
  const ssMap = new Map();
  const dispatched = [];
  const localStorage = {
    getItem: k => lsMap.has(k) ? lsMap.get(k) : null,
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: k => lsMap.delete(k),
    key: i => [...lsMap.keys()][i] || null,
    get length() { return lsMap.size; },
  };
  const sessionStorage = {
    getItem: k => ssMap.has(k) ? ssMap.get(k) : null,
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: k => ssMap.delete(k),
  };
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    localStorage,
    sessionStorage,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    Event: class Event { constructor(type) { this.type = type; } },
    Date, Math, JSON, Set, Map, Array, Object, Number, String, Boolean, RegExp, Error, Promise,
    setTimeout, clearTimeout,
    navigator: { onLine: true },
    document: { hidden: false, addEventListener: () => {}, getElementById: () => null },
    firebase: {
      firestore: {
        Timestamp: FakeTimestamp,
        FieldValue: {
          serverTimestamp: () => ({ __serverTs: true }),
          delete: () => ({ __deleteField: true }),
        },
      },
    },
    location: { pathname: '/payments.html' },
    DB: {
      _cache: {},
      _lzRead: k => localStorage.getItem(k),
      invalidate: () => {},
      logError: () => {},
    },
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.dispatchEvent = (ev) => dispatched.push(ev.type);

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(DIR, 'sync.js'), 'utf8'), sandbox);
  const Sync = sandbox.window.Sync;
  Sync._deviceId = 'dev-A';
  Sync._orgId = 'main';
  Sync._online = true;
  Sync.ready = true;
  return { Sync, localStorage, sessionStorage, lsMap, dispatched, sandbox };
}

(async () => {
  console.log('\n[1] Timestamp & Monthly Cutoff Helpers');
  {
    const { Sync, sandbox } = makeSyncEnv();
    const ts = Sync._toFsTimestamp(1700000000000);
    t('_toFsTimestamp returns Firestore Timestamp instance when SDK present', ts instanceof FakeTimestamp && ts.toMillis() === 1700000000000);

    const savedFb = sandbox.firebase;
    sandbox.firebase = undefined;
    const dt = Sync._toFsTimestamp(1700000000000);
    t('_toFsTimestamp falls back to Date when firebase SDK is absent', dt instanceof Date && dt.getTime() === 1700000000000);
    sandbox.firebase = savedFb;

    const cutoff = Sync._archiveCutoffISO();
    t('_archiveCutoffISO pins to 1st of UTC month at 00:00:00.000Z', /^\d{4}-\d{2}-01T00:00:00\.000Z$/.test(cutoff), cutoff);
  }

  console.log('\n[2] _pullAll() Delta Pull (Timestamp Bound, 7-Day Backstop, Remote Deletions)');
  {
    const { Sync, localStorage } = makeSyncEnv();
    const now = Date.now();
    const existingInvoices = [
      { id: 'inv-1', invoiceNumber: 'INV-1', totalAmount: 100, createdAt: '2026-12-01' },
      { id: 'inv-2', invoiceNumber: 'INV-2', totalAmount: 200, createdAt: '2026-12-02' },
      { id: 'inv-del', invoiceNumber: 'INV-DEL', totalAmount: 300, createdAt: '2026-12-03' },
    ];
    localStorage.setItem('wt_invoices', JSON.stringify(existingInvoices));
    localStorage.setItem('wt_payments', JSON.stringify([{ id: 'pay-1', amount: 100 }]));
    // Last full pull was 3 days ago (within new 7-day backstop!)
    const threeDaysAgo = now - 3 * 24 * 3600 * 1000;
    const oneHourAgo = now - 3600 * 1000;
    localStorage.setItem('wt_sync_delta_ts', JSON.stringify({
      invoices: { full: threeDaysAgo, cursor: oneHourAgo },
      payments: { full: threeDaysAgo, cursor: oneHourAgo },
    }));
    Sync._saveServerIds = () => {};
    Sync._savePullIds = () => {};
    Sync._loadSavedServerIds = () => new Set(['inv-1', 'inv-2', 'inv-del']);
    Sync._loadSavedPullIds = () => new Set(['inv-1', 'inv-2', 'inv-del']);

    const whereCalls = [];
    const mockDb = {
      collection: () => ({
        doc: () => ({
          collection: (colName) => ({
            doc: (docName) => ({
              get: async () => {
                if (docName === '_deletions') {
                  return {
                    exists: true,
                    data: () => ({ d: { invoices: { 'inv-del': now - 5000 } } }),
                  };
                }
                return { exists: false, data: () => ({}) };
              },
              update: async () => {},
              set: async () => {},
            }),
            where: (field, op, val) => {
              whereCalls.push({ colName, field, op, val });
              return {
                get: async () => {
                  if (colName === 'invoices') {
                    return {
                      empty: false,
                      size: 1,
                      docs: [{
                        id: 'inv-new',
                        data: () => ({ id: 'inv-new', invoiceNumber: 'INV-NEW', totalAmount: 550, _by: 'dev-B', _ts: FakeTimestamp.fromMillis(now) }),
                      }],
                    };
                  }
                  return { empty: true, size: 0, docs: [] };
                },
              };
            },
          }),
        }),
      }),
    };
    Sync._db = mockDb;
    await Sync._pullAll();

    const invWhere = whereCalls.find(c => c.colName === 'invoices');
    const payWhere = whereCalls.find(c => c.colName === 'payments');
    t('3-day-old full pull stays on delta path (does NOT trigger 24h full pull)', invWhere?.field === '_ts' && payWhere?.field === '_ts');
    t('Delta pull passes FakeTimestamp (NOT raw Number) to where("_ts", ">", ...)', invWhere?.val instanceof FakeTimestamp && payWhere?.val instanceof FakeTimestamp);

    const afterInv = JSON.parse(localStorage.getItem('wt_invoices'));
    const ids = afterInv.map(r => r.id);
    t('Delta pull merges new remote doc AND drops deleted ID from data/_deletions', ids.includes('inv-1') && ids.includes('inv-2') && ids.includes('inv-new') && !ids.includes('inv-del'), ids.join(','));
  }

  console.log('\n[3] _pullAll() triggers Full Pull Backstop after 8 Days');
  {
    const { Sync, localStorage } = makeSyncEnv();
    const now = Date.now();
    const eightDaysAgo = now - 8 * 24 * 3600 * 1000;
    localStorage.setItem('wt_invoices', JSON.stringify([{ id: 'inv-1' }]));
    localStorage.setItem('wt_payments', JSON.stringify([{ id: 'pay-1' }]));
    localStorage.setItem('wt_sync_delta_ts', JSON.stringify({
      invoices: { full: eightDaysAgo, cursor: now - 3600 * 1000 },
      payments: { full: eightDaysAgo, cursor: now - 3600 * 1000 },
    }));
    const whereCalls = [];
    Sync._db = {
      collection: () => ({
        doc: () => ({
          collection: (colName) => ({
            doc: () => ({ get: async () => ({ exists: false, data: () => ({}) }), update: async () => {}, set: async () => {} }),
            where: (field, op, val) => {
              whereCalls.push({ colName, field, op, val });
              return { get: async () => ({ empty: true, size: 0, docs: [] }) };
            },
          }),
        }),
      }),
    };
    await Sync._pullAll();
    const invWhere = whereCalls.find(c => c.colName === 'invoices');
    t('8-day-old full pull triggers 7-day full backstop on createdAt', invWhere?.field === 'createdAt' && invWhere?.op === '>=');
  }

  console.log('\n[4] _setupListeners() Delta Listener vs Cold Fallback & Live Merge');
  {
    const { Sync, localStorage } = makeSyncEnv();
    const now = Date.now();
    const baseInv = [];
    for (let i = 1; i <= 100; i++) baseInv.push({ id: 'inv-' + i, invoiceNumber: 'INV-' + i, totalAmount: i * 10, createdAt: '2026-11-01' });
    localStorage.setItem('wt_invoices', JSON.stringify(baseInv));
    // Cold payments (empty localStorage) to verify fallback!
    localStorage.setItem('wt_payments', JSON.stringify([]));
    localStorage.setItem('wt_sync_delta_ts', JSON.stringify({
      invoices: { full: now - 3600 * 1000, cursor: now - 60000 },
      payments: { full: now - 3600 * 1000, cursor: now - 60000 },
    }));
    Sync._serverIds = { invoices: new Set(baseInv.map(x => x.id)), payments: new Set() };
    Sync._pullIds = { invoices: new Set(baseInv.map(x => x.id)), payments: new Set() };

    const listenerQueries = {};
    const callbacks = {};
    let delCallback = null;
    Sync._db = {
      collection: () => ({
        doc: () => ({
          collection: (colName) => ({
            doc: (docName) => ({
              onSnapshot: (cbOrOpts, cb2) => {
                const cb = typeof cbOrOpts === 'function' ? cbOrOpts : cb2;
                if (docName === '_deletions') delCallback = cb;
                return () => {};
              },
            }),
            where: (field, op, val) => {
              listenerQueries[colName] = { field, op, val };
              return {
                onSnapshot: (opts, cb) => {
                  callbacks[colName] = cb;
                  return () => {};
                },
              };
            },
          }),
        }),
      }),
    };

    const readCounts = {};
    Sync.countRead = (label, n) => { readCounts[label] = (readCounts[label] || 0) + n; };
    Sync._setupListeners();

    t('Warm invoices listener attaches delta query where("_ts", ">", Timestamp)',
      listenerQueries.invoices?.field === '_ts' && listenerQueries.invoices?.op === '>' && listenerQueries.invoices?.val instanceof FakeTimestamp);
    t('Cold/empty payments listener falls back safely to createdAt >= cutoffISO',
      listenerQueries.payments?.field === 'createdAt' && listenerQueries.payments?.op === '>=');

    // Fire empty initial server snapshot on invoices delta listener (0 docs changed in last 1h)
    Sync._ignoreUntil = {};
    await callbacks.invoices({
      empty: true,
      docs: [],
      docChanges: () => [],
      metadata: { fromCache: false, hasPendingWrites: false },
    });
    const afterEmpty = JSON.parse(localStorage.getItem('wt_invoices'));
    t('Empty initial delta snapshot counts only 1 read (not 100!) and preserves all 100 local invoices',
      readCounts['invoices:snapshot'] === 1 && afterEmpty.length === 100 && Sync._listenerSeeded.invoices === true);

    // Fire live remote add + edit on invoices delta listener
    await callbacks.invoices({
      empty: false,
      docs: [
        { id: 'inv-101', data: () => ({ id: 'inv-101', invoiceNumber: 'INV-101', totalAmount: 999, _by: 'dev-B', _ts: FakeTimestamp.fromMillis(now + 5000) }) },
        { id: 'inv-1',   data: () => ({ id: 'inv-1',   invoiceNumber: 'INV-1',   totalAmount: 111, _by: 'dev-B', _ts: FakeTimestamp.fromMillis(now + 5000) }) },
      ],
      docChanges: () => [
        { type: 'added',    doc: { id: 'inv-101', data: () => ({ id: 'inv-101', invoiceNumber: 'INV-101', _by: 'dev-B', _ts: FakeTimestamp.fromMillis(now + 5000) }), metadata: { hasPendingWrites: false } } },
        { type: 'modified', doc: { id: 'inv-1',   data: () => ({ id: 'inv-1',   invoiceNumber: 'INV-1',   _by: 'dev-B', _ts: FakeTimestamp.fromMillis(now + 5000) }), metadata: { hasPendingWrites: false } } },
      ],
      metadata: { fromCache: false, hasPendingWrites: false },
    });
    const afterLive = JSON.parse(localStorage.getItem('wt_invoices'));
    const inv1 = afterLive.find(r => r.id === 'inv-1');
    const inv101 = afterLive.find(r => r.id === 'inv-101');
    t('Live delta snapshot adds inv-101, updates inv-1, and keeps all 99 older records (total 101)',
      afterLive.length === 101 && inv1?.totalAmount === 111 && inv101?.totalAmount === 999);
    t('Live delta snapshot counts only 2 reads (total 3 reads instead of 100+)', readCounts['invoices:snapshot'] === 3);

    // Fire live remote deletion via data/_deletions for 10 old invoices (tests >3 works for collections!)
    const tenDeletes = {};
    for (let i = 2; i <= 11; i++) tenDeletes['inv-' + i] = now + 6000;
    tenDeletes['inv-stale-old'] = now - 40 * 24 * 3600 * 1000; // >30d expired -> ignored
    delCallback({
      exists: true,
      data: () => ({ by: 'dev-B', byName: 'PC-2', ts: FakeTimestamp.fromMillis(now + 6000), d: { invoices: tenDeletes } }),
    });
    const afterDel = JSON.parse(localStorage.getItem('wt_invoices'));
    t('Live data/_deletions removes 10 deleted old invoices (not blocked by 3-item DOCUMENT cap)',
      afterDel.length === 91 && !afterDel.some(r => r.id === 'inv-2') && !afterDel.some(r => r.id === 'inv-11'));
    t('30-day TTL ignores expired deletion entries', !Sync._remoteColDeletes.invoices.has('inv-stale-old'));

    // Guard against catastrophic wipe (> max(50, 10% of 91))
    const bulkWipe = {};
    for (let i = 12; i <= 80; i++) bulkWipe['inv-' + i] = now + 7000; // 69 > 50!
    delCallback({
      exists: true,
      data: () => ({ by: 'dev-B', byName: 'PC-2', ts: FakeTimestamp.fromMillis(now + 7000), d: { invoices: bulkWipe } }),
    });
    const afterBulk = JSON.parse(localStorage.getItem('wt_invoices'));
    t('Mass-drop guard blocks catastrophic bulk deletion (69 > 50 cap)', afterBulk.length === 91);
  }

  console.log('\n[5] _writeKey & _flushPendingDeletes push collection deletions to data/_deletions without erasing them');
  {
    const { Sync } = makeSyncEnv();
    const pushed = [];
    const cleared = [];
    Sync._fsPushDeletions = (name, ids) => pushed.push({ name, ids });
    Sync._fsClearDeletions = (name, ids) => cleared.push({ name, ids });
    Sync._db = {
      batch: () => ({ set: () => {}, delete: () => {}, commit: async () => {} }),
      collection: () => ({ doc: () => ({ collection: () => ({ doc: () => ({}) }) }) }),
    };
    Sync._serverIds = { payments: new Set(['p1', 'p2']) };
    Sync._lastSyncedRecs = { payments: new Map([['p1', JSON.stringify({ id: 'p1', amount: 10 })], ['p2', JSON.stringify({ id: 'p2', amount: 20 })]]) };
    await Sync._writeKey('wt_payments', [{ id: 'p1', amount: 10 }]);
    t('_writeKey pushes deleted payment id to data/_deletions ONCE and does NOT erase it via _fsClearDeletions',
      pushed.length === 1 && pushed[0].name === 'payments' && pushed[0].ids.includes('p2') && cleared.length === 0);

    Sync._getPendingDeletes = () => [{ colName: 'invoices', id: 'old-page-1' }];
    Sync._savePendingDeletes = () => {};
    await Sync._flushPendingDeletes();
    t('_flushPendingDeletes pushes deleted invoice page id to data/_deletions ONCE',
      pushed.length === 2 && pushed[1].name === 'invoices' && pushed[1].ids.includes('old-page-1'));
  }

  console.log(`\n═══════════════════════════════════════════════════`);
  console.log(`  test-delta-listener-reads.js:  ${pass} passed, ${fail} failed`);
  console.log(`═══════════════════════════════════════════════════\n`);
  process.exit(fail ? 1 : 0);
})();
