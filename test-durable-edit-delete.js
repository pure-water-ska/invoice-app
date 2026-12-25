// test-durable-edit-delete.js — run:  node test-durable-edit-delete.js
//
// Regression suite for durable explicit Firestore deletions:
//   - Sync.enqueueDeletes / _flushPendingDeletes / _extraPending / _flushQueueNow /
//     _flushQueue / flushNow (sliced directly from sync.js)
//   - invoice-create.html saveInvoiceEdit() old-page cleanup (online ok, online fail,
//     offline / !Sync.ready, and Sync-not-loaded fallback)
//   - invoices.html _explicitlyDeleteFromFirestore() (online fail & offline queue)

const fs = require('fs');
const path = require('path');

const DIR = __dirname;
let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};

function sliceBalanced(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error('marker not found: ' + startMarker);
  let depth = 0, i = src.indexOf('{', start), end = -1;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end < 0) throw new Error('unbalanced: ' + startMarker);
  return src.slice(start, end);
}

const syncSrc = fs.readFileSync(path.join(DIR, 'sync.js'), 'utf8');
const SYNC_MARKERS = [
  '_getQueue() {',
  '_getPendingDeletes() {',
  '_savePendingDeletes(list) {',
  'enqueueDeletes(colName, ids, meta) {',
  'async _flushPendingDeletes() {',
  '_reasonFromError(e) {',
  '_extraPending() {',
  '_UPLOAD_KEY_NAMES: {',
  '_uploadKeyName(k) {',
  'async _flushQueueNow() {',
  'async _flushQueue() {',
  'async flushNow() {',
];
const syncMethodSrc = SYNC_MARKERS.map(m => sliceBalanced(syncSrc, m)).join(',\n');

function makeSyncEnv(opts = {}) {
  const store = {};
  const localStorage = {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; },
  };
  const tombstones = [];
  const deletedBatches = [];
  const writeCounts = [];
  const savedSids = [];
  const logs = [];
  let badges = [];
  let emits = 0;
  let batchCommitFn = opts.commitFn || (async (ids) => { deletedBatches.push(ids.slice()); });

  const DB = {
    _cache: {},
    logError: (type, msg, detail) => logs.push({ type, msg, detail }),
  };

  const S = new Function('localStorage', 'navigator', 'window', 'DB', 'APP_VERSION', 'console',
    `return { ${syncMethodSrc} };`)(
    localStorage,
    opts.navigator || { onLine: true },
    {},
    DB,
    { version: '1.0.278' },
    { log() {}, warn() {}, error() {} }
  );

  Object.assign(S, {
    _pendingLsKey: 'wt_sync_pending',
    _pendingDeletesKey: 'wt_sync_pending_deletes',
    _online: opts.online !== undefined ? opts.online : true,
    ready: opts.ready !== undefined ? opts.ready : true,
    _pushDebounce: {},
    _docDebounce: {},
    _pendingWrite: {},
    _serverIds: { invoices: new Set(['old1', 'old2', 'keep1']), payments: new Set(['pay1']) },
    _lastSyncedRecs: { invoices: new Map([['old1', '{}'], ['old2', '{}'], ['keep1', '{}']]) },
    _addTombstones(col, ids) { tombstones.push({ col, ids: ids.slice() }); },
    _saveServerIds(col) { savedSids.push(col); },
    countWrite(tag, n) { writeCounts.push({ tag, n }); },
    _badge(b) { badges.push(b); },
    _emitUploadState() { emits++; },
    _orgRef() {
      return {
        collection: (colName) => ({
          doc: (id) => ({ _col: colName, _id: id }),
        }),
      };
    },
    _db: {
      batch() {
        const ids = [];
        return {
          delete(ref) { ids.push(ref._id); },
          commit() { return batchCommitFn(ids); },
        };
      },
    },
  });

  return {
    S, DB, store, localStorage, tombstones, deletedBatches, writeCounts, savedSids, logs, badges,
    emits: () => emits,
    setCommitFn: fn => { batchCommitFn = fn; },
  };
}

// Extract the full `if (window.Sync && Sync.ready) { ... } else { ... }` block from invoice-create.html
function extractInvoiceCreateCleanup() {
  const src = fs.readFileSync(path.join(DIR, 'invoice-create.html'), 'utf8');
  const lines = src.split(/\r?\n/);
  const startLine = lines.findIndex(l => l.trim() === 'if (window.Sync && Sync.ready) {');
  if (startLine < 0) throw new Error('invoice-create cleanup start not found');
  let depth = 0, ifEnd = -1;
  for (let i = startLine; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { ifEnd = i; break; } }
    }
    if (ifEnd >= 0) break;
  }
  if (ifEnd < 0) throw new Error('ifEnd not found');
  // Expect `else {` on the next non-empty line
  let elseStart = ifEnd + 1;
  while (elseStart < lines.length && !lines[elseStart].trim()) elseStart++;
  if (!lines[elseStart] || lines[elseStart].trim() !== 'else {') {
    throw new Error('expected else { on line after if block, got: ' + (lines[elseStart] || '<eof>'));
  }
  depth = 0;
  let elseEnd = -1;
  for (let i = elseStart; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { elseEnd = i; break; } }
    }
    if (elseEnd >= 0) break;
  }
  if (elseEnd < 0) throw new Error('elseEnd not found');
  return lines.slice(startLine, elseEnd + 1).join('\n');
}

function extractInvoicesDeleteHelper() {
  const src = fs.readFileSync(path.join(DIR, 'invoices.html'), 'utf8');
  const start = src.indexOf('function _explicitlyDeleteFromFirestore');
  const end = src.indexOf('\n}', start) + 2;
  if (start < 0 || end <= start) throw new Error('_explicitlyDeleteFromFirestore not found');
  return src.slice(start, end);
}

(async () => {
  console.log('1. Sync durable delete queue: enqueue, dedupe, surface in _extraPending, flush');
  {
    const env = makeSyncEnv();
    const { S, store, tombstones, deletedBatches, writeCounts, savedSids } = env;

    S.enqueueDeletes('invoices', ['old1', 'old2', 'old1'], {
      invoiceNumber: '180769-001',
      reason: { kind: 'error', code: 'unavailable', message: 'net blip' },
    });

    const queued = S._getPendingDeletes();
    t('deduplicates repeated IDs on enqueue', queued.length === 2, JSON.stringify(queued.map(q => q.id)));
    t('persists queue in localStorage[wt_sync_pending_deletes]', !!store.wt_sync_pending_deletes);
    t('adds tombstones synchronously on enqueue', tombstones.length === 1 && tombstones[0].ids.join(',') === 'old1,old2');

    // Re-enqueueing same ID with non-error reason keeps earlier real error & original `since`
    const firstSince = queued[0].since;
    S.enqueueDeletes('invoices', ['old1'], { invoiceNumber: '180769-001', reason: { kind: 'offline' } });
    const queued2 = S._getPendingDeletes();
    t('preserves original since timestamp on re-enqueue', queued2[0].since === firstSince);
    t('preserves earlier error reason over non-error reason', queued2[0].reason.code === 'unavailable');

    // Surfaces in _extraPending() for the upload bar
    const extra = S._extraPending();
    t('_extraPending surfaces wt_pending_deletes with count=2',
      extra.length === 1 && extra[0].key === 'wt_pending_deletes' && extra[0].count === 2,
      JSON.stringify(extra));
    t('Thai display name registered for wt_pending_deletes',
      S._uploadKeyName('wt_pending_deletes') === 'เก็บกวาดหน้าเก่าใบกำกับ');

    // Offline flush is a safe no-op
    S._online = false;
    const offRes = await S._flushPendingDeletes();
    t('offline flush leaves queue intact', offRes.flushed === 0 && offRes.remaining === 2 && S._getPendingDeletes().length === 2);

    // Online pre-flush via _flushQueueNow() (runs before _pullAll in Sync.init)
    S._online = true;
    await S._flushQueueNow();
    t('_flushQueueNow deletes queued docs even when wt_sync_pending is empty',
      deletedBatches.length === 1 && deletedBatches[0].join(',') === 'old1,old2',
      JSON.stringify(deletedBatches));
    t('queue is removed from localStorage after commit', !store.wt_sync_pending_deletes && S._getPendingDeletes().length === 0);
    t('_extraPending is empty after flush', S._extraPending().length === 0);
    t('_serverIds and _lastSyncedRecs updated for deleted docs',
      !S._serverIds.invoices.has('old1') && !S._serverIds.invoices.has('old2') && S._serverIds.invoices.has('keep1') &&
      !S._lastSyncedRecs.invoices.has('old1'));
    t('persists updated _serverIds and counts Firestore delete writes',
      savedSids.includes('invoices') && writeCounts.some(w => w.tag === 'invoices:edit-delete' && w.n === 2));
  }

  console.log('\n2. Partial / failed flush keeps uncommitted deletes with error + attempts');
  {
    const env = makeSyncEnv({
      commitFn: async () => {
        const err = new Error('Quota exceeded');
        err.code = 'resource-exhausted';
        throw err;
      },
    });
    const { S, logs } = env;
    S.enqueueDeletes('invoices', ['fail1', 'fail2'], { invoiceNumber: '180769-002', reason: { kind: 'offline' } });
    const res = await S._flushPendingDeletes();
    const rem = S._getPendingDeletes();
    t('failed flush leaves both entries in queue', res.flushed === 0 && rem.length === 2);
    t('records error code and increments attempts on remaining entries',
      rem.every(e => e.reason && e.reason.code === 'resource-exhausted' && e.attempts === 1));
    t('logs SYNC-DELETE-FLUSH-FAIL to DB.logError', logs.some(l => l.type === 'SYNC-DELETE-FLUSH-FAIL'));

    // Next retry via flushNow() succeeds
    env.setCommitFn(async (ids) => { env.deletedBatches.push(ids.slice()); });
    await S.flushNow();
    t('subsequent flushNow() commits and clears the remaining deletes',
      env.deletedBatches.length === 1 && env.deletedBatches[0].join(',') === 'fail1,fail2' && S._getPendingDeletes().length === 0);
  }

  console.log('\n3. invoice-create.html saveInvoiceEdit() cleanup block — online fail & offline durability');
  {
    const block = extractInvoiceCreateCleanup();
    const runBlock = new Function('DB', 'window', 'Sync', 'localStorage', 'navigator', 'console', 'existingPages', 'currentInvNum', block);

    // 3a. Online commit succeeds → queue stays empty
    {
      const env = makeSyncEnv();
      runBlock(env.DB, { Sync: env.S }, env.S, env.localStorage, { onLine: true }, { warn() {} },
        [{ id: 'ok1' }, { id: 'ok2' }], '251269-001');
      await new Promise(r => setTimeout(r, 10));
      t('online success: deletes immediately and leaves pending queue empty',
        env.deletedBatches.length === 1 && env.deletedBatches[0].join(',') === 'ok1,ok2' && env.S._getPendingDeletes().length === 0);
    }

    // 3b. Online commit fails → logs EDIT-DELETE-FAILED AND enqueues for retry
    {
      const env = makeSyncEnv({
        commitFn: async () => { const e = new Error('unavailable'); e.code = 'unavailable'; throw e; },
      });
      runBlock(env.DB, { Sync: env.S }, env.S, env.localStorage, { onLine: true }, { warn() {} },
        [{ id: 'staleA' }, { id: 'staleB' }], '180769-001');
      await new Promise(r => setTimeout(r, 10));
      const rem = env.S._getPendingDeletes();
      t('online failure: logs EDIT-DELETE-FAILED', env.logs.some(l => l.type === 'EDIT-DELETE-FAILED'));
      t('online failure: persists exact stale IDs in wt_sync_pending_deletes',
        rem.length === 2 && rem.map(r => r.id).join(',') === 'staleA,staleB' && rem[0].invoiceNumber === '180769-001',
        JSON.stringify(rem));
    }

    // 3c. Offline / !Sync.ready → enqueues immediately via else branch (previously dropped!)
    {
      const env = makeSyncEnv({ online: false, ready: false });
      runBlock(env.DB, { Sync: env.S }, env.S, env.localStorage, { onLine: false }, { warn() {} },
        [{ id: 'off1' }, { id: 'off2' }], '251269-009');
      const rem = env.S._getPendingDeletes();
      t('offline edit: enqueues oldIds into wt_sync_pending_deletes',
        rem.length === 2 && rem.map(r => r.id).join(',') === 'off1,off2' && rem[0].reason.kind === 'offline',
        JSON.stringify(rem));
      t('offline edit: tombstones oldIds immediately',
        env.tombstones.length === 1 && env.tombstones[0].ids.join(',') === 'off1,off2');

      // Now simulate reconnect + Sync.init() pre-flush
      env.S._online = true;
      await env.S._flushQueueNow();
      t('offline edit: flushed automatically on next init/reconnect',
        env.deletedBatches.length === 1 && env.deletedBatches[0].join(',') === 'off1,off2' && env.S._getPendingDeletes().length === 0);
    }

    // 3d. Sync script not loaded yet → writes directly to localStorage fallback
    {
      const store = {};
      const ls = { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = String(v); } };
      runBlock({ logError() {} }, {}, undefined, ls, { onLine: false }, { warn() {} },
        [{ id: 'nosync1' }], '251269-010');
      const parsed = JSON.parse(store.wt_sync_pending_deletes || '[]');
      t('Sync not loaded: falls back to direct localStorage queue',
        parsed.length === 1 && parsed[0].colName === 'invoices' && parsed[0].id === 'nosync1');
    }
  }

  console.log('\n4. invoices.html _explicitlyDeleteFromFirestore() — durable on failure & offline');
  {
    const helperSrc = extractInvoicesDeleteHelper();
    const makeHelper = (env, nav) => new Function('DB', 'window', 'Sync', 'localStorage', 'navigator', 'console',
      `${helperSrc}\nreturn _explicitlyDeleteFromFirestore;`)(
      env.DB, { Sync: env.S }, env.S, env.localStorage, nav, { warn() {} }
    );

    // 4a. Failed commit enqueues
    const env1 = makeSyncEnv({ commitFn: async () => { throw new Error('network'); } });
    const del1 = makeHelper(env1, { onLine: true });
    del1('invoices', ['invDel1']);
    await new Promise(r => setTimeout(r, 10));
    t('invoices.html failed delete logs AND enqueues for retry',
      env1.logs.some(l => l.type === 'DELETE-CLEANUP-FAILED') &&
      env1.S._getPendingDeletes().map(x => x.id).join(',') === 'invDel1');

    // 4b. Offline delete enqueues for both invoices & payments
    const env2 = makeSyncEnv({ online: false, ready: false });
    const del2 = makeHelper(env2, { onLine: false });
    del2('invoices', ['invOff1']);
    del2('payments', ['payOff1']);
    const q2 = env2.S._getPendingDeletes();
    t('invoices.html offline delete enqueues both collections',
      q2.length === 2 && q2[0].colName === 'invoices' && q2[1].colName === 'payments');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
