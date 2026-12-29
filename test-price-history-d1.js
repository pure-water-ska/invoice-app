// test-price-history-d1.js — run:  node test-price-history-d1.js
//
// End-to-end verification of Cloudflare D1 price_history migration & sync queue fix:
//   1. Real cloudflare-worker/src/worker.js POST + GET /orgs/:orgId/price-history
//      (RS256 Firebase JWT auth, org isolation, 200-item batch cap, INSERT OR IGNORE
//      idempotency, keyset pagination with tied updated_at timestamps, countOnly=1).
//   2. Real price-history-sync.js client module (onLocalChange diff, deterministic _safeId,
//      200-item chunked flush with partial failure retention, keyset delta pull & merge,
//      one-time seedIfNeeded, pendingSummary).
//   3. Real sync.js queue head-of-line fix (purging legacy wt_price_history from
//      wt_sync_pending with handoff, skipping permanent invalid-argument errors,
//      removing succeeded keys immediately before transient failures).
//   4. App wiring across db.js, sync.js, nav.js, sw.js, bump-version.js, schema.sql.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { pathToFileURL } = require('url');

const DIR = __dirname;
let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};
const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function makeKeyAndJwt(email) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  jwk.kid = 'k-ph-1';
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'k-ph-1', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    aud: 'invoice-app-3033a',
    iss: 'https://securetoken.google.com/invoice-app-3033a',
    sub: 'uid-admin',
    email,
    iat: now - 10,
    exp: now + 3600,
  }));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey);
  return { jwk, token: `${header}.${payload}.${b64url(sig)}` };
}

function makeFakePhD1() {
  const rows = [];
  const db = {
    rows,
    prepare(sql) {
      return {
        _sql: sql,
        _args: [],
        bind(...args) { this._args = args; return this; },
        async run() {
          if (/INSERT OR IGNORE INTO price_history/i.test(this._sql)) {
            const [org_id, id, product_id, customer_id, shipping_method, price, changed_at, payload_json, updated_at] = this._args;
            if (!rows.some(r => r.org_id === org_id && r.id === id)) {
              rows.push({ org_id, id, product_id, customer_id, shipping_method, price, changed_at, payload_json, updated_at });
            }
          }
          return { success: true };
        },
        async first() {
          if (/SELECT COUNT\(\*\) AS count FROM price_history/i.test(this._sql)) {
            const [org_id] = this._args;
            return { count: rows.filter(r => r.org_id === org_id).length };
          }
          return null;
        },
        async all() {
          if (/FROM price_history/i.test(this._sql)) {
            const [org_id, since1, since2, afterId, limit] = this._args;
            const filtered = rows
              .filter(r => r.org_id === org_id && (r.updated_at > since1 || (r.updated_at === since2 && r.id > afterId)))
              .sort((a, b) => (a.updated_at - b.updated_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
            return { results: filtered.slice(0, limit) };
          }
          return { results: [] };
        },
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
  return db;
}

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

(async () => {
  console.log('\n── 1. Worker /orgs/:orgId/price-history (D1) ──');
  const workerSrc = read('cloudflare-worker/src/worker.js');
  t('worker.js contains no NUL bytes', !workerSrc.includes('\u0000'));

  const workerMod = await import(pathToFileURL(path.join(DIR, 'cloudflare-worker/src/worker.js')).href);
  const { handleRequest } = workerMod;
  const { jwk, token } = await makeKeyAndJwt('admin@main.wt.local');
  const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  const db = makeFakePhD1();
  const env = { FILES_DB: db, FIREBASE_PROJECT_ID: 'invoice-app-3033a' };
  const authHeaders = {
    Authorization: 'Bearer ' + token,
    Origin: 'https://tauri.localhost',
    'Content-Type': 'application/json',
  };

  // Unauthenticated
  const rUnauth = await handleRequest(new Request('https://worker.test/orgs/main/price-history', { method: 'GET' }), env, { fetcher });
  t('GET /price-history rejects missing token (401)', rUnauth.status === 401);

  // Batch > 200 rejected
  const tooBig = Array.from({ length: 201 }, (_, i) => ({ id: 'id_' + i, productId: 'P1', price: i }));
  const rTooBig = await handleRequest(new Request('https://worker.test/orgs/main/price-history', {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ items: tooBig }),
  }), env, { fetcher });
  t('POST /price-history rejects >200 items (400)', rTooBig.status === 400);

  // Insert 5 rows in one batch (all share exact same updated_at!)
  const batch1 = [
    { id: 'ph_001', productId: 'P1', customerId: 'C1', shippingMethod: 'ส่ง', price: 65, changedAt: '2026-12-25T10:00:00.000Z', changedBy: 'joe', tierQty: 10, tierPrice: 60 },
    { id: 'ph_002', productId: 'P1', customerId: 'C2', shippingMethod: 'รับเอง', price: 62, changedAt: '2026-12-25T11:00:00.000Z', changedBy: 'aing' },
    { id: 'ph_003', productId: 'P2', customerId: 'C1', shippingMethod: '', price: 84, changedAt: '2026-12-26T09:00:00.000Z', changedBy: 'joe', note: 'ปรับราคา' },
    { id: 'ph_004', productId: 'P3', customerId: '', shippingMethod: '', price: 1.3, changedAt: '2026-12-27T08:00:00.000Z' },
    { id: 'ph_005', productId: 'P4', customerId: 'C3', shippingMethod: 'ส่ง', price: 100, changedAt: '2026-12-28T07:00:00.000Z' },
  ];
  const rPost1 = await handleRequest(new Request('https://worker.test/orgs/main/price-history', {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ items: batch1 }),
  }), env, { fetcher });
  const jPost1 = await rPost1.json();
  t('POST /price-history inserts 5 items (200)', rPost1.status === 200 && jPost1.ok && jPost1.accepted === 5 && db.rows.length === 5);

  // Re-posting duplicate IDs is idempotent (INSERT OR IGNORE keeps original updated_at & row count)
  const origTs = db.rows[0].updated_at;
  await new Promise(r => setTimeout(r, 10));
  const rPostDup = await handleRequest(new Request('https://worker.test/orgs/main/price-history', {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ items: [batch1[0], { id: 'ph_006', productId: 'P5', price: 50, changedAt: '2026-12-29T01:00:00.000Z' }] }),
  }), env, { fetcher });
  t('POST /price-history INSERT OR IGNORE deduplicates without bumping updated_at',
    rPostDup.status === 200 && db.rows.length === 6 && db.rows[0].updated_at === origTs);

  // Keyset pagination across tied updated_at timestamps (limit=2 must return all 6 without skipping!)
  let since = 0, afterId = '', pages = 0;
  const collected = [];
  while (pages < 10) {
    pages++;
    const qs = `since=${since}&afterId=${encodeURIComponent(afterId)}&limit=2`;
    const r = await handleRequest(new Request(`https://worker.test/orgs/main/price-history?${qs}`, {
      method: 'GET', headers: authHeaders,
    }), env, { fetcher });
    const j = await r.json();
    collected.push(...j.items);
    since = j.nextSince;
    afterId = j.nextAfterId;
    if (!j.hasMore) break;
  }
  t('GET /price-history keyset pagination returns all 6 rows across tied timestamps without skips',
    collected.length === 6 && pages === 3 && collected.map(x => x.id).join(',') === 'ph_001,ph_002,ph_003,ph_004,ph_005,ph_006',
    `got ${collected.length} in ${pages} pages`);
  t('GET /price-history preserves optional payload fields (tierQty, tierPrice, note)',
    collected[0].tierQty === 10 && collected[0].tierPrice === 60 && collected[2].note === 'ปรับราคา');

  // countOnly=1 & org isolation
  const rCountMain = await handleRequest(new Request('https://worker.test/orgs/main/price-history?countOnly=1', {
    method: 'GET', headers: authHeaders,
  }), env, { fetcher });
  const jCountMain = await rCountMain.json();
  t('GET /price-history?countOnly=1 returns exact count (6)', jCountMain.ok && jCountMain.count === 6);

  const rWrongOrg = await handleRequest(new Request('https://worker.test/orgs/other/price-history?countOnly=1', {
    method: 'GET', headers: authHeaders,
  }), env, { fetcher });
  t('Org isolation: main token rejected on /orgs/other/price-history (403)', rWrongOrg.status === 403);

  console.log('\n── 2. Client price-history-sync.js ──');
  const phSrc = read('price-history-sync.js');
  const lsStore = {};
  const localStorageStub = {
    getItem: k => (Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null),
    setItem: (k, v) => { lsStore[k] = String(v); },
    removeItem: k => { delete lsStore[k]; },
  };
  let localHist = [
    { id: 'local_old_1', productId: 'P1', customerId: 'C1', shippingMethod: '', price: 55, changedAt: '2026-12-01T00:00:00.000Z' },
    { productId: 'P2', customerId: '', shippingMethod: '', price: 70, changedAt: '2026-12-02T00:00:00.000Z' }, // legacy without id
  ];
  const dispatched = [];
  let failNextPost = false;
  const postBatches = [];
  const clientDb = makeFakePhD1();
  const clientEnv = { FILES_DB: clientDb, FIREBASE_PROJECT_ID: 'invoice-app-3033a' };

  const sandbox = {
    window: {
      addEventListener() {},
      dispatchEvent(ev) { dispatched.push(ev); },
      R2: {
        workerUrl: () => 'https://worker.test',
        orgId: () => 'main',
        _getAuthToken: async () => token,
      },
      Sync: { _emitUploadState() {} },
    },
    navigator: { onLine: true },
    localStorage: localStorageStub,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    URLSearchParams,
    DB: {
      K: { PRICE_HISTORY: 'wt_price_history' },
      _cache: {},
      ready: Promise.resolve(),
      getPriceHistory: () => localHist,
      setLocalOnly: (k, v) => { if (k === 'wt_price_history') localHist = v; },
      logError() {},
    },
    fetch: async (url, init) => {
      if (init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        postBatches.push(body.items.length);
        if (failNextPost) {
          failNextPost = false;
          return new Response(JSON.stringify({ error: 'temporary 503' }), { status: 503 });
        }
      }
      return handleRequest(new Request(url, init), clientEnv, { fetcher });
    },
    setTimeout: () => 0,
    clearTimeout() {},
    console,
    Date,
    Set,
    Map,
    Array,
    Object,
    JSON,
    Math,
    Number,
    String,
    Error,
    Promise,
    encodeURIComponent,
  };
  sandbox.window.DB = sandbox.DB;
  vm.runInNewContext(phSrc, sandbox);
  const PHS = sandbox.window.PriceHistorySync;

  // Deterministic _safeId for legacy rows lacking id
  const idA = PHS._safeId(localHist[1]);
  const idB = PHS._safeId({ ...localHist[1] });
  t('_safeId generates stable deterministic ID for legacy rows missing id',
    idA.startsWith('ph_') && idA === idB, idA);

  // One-time seed uploads existing local history into empty D1
  const syncRes1 = await PHS.syncNow();
  t('syncNow() seeds 2 existing local rows into D1 and marks wt_ph_d1_seeded=1',
    syncRes1.ok && syncRes1.seed.seeded === 2 && clientDb.rows.length === 2 && lsStore.wt_ph_d1_seeded === '1');

  // Subsequent syncNow() does NOT re-seed
  const syncRes2 = await PHS.syncNow();
  t('subsequent syncNow() skips seeding when wt_ph_d1_seeded=1',
    syncRes2.ok && syncRes2.seed.alreadySeeded === true && syncRes2.seed.seeded === 0);

  // onLocalChange diffs prev→next and queues only newly added rows
  const prevCopy = [...localHist];
  const newRow = { id: 'ph_new_99', productId: 'P9', customerId: 'C9', shippingMethod: 'ส่ง', price: 120, changedAt: '2026-12-29T12:00:00.000Z' };
  localHist = [newRow, ...localHist];
  PHS.onLocalChange(prevCopy, localHist);
  const sum = PHS.pendingSummary();
  t('onLocalChange enqueues only newly added row & pendingSummary reflects it',
    sum && sum.key === 'wt_price_history' && sum.count === 1);

  // Partial failure retains queue + records reason, then retry succeeds
  failNextPost = true;
  const flFail = await PHS.flushPending();
  const sumAfterFail = PHS.pendingSummary();
  t('flushPending retains item with error reason on 503 failure',
    !flFail.ok && sumAfterFail && sumAfterFail.count === 1 && sumAfterFail.reason && sumAfterFail.reason.kind === 'error');

  const flOk = await PHS.flushPending();
  t('flushPending retry commits to D1 and clears queue',
    flOk.ok && flOk.sent === 1 && PHS.pendingSummary() === null && clientDb.rows.length === 3);

  // 200-item chunking test (450 items → 3 POST batches: 200, 200, 50)
  postBatches.length = 0;
  const bulk = Array.from({ length: 450 }, (_, i) => ({
    id: 'bulk_' + i, productId: 'PB', customerId: 'C' + i, price: i, changedAt: '2026-12-29T13:00:00.000Z',
  }));
  PHS.enqueue(bulk);
  const flBulk = await PHS.flushPending();
  t('flushPending chunks 450 items into 200+200+50 batches',
    flBulk.ok && flBulk.sent === 450 && postBatches.join(',') === '200,200,50', postBatches.join(','));

  // Remote row inserted by another PC arrives via pullDelta() and merges newest-first
  await handleRequest(new Request('https://worker.test/orgs/main/price-history', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ items: [{ id: 'from_home_pc', productId: 'P1', customerId: 'C1', price: 99, changedAt: '2026-12-30T09:00:00.000Z', changedBy: 'home' }] }),
  }), clientEnv, { fetcher });
  dispatched.length = 0;
  const pullRes = await PHS.pullDelta();
  t('pullDelta fetches remote PC entry, merges newest-first, dispatches sync:updated',
    pullRes.ok && pullRes.added >= 1 && localHist[0].id === 'from_home_pc' &&
    dispatched.some(e => e.type === 'sync:updated' && e.detail.key === 'wt_price_history'));

  console.log('\n── 3. sync.js Queue Head-of-Line Fix & Legacy Purge ──');
  const syncSrc = read('sync.js');
  t('wt_price_history removed from Sync.DOCUMENTS',
    !/DOCUMENTS:\s*\{[\s\S]*?'wt_price_history'\s*:/m.test(syncSrc.slice(0, 3500)));
  const noSyncMatch = /NO_SYNC:\s*new Set\(\[([\s\S]*?)\]\)/.exec(syncSrc);
  t('wt_price_history added to Sync.NO_SYNC',
    !!(noSyncMatch && noSyncMatch[1].includes("'wt_price_history'")));

  // Extract real queue methods from sync.js and run them!
  const methodsCode = [
    sliceMethod(syncSrc, '  _getQueue() {'),
    sliceMethod(syncSrc, '  _removeFromQueue(key) {'),
    sliceMethod(syncSrc, '  _isPermanentWriteError(e) {'),
    sliceMethod(syncSrc, '  _reasonFromError(e) {'),
    sliceMethod(syncSrc, '  _noteQueueFailure(key, e) {'),
    sliceMethod(syncSrc, '  async _flushQueueNow() {'),
    sliceMethod(syncSrc, '  async _flushQueue() {'),
  ].join(',\n');

  function makeSyncEnv(initialQueue, writeImpl) {
    const store = { wt_sync_pending: JSON.stringify(initialQueue) };
    const ls = {
      getItem: k => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; },
    };
    const handedOff = [];
    const written = [];
    const badges = [];
    const S = vm.runInNewContext(`({ ${methodsCode} })`, {
      localStorage: ls,
      window: { PriceHistorySync: { enqueue: v => handedOff.push(...v) } },
      PriceHistorySync: { enqueue: v => handedOff.push(...v) },
      DB: { logError() {} },
      console: { log() {}, warn() {} },
      Date, String, RegExp, Array, Object, JSON,
    });
    Object.assign(S, {
      _pendingLsKey: 'wt_sync_pending',
      NO_SYNC: new Set(['wt_activity', 'wt_logins', 'wt_errors', 'wt_write_stats', 'wt_notifications', 'wt_price_history']),
      ready: true,
      _online: true,
      _extraPending: () => [],
      _badge: b => badges.push(b),
      _emitUploadState() {},
      _lsWrite() {},
      async _writeKey(key, val) {
        if (writeImpl) return await writeImpl(key, val, written);
        written.push(key);
      },
    });
    return { S, store, handedOff, written, badges };
  }

  // Case A: Legacy wt_price_history stuck at head of wt_sync_pending → purged + handed off, wt_invoices behind it flushes!
  const envA = makeSyncEnv([
    { key: 'wt_price_history', val: [{ id: 'stuck_1', price: 10 }, { id: 'stuck_2', price: 20 }] },
    { key: 'wt_invoices', val: [{ id: 'inv_1' }] },
  ]);
  await envA.S._flushQueue();
  t('_flushQueue purges legacy wt_price_history, hands off to PriceHistorySync, and flushes wt_invoices',
    envA.handedOff.length === 2 && envA.written.join(',') === 'wt_invoices' && !envA.store.wt_sync_pending && envA.badges.includes('online'));

  // Case B: Permanent invalid-argument (>1 MiB) on key #1 does NOT block key #2!
  const envB = makeSyncEnv(
    [
      { key: 'wt_versions', val: ['huge'] },
      { key: 'wt_payments', val: [{ id: 'pay_1' }] },
    ],
    async (key, val, written) => {
      if (key === 'wt_versions') {
        const err = new Error("Document cannot be written because its size (1,062,101 bytes) exceeds the maximum allowed size of 1,048,576 bytes.");
        err.code = 'invalid-argument';
        throw err;
      }
      written.push(key);
    }
  );
  await envB.S._flushQueue();
  const remB = envB.S._getQueue();
  t('_flushQueue skips permanent invalid-argument error so wt_payments behind it still flushes',
    envB.written.join(',') === 'wt_payments' && remB.length === 1 && remB[0].key === 'wt_versions' && remB[0].attempts === 1);

  // Case C: Transient error on key #2 removes already-succeeded key #1 so key #1 is never re-written
  const envC = makeSyncEnv(
    [
      { key: 'wt_invoices', val: [{ id: 'inv_2' }] },
      { key: 'wt_payments', val: [{ id: 'pay_2' }] },
    ],
    async (key, val, written) => {
      if (key === 'wt_payments') {
        const err = new Error('Quota exceeded');
        err.code = 'resource-exhausted';
        throw err;
      }
      written.push(key);
    }
  );
  await envC.S._flushQueue();
  const remC = envC.S._getQueue();
  t('_flushQueue removes succeeded wt_invoices even when wt_payments hits transient quota error',
    envC.written.join(',') === 'wt_invoices' && remC.length === 1 && remC[0].key === 'wt_payments');

  // Case D: _flushQueueNow also purges wt_price_history and flushes remaining keys
  const envD = makeSyncEnv([
    { key: 'wt_price_history', val: [{ id: 'stuck_pre', price: 33 }] },
    { key: 'wt_settings', val: { a: 1 } },
  ]);
  await envD.S._flushQueueNow();
  t('_flushQueueNow purges legacy wt_price_history and flushes wt_settings',
    envD.handedOff.length === 1 && envD.written.join(',') === 'wt_settings' && !envD.store.wt_sync_pending);

  console.log('\n── 4. App Wiring & Schema Guards ──');
  const dbSrc = read('db.js');
  const navSrc = read('nav.js');
  const swSrc = read('sw.js');
  const bumpSrc = read('scripts/bump-version.js');
  const schemaSrc = read('cloudflare-worker/schema.sql');

  t('db.js hooks PriceHistorySync.onLocalChange in DB._set',
    dbSrc.includes('this.K.PRICE_HISTORY && window.PriceHistorySync'));
  t('db.js Tauri _keep whitelists wt_ph_d1_pending, wt_ph_d1_cursor, wt_ph_d1_seeded',
    dbSrc.includes("'wt_ph_d1_pending'") && dbSrc.includes("'wt_ph_d1_cursor'") && dbSrc.includes("'wt_ph_d1_seeded'"));
  t('nav.js loads ./price-history-sync.js', navSrc.includes("'./price-history-sync.js'"));
  t('sw.js marks /price-history-sync.js as Network-First', swSrc.includes("'/price-history-sync.js'"));
  t('scripts/bump-version.js includes price-history-sync.js in BUST_FILES', bumpSrc.includes("'price-history-sync.js'"));
  t('cloudflare-worker/schema.sql defines price_history table + indexes',
    schemaSrc.includes('CREATE TABLE IF NOT EXISTS price_history') &&
    schemaSrc.includes('idx_ph_org_updated') && schemaSrc.includes('idx_ph_org_changed'));

  console.log(`\nResult: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
