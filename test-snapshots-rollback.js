// test-snapshots-rollback.js — Fix Snapshots & Rollback on Desktop HDD + Web LZString
//
// Previously:
//   • DB.createSnapshot() called JSON.parse(localStorage.getItem(k)), which always
//     returned null on Desktop Tauri (localStorage stays empty) AND threw on Web
//     LZString-compressed values (caught -> null), producing 0-record snapshots.
//   • DB.rollbackToSnapshot() wrote raw localStorage.setItem(), bypassing DB._set(),
//     DB._cache, Tauri HDD writes, IDB overflow, and Firestore sync.
//   • snapshots.html ran renderSnaps() before DB.ready resolved, showed 0 KB on
//     Desktop, and interpolated s.label / s.createdBy unescaped into innerHTML.
//
// Run: node test-snapshots-rollback.js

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

function loadDB({ isTauri = false, withLZ = false } = {}) {
  const ls = new Map();
  const hddWrites = [];
  const syncPushes = [];
  const events = [];
  let seq = 0;
  let flushCalled = 0;
  let waitHddCalled = 0;
  let allowSeenDuringPush = [];

  const sandbox = {
    window: { IS_TAURI: isTauri },
    localStorage: {
      getItem: k => ls.has(k) ? ls.get(k) : null,
      setItem: (k, v) => ls.set(k, String(v)),
      removeItem: k => ls.delete(k),
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Utils: { uuid: () => 'snap_' + (++seq) },
    APP_VERSION: { version: '1.0.278' },
    Sync: {
      ready: true,
      allowMassDelete: false,
      push(k, v) {
        syncPushes.push(k);
        allowSeenDuringPush.push(this.allowMassDelete);
        events.push('push:' + k);
      },
      _enqueue(k) { syncPushes.push(k); },
      async flushNow() { flushCalled++; events.push('flush'); },
    },
    console: { log() {}, warn() {}, error() {} },
    Date, Math, Set, Map, JSON, Promise, Object, Array,
  };
  sandbox.window.Sync = sandbox.Sync;

  if (withLZ) {
    // Load real LZString from utils.js
    const utilsSrc = read('utils.js');
    const lzIdx = utilsSrc.indexOf('const LZString =');
    const lzEnd = utilsSrc.indexOf('const APP_VERSION', lzIdx);
    vm.runInNewContext(utilsSrc.slice(lzIdx, lzEnd) + '\nwindow.LZString = LZString;', sandbox);
    sandbox.LZString = sandbox.window.LZString;
  }

  vm.runInNewContext(read('db.js') + '\nwindow.DB = DB;', sandbox);
  const DB = sandbox.window.DB;

  if (isTauri) {
    DB._tauri.dataDir = 'C:\\AppData\\data';
    DB._tauri.write = (k, v) => { hddWrites.push({ k, v }); events.push('hdd:' + k); };
    DB.waitForHddWrites = async () => { waitHddCalled++; events.push('waitHdd'); };
  }

  return {
    DB, ls, hddWrites, syncPushes, events, sandbox,
    get flushCalled() { return flushCalled; },
    get waitHddCalled() { return waitHddCalled; },
    get allowSeenDuringPush() { return allowSeenDuringPush; },
  };
}

(async () => {
  section('1. Desktop Tauri mode (localStorage empty, data in DB._cache + HDD)');
  {
    const env = loadDB({ isTauri: true });
    const { DB } = env;

    DB.saveCustomers([{ id: 'c1', name: 'ร้านน้ำใส' }]);
    DB.saveInvoices([{ id: 'i1', invoiceNumber: '251269-001', customerId: 'c1', totalAmount: 500 }]);
    DB.savePayments([{ id: 'p1', invoiceNumber: '251269-001', customerId: 'c1', amount: 500 }]);
    DB.saveSettings({ companyName: 'เพียววอเตอร์' });
    DB._set(DB.K.COUNTER, { '251269': 1 });

    // Confirm localStorage is genuinely empty on Desktop
    t('Desktop localStorage has no wt_invoices', env.ls.get('wt_invoices') === undefined);

    const snap = DB.createSnapshot('ก่อนแก้ราคา', 'admin');
    t('createSnapshot captures real counts from Desktop cache (not 0)',
      snap.stats.customers === 1 && snap.stats.invoices === 1 && snap.stats.payments === 1,
      snap.stats);
    t('object keys (settings, invCounter) captured as objects',
      snap.data.wt_settings?.companyName === 'เพียววอเตอร์' && snap.data.wt_inv_counter?.['251269'] === 1);

    // Mutate DB after snapshot — snapshot must remain untouched (deep clone)
    const invs = DB.getInvoices();
    invs.push({ id: 'i2', invoiceNumber: '251269-002', customerId: 'c1', totalAmount: 999 });
    DB.saveInvoices(invs);
    DB.saveCustomers([{ id: 'c1', name: 'ชื่อเปลี่ยน' }, { id: 'c2', name: 'ร้านใหม่' }]);

    t('later mutations do NOT corrupt the saved snapshot',
      DB.getSnapshots()[0].data.wt_invoices.length === 1 &&
      DB.getSnapshots()[0].data.wt_customers.length === 1);

    // Reset trace before rollback
    env.events.length = 0;
    env.allowSeenDuringPush.length = 0;
    let preBackup = null;

    const res = await DB.rollbackToSnapshot(snap.id, {
      async downloadFn(fn, payload) {
        env.events.push('preBackup:' + fn);
        preBackup = { fn, data: JSON.parse(payload) };
      },
    });

    t('rollback succeeds and returns preBackupFile',
      res && res.ok === true && /^pre_rollback_\d{8}_\d{4}\.json$/.test(res.preBackupFile), res);
    t('safety pre-rollback backup ran BEFORE any key was overwritten and contains pre-rollback data',
      env.events[0] && env.events[0].startsWith('preBackup:') && preBackup.data.invoices.length === 2);
    t('rolled back invoices & customers in DB._cache + HDD',
      DB.getInvoices().length === 1 && DB.getCustomers().length === 1 && DB.getCustomers()[0].name === 'ร้านน้ำใส');
    t('awaited waitForHddWrites() and Sync.flushNow() before returning',
      env.waitHddCalled === 1 && env.flushCalled === 1);
    t('lifted Sync.allowMassDelete during rollback and restored it to false afterwards',
      env.allowSeenDuringPush.length > 0 && env.allowSeenDuringPush.every(v => v === true) && env.sandbox.Sync.allowMassDelete === false);
  }

  section('2. Web LZString-compressed localStorage mode (including cold reload)');
  {
    const env = loadDB({ isTauri: false, withLZ: true });
    const { DB } = env;

    DB.saveCustomers([{ id: 'c1', name: 'ลูกค้าเว็บ' }]);
    DB.saveInvoices([{ id: 'i1', invoiceNumber: '251269-010', customerId: 'c1', totalAmount: 1200 }]);

    // Confirm raw localStorage is LZString-compressed (raw JSON.parse would fail!)
    let rawThrew = false;
    try { JSON.parse(env.ls.get('wt_invoices')); } catch { rawThrew = true; }
    t('wt_invoices in Web localStorage is LZString-compressed (raw JSON.parse throws)', rawThrew);

    // Clear _cache to simulate cold page load
    DB._cache = {};
    const snap = DB.createSnapshot('Web LZ snap', 'admin');
    t('createSnapshot decompresses LZString cleanly on cold load',
      snap.stats.customers === 1 && snap.stats.invoices === 1, snap.stats);

    DB.saveInvoices([{ id: 'i1', invoiceNumber: '251269-010', customerId: 'c1', totalAmount: 1200 },
                     { id: 'i2', invoiceNumber: '251269-011', customerId: 'c1', totalAmount: 300 }]);
    const res = await DB.rollbackToSnapshot(snap.id, { async downloadFn() {} });
    t('Web rollback restores compressed storage cleanly',
      res && res.ok === true && DB.getInvoices().length === 1 && DB.getInvoices()[0].invoiceNumber === '251269-010');
  }

  section('3. snapshots.html UI & security guards');
  {
    const html = read('snapshots.html');
    t('waits for DB.ready before rendering snapshots & storage size',
      /DB\.ready\.then\(/.test(html));
    t('Desktop storage info reads DB._SNAP_DATA_KEYS instead of empty localStorage',
      /if \(window\.IS_TAURI\)/.test(html) && html.includes('KB (HDD)'));
    t('escapes s.label and s.createdBy before innerHTML',
      html.includes('${esc(s.label)}') && html.includes("${esc(s.createdBy || '-')}"));
    t('doRollback is async and awaits DB.rollbackToSnapshot',
      /async function doRollback/.test(html) && /await DB\.rollbackToSnapshot/.test(html));
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
