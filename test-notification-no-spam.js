// test-notification-no-spam.js — run:  node test-notification-no-spam.js
//
// Regression suite for false-positive notification flood + per-device mute toggle:
//   1. CustomerSync / CollectionSync / PricingSync: empty fromCache:true snapshot
//      followed by initial server snapshot emits ZERO notifications (previously
//      seeded on empty cache and flooded up to 12 toasts on every page load).
//   2. Stale historical records (old _ts) delivered after seeding emit ZERO toasts.
//   3. Genuine fresh remote changes (other device, fresh _ts) emit 1 toast.
//   4. Sync._activityToast respects per-device mute (wt_toast_muted): suppresses
//      Utils.showToast when muted while STILL recording to DB.logNotification().
//   5. Settings UI card & controls wired in settings.html / settings.js.

const fs = require('fs');
const path = require('path');

const DIR = __dirname;
let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};

const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');

function sliceBalanced(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error('marker not found: ' + startMarker);
  let depth = 0, i = src.indexOf('{', start + startMarker.length - 1), end = -1;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end < 0) throw new Error('unbalanced: ' + startMarker);
  return src.slice(start, end);
}

// Load real Sync notification helpers from sync.js
function makeSyncHelpers() {
  const syncSrc = read('sync.js');
  const markers = [
    '_ACTIVITY_TYPE: {',
    '_ACTIVITY_ACTION: {',
    '_tsToMs(ts) {',
    '_isFreshRemoteChange(ts, attachedAt, action) {',
    'isToastMuted() {',
    'setToastMuted(muted) {',
    '_activityToast({ typeKey, action, name, byName }) {',
    '_esc(s) {',
  ];
  const body = markers.map(m => sliceBalanced(syncSrc, m)).join(',\n');
  const ls = {};
  const localStorage = {
    getItem: k => (k in ls ? ls[k] : null),
    setItem: (k, v) => { ls[k] = String(v); },
    removeItem: k => { delete ls[k]; },
  };
  const toasts = [];
  const notifLogs = [];
  const Utils = { showToast: (msg, type) => toasts.push({ msg, type }) };
  const DB = { logNotification: (rec) => notifLogs.push(rec) };

  const Sync = new Function('localStorage', 'Utils', 'DB', 'console',
    `return { _toastMuteKey: 'wt_toast_muted', ${body} };`)(
    localStorage, Utils, DB, { warn() {} }
  );
  return { Sync, toasts, notifLogs, ls };
}

function mkSnap(docs, { fromCache = false, changes = null } = {}) {
  const docObjs = docs.map(d => ({
    id: d.id,
    data: () => d.data,
    metadata: { hasPendingWrites: !!d.pending },
  }));
  const changeObjs = (changes || docs.map(d => ({ type: 'added', doc: d }))).map(c => ({
    type: c.type,
    doc: {
      id: c.doc.id,
      data: () => c.doc.data,
      metadata: { hasPendingWrites: !!c.doc.pending },
    },
  }));
  return {
    empty: docObjs.length === 0,
    size: docObjs.length,
    docs: docObjs,
    metadata: { fromCache },
    forEach: fn => docObjs.forEach(fn),
    docChanges: () => changeObjs,
  };
}

function driveCollectionListener(label, filePath, loadModule) {
  console.log(`\n${label}`);
  const { Sync } = makeSyncHelpers();
  const emitted = [];
  Sync._activityToast = (payload) => emitted.push(payload);
  Sync._recordName = (_type, r) => (r && (r.name || r.id)) || '';

  let onSnap = null;
  const mod = loadModule(Sync, (cb) => { onSnap = cb; });
  mod._attach();

  const NOW = Date.now();
  const OLD_TS = { toMillis: () => NOW - 3600_000 * 24 }; // 24 hours ago
  const FRESH_TS = { toMillis: () => NOW + 1000 };        // just now

  // 1. Cold empty fromCache:true snapshot (happens on Desktop Tauri every page load!)
  onSnap(mkSnap([], { fromCache: true }));
  t('empty fromCache snapshot does NOT seed listener', !mod._seeded);
  t('empty fromCache snapshot emits 0 toasts', emitted.length === 0);

  // 2. Real initial server snapshot with existing historical docs
  const existingDocs = [
    { id: 'd1', data: { id: 'd1', name: 'Existing 1', productId: 'p1', rules: [], _by: 'other-pc', _byName: 'PC2', _ts: OLD_TS } },
    { id: 'd2', data: { id: 'd2', name: 'Existing 2', productId: 'p2', rules: [], _by: 'other-pc', _byName: 'PC2', _ts: OLD_TS } },
  ];
  onSnap(mkSnap(existingDocs, { fromCache: false }));
  t('first server snapshot seeds listener', mod._seeded === true);
  t('initial server snapshot emits 0 toasts (no cold-start spam)', emitted.length === 0, JSON.stringify(emitted));

  // 3. Cached snapshot after seeding emits 0 toasts
  onSnap(mkSnap(existingDocs, {
    fromCache: true,
    changes: [{ type: 'modified', doc: { id: 'd1', data: { id: 'd1', name: 'Cache Flicker', productId: 'p1', rules: [], _by: 'other-pc', _byName: 'PC2', _ts: FRESH_TS } } }],
  }));
  t('fromCache snapshot after seeding emits 0 toasts', emitted.length === 0);

  // 4. Server snapshot with stale historical doc (e.g. reconnect replay) emits 0 toasts
  onSnap(mkSnap(existingDocs, {
    fromCache: false,
    changes: [{ type: 'added', doc: { id: 'd3', data: { id: 'd3', name: 'Old Doc', productId: 'p3', rules: [], _by: 'other-pc', _byName: 'PC2', _ts: OLD_TS } } }],
  }));
  t('historical doc with old _ts emits 0 toasts', emitted.length === 0, JSON.stringify(emitted));

  // 5. Genuine live remote change with fresh _ts emits 1 toast!
  onSnap(mkSnap(existingDocs, {
    fromCache: false,
    changes: [{ type: 'added', doc: { id: 'd4', data: { id: 'd4', name: 'Live New', productId: 'p4', rules: [], _by: 'other-pc', _byName: 'PC2', _ts: FRESH_TS } } }],
  }));
  t('genuine live remote change emits 1 toast', emitted.length === 1 && emitted[0].byName === 'PC2', JSON.stringify(emitted));
}

// 1. Sync helpers + per-device mute toggle
console.log('1. Sync freshness & per-device toast mute helpers');
{
  const { Sync, toasts, notifLogs, ls } = makeSyncHelpers();
  const attachedAt = 1_700_000_000_000;

  t('_tsToMs handles Firestore Timestamp.toMillis()', Sync._tsToMs({ toMillis: () => 12345 }) === 12345);
  t('_tsToMs handles numeric ms', Sync._tsToMs(67890) === 67890);
  t('_isFreshRemoteChange rejects old doc (>60s before attach)',
    Sync._isFreshRemoteChange({ toMillis: () => attachedAt - 120_000 }, attachedAt, 'add') === false);
  t('_isFreshRemoteChange accepts recent doc (within 60s clock-skew grace)',
    Sync._isFreshRemoteChange({ toMillis: () => attachedAt - 10_000 }, attachedAt, 'edit') === true);
  t('_isFreshRemoteChange accepts fresh post-attach doc',
    Sync._isFreshRemoteChange({ toMillis: () => attachedAt + 5_000 }, attachedAt, 'add') === true);
  t('_isFreshRemoteChange always allows del action',
    Sync._isFreshRemoteChange({ toMillis: () => 1000 }, attachedAt, 'del') === true);

  // Unmuted default
  t('unmuted by default', Sync.isToastMuted() === false);
  Sync._activityToast({ typeKey: 'invoices', action: 'add', name: '#001', byName: 'PC2' });
  t('unmuted: shows floating toast AND logs notification', toasts.length === 1 && notifLogs.length === 1);

  // Muted
  Sync.setToastMuted(true);
  t('setToastMuted(true) persists wt_toast_muted="1" in localStorage', ls.wt_toast_muted === '1' && Sync.isToastMuted() === true);
  Sync._activityToast({ typeKey: 'invoices', action: 'edit', name: '#002', byName: 'PC2' });
  t('muted: suppresses floating toast', toasts.length === 1);
  t('muted: STILL records notification in DB.logNotification', notifLogs.length === 2 && notifLogs[1].name === '#002');

  // Unmute again
  Sync.setToastMuted(false);
  t('setToastMuted(false) removes wt_toast_muted key', !('wt_toast_muted' in ls) && Sync.isToastMuted() === false);
}

// 2. CustomerSync
driveCollectionListener('2. customer-sync.js — no cold-start or stale notification spam', 'customer-sync.js', (Sync, setCb) => {
  const src = read('customer-sync.js');
  const win = { dispatchEvent() {}, addEventListener() {}, Sync };
  const DB = {
    K: { CUSTOMERS: 'wt_customers' },
    _cache: {},
    getCustomers: () => [],
    setLocalOnly() {},
  };
  const ss = { getItem: () => null, setItem() {}, removeItem() {} };
  const ls = { getItem: () => null, setItem() {}, removeItem() {} };
  const CustomEvent = function(n, o) { this.type = n; this.detail = o && o.detail; };
  new Function('window', 'DB', 'Sync', 'sessionStorage', 'localStorage', 'CustomEvent', 'console', src)(
    win, DB, Sync, ss, ls, CustomEvent, { log() {}, warn() {}, error() {} }
  );
  const CS = win.CustomerSync;
  CS._deviceId = 'my-pc';
  CS._col = () => ({ onSnapshot: (_opts, cb) => { setCb(cb); return () => {}; } });
  return CS;
});

// 3. CollectionSync (ProductSync / UserSync)
driveCollectionListener('3. collection-sync.js — no cold-start or stale notification spam', 'collection-sync.js', (Sync, setCb) => {
  const src = read('collection-sync.js');
  const win = { dispatchEvent() {}, addEventListener() {}, Sync };
  const ss = { getItem: () => null, setItem() {}, removeItem() {} };
  const ls = { getItem: () => null, setItem() {}, removeItem() {} };
  const CustomEvent = function(n, o) { this.type = n; this.detail = o && o.detail; };
  new Function('window', 'Sync', 'sessionStorage', 'localStorage', 'CustomEvent', 'console', src)(
    win, Sync, ss, ls, CustomEvent, { log() {}, warn() {}, error() {} }
  );
  const PS = win.CollectionSync.create({
    name: 'ProductSync', col: 'products_v2', lsKey: 'wt_products', toastType: 'products',
    unackedKey: 'wt_prod_unacked', migratedKey: 'wt_prod_mig',
    getLocal: () => [], setLocal: () => {}, dedupKey: r => r.name,
  });
  PS._deviceId = 'my-pc';
  PS._col = () => ({ onSnapshot: (_opts, cb) => { setCb(cb); return () => {}; } });
  return PS;
});

// 4. PricingSync
driveCollectionListener('4. pricing-grouped-sync.js — no cold-start or stale notification spam', 'pricing-grouped-sync.js', (Sync, setCb) => {
  const src = read('pricing-grouped-sync.js');
  const win = { dispatchEvent() {}, addEventListener() {}, Sync };
  const DB = {
    K: { PRICING: 'wt_pricing' },
    getPricing: () => [],
    setLocalOnly() {},
    _getObj: (_k, d) => d,
    _set() {},
  };
  const ss = { getItem: () => null, setItem() {}, removeItem() {} };
  const ls = { getItem: () => null, setItem() {}, removeItem() {} };
  const CustomEvent = function(n, o) { this.type = n; this.detail = o && o.detail; };
  new Function('window', 'DB', 'Sync', 'sessionStorage', 'localStorage', 'CustomEvent', 'console', 'module', src)(
    win, DB, Sync, ss, ls, CustomEvent, { log() {}, warn() {}, error() {} }, undefined
  );
  const PrS = win.PricingSync;
  PrS._deviceId = 'my-pc';
  PrS._col = () => ({ onSnapshot: (_opts, cb) => { setCb(cb); return () => {}; } });
  return PrS;
});

// 5. Settings card & sync.js structural guards
console.log('\n5. Settings UI & sync.js structural guards');
{
  const sh = read('settings.html');
  const sj = read('settings.js');
  const sy = read('sync.js');
  t('settings.html has non-admin notificationCard with toastPopupEnabled switch',
    sh.includes('id="notificationCard"') && sh.includes('id="toastPopupEnabled"') &&
    !/class="card mb-4 admin-only" id="notificationCard"/.test(sh));
  t('settings.js initializes and handles toastPopupEnabled toggle',
    sj.includes('initNotificationSettings()') && sj.includes('function toggleToastPopupEnabled()'));
  t('sync.js seeds COLLECTIONS only when !snap.metadata.fromCache',
    sy.includes('if (!snap.metadata.fromCache) {') && sy.includes('if (!this._isFreshRemoteChange(rec._ts, this._listenersAttachedAt, action)) continue;'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
