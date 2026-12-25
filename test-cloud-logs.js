// test-cloud-logs.js — run:  node test-cloud-logs.js
//
// End-to-end verification of Cloudflare D1 all-device logs:
//   1. Real cloudflare-worker/src/worker.js POST + GET /orgs/:orgId/logs
//      (RS256 Firebase JWT auth, CORS POST, batch cap, idempotency, filters,
//      device list, pagination, org isolation).
//   2. Real cloud-logs.js client queue (enqueue, dedupe, 50-item batching,
//      partial failure retention, query, seedRecentLocal skipping INV-TRACE).
//   3. App wiring guards across db.js, auth.js, nav.js, sw.js, bump-version.js, history.html.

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
  jwk.kid = 'k-logs-1';
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'k-logs-1', typ: 'JWT' }));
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

function makeFakeLogD1() {
  const rows = []; // { org_id, id, kind, device_id, device_name, user_id, username, action, page, message, detail_json, created_at }
  const db = {
    rows,
    prepare(sql) {
      return {
        _sql: sql,
        _args: [],
        bind(...args) { this._args = args; return this; },
        async run() {
          if (/INSERT OR IGNORE INTO device_logs/i.test(this._sql)) {
            const [org_id, id, kind, device_id, device_name, user_id, username, action, page, message, detail_json, created_at] = this._args;
            if (!rows.some(r => r.org_id === org_id && r.id === id)) {
              rows.push({ org_id, id, kind, device_id, device_name, user_id, username, action, page, message, detail_json, created_at });
            }
          } else if (/DELETE FROM device_logs/i.test(this._sql)) {
            const [org_id, cutoff] = this._args;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (rows[i].org_id === org_id && rows[i].created_at < cutoff) rows.splice(i, 1);
            }
          }
          return { success: true };
        },
        async all() {
          if (/SELECT DISTINCT device_name/i.test(this._sql)) {
            const [org_id] = this._args;
            const set = new Set(rows.filter(r => r.org_id === org_id && r.device_name).map(r => r.device_name));
            return { results: [...set].sort().map(device_name => ({ device_name })) };
          }
          if (/FROM device_logs/i.test(this._sql)) {
            let i = 0;
            const org_id = this._args[i++];
            let filtered = rows.filter(r => r.org_id === org_id);
            if (this._sql.includes('kind = ?')) {
              const k = this._args[i++];
              filtered = filtered.filter(r => r.kind === k);
            }
            if (this._sql.includes('device_name = ?')) {
              const d = this._args[i++];
              filtered = filtered.filter(r => r.device_name === d);
            }
            if (this._sql.includes('username = ?')) {
              const u = this._args[i++];
              filtered = filtered.filter(r => r.username === u);
            }
            if (this._sql.includes('created_at >= ?')) {
              const f = this._args[i++];
              filtered = filtered.filter(r => r.created_at >= f);
            }
            if (this._sql.includes('created_at <= ?')) {
              const to = this._args[i++];
              filtered = filtered.filter(r => r.created_at <= to);
            }
            if (this._sql.includes('created_at < ?')) {
              const b = this._args[i++];
              filtered = filtered.filter(r => r.created_at < b);
            }
            if (this._sql.includes('LIKE ?')) {
              const rawLike = this._args[i++];
              i += 5;
              const needle = String(rawLike).replace(/^%|%$/g, '').toLowerCase();
              filtered = filtered.filter(r =>
                [r.username, r.device_name, r.action, r.message, r.detail_json, r.page]
                  .some(v => String(v || '').toLowerCase().includes(needle))
              );
            }
            const limit = this._args[i++];
            filtered.sort((a, b) => (b.created_at - a.created_at) || (a.id < b.id ? 1 : -1));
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

(async () => {
  console.log('1. Worker POST / GET /orgs/:orgId/logs (auth, CORS, batching, filters, org isolation)');
  {
    const mod = await import(pathToFileURL(path.join(DIR, 'cloudflare-worker', 'src', 'worker.js')).href);
    const { jwk, token } = await makeKeyAndJwt('admin@main.wt.local');
    const fakeDb = makeFakeLogD1();
    const env = { FIREBASE_PROJECT_ID: 'invoice-app-3033a', FILES_DB: fakeDb, FILES_BUCKET: {} };
    const opts = { getJwk: async () => jwk };
    const req = (method, urlPath, body, tok = token) => new Request('https://wt-invoice-files.pure-water-ska.workers.dev' + urlPath, {
      method,
      headers: {
        Origin: 'https://tauri.localhost',
        ...(tok ? { Authorization: 'Bearer ' + tok } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    // CORS allows POST
    const optRes = await mod.handleRequest(req('OPTIONS', '/orgs/test/logs', null, null), env, opts);
    t('OPTIONS allows POST in Access-Control-Allow-Methods',
      optRes.status === 204 && optRes.headers.get('Access-Control-Allow-Methods').includes('POST'));

    // Unauthenticated rejected
    const unauth = await mod.handleRequest(req('GET', '/orgs/test/logs', null, null), env, opts);
    t('GET /logs without token returns 401', unauth.status === 401);

    // Oversized batch (>50) rejected
    const tooBig = Array.from({ length: 51 }, (_, i) => ({ id: 'x' + i, kind: 'activity', createdAt: 1000 + i }));
    const bigRes = await mod.handleRequest(req('POST', '/orgs/test/logs', { logs: tooBig }), env, opts);
    t('POST /logs > 50 items returns 400', bigRes.status === 400);

    // Valid multi-device batch + idempotency
    const batch = [
      { id: 'a_1', kind: 'activity', deviceId: 'd1', deviceName: 'PC-หน้าร้าน', userId: 'u1', username: 'somchai', action: 'สร้างใบกำกับ', page: 'invoice-create.html', detail: { invoiceNumber: '251269-001' }, createdAt: 1000 },
      { id: 'l_1', kind: 'login', deviceId: 'd2', deviceName: 'ASUS', userId: 'u2', username: 'nina', action: 'login_ok', message: 'เข้าสู่ระบบสำเร็จ', detail: { success: true }, createdAt: 2000 },
      { id: 'e_1', kind: 'error', deviceId: 'd1', deviceName: 'PC-หน้าร้าน', userId: 'u1', username: 'somchai', action: 'EDIT-DELETE-FAILED', page: 'invoice-create.html', message: 'net blip', detail: { oldIds: ['old1'] }, createdAt: 3000 },
    ];
    const p1 = await mod.handleRequest(req('POST', '/orgs/test/logs', { logs: batch }), env, opts);
    const j1 = await p1.json();
    t('POST /orgs/test/logs accepts 3 logs', p1.status === 200 && j1.ok && j1.accepted === 3);

    // Re-post same IDs → INSERT OR IGNORE keeps exactly 3 rows
    await mod.handleRequest(req('POST', '/orgs/test/logs', { logs: batch }), env, opts);
    t('duplicate log IDs are ignored idempotently', fakeDb.rows.length === 3);

    // Query all logs for orgs/test
    const gAll = await (await mod.handleRequest(req('GET', '/orgs/test/logs?limit=2'), env, opts)).json();
    t('GET /logs returns newest first with hasMore + devices list',
      gAll.count === 2 && gAll.hasMore === true && gAll.logs[0].id === 'e_1' && gAll.devices.join(',') === 'ASUS,PC-หน้าร้าน',
      JSON.stringify({ count: gAll.count, hasMore: gAll.hasMore, devices: gAll.devices }));

    // Pagination with beforeTs
    const gPage2 = await (await mod.handleRequest(req('GET', `/orgs/test/logs?limit=2&beforeTs=${gAll.nextBeforeTs}`), env, opts)).json();
    t('pagination via beforeTs returns remaining oldest row',
      gPage2.count === 1 && gPage2.hasMore === false && gPage2.logs[0].id === 'a_1');

    // Filters: kind + device + q
    const gErr = await (await mod.handleRequest(req('GET', '/orgs/test/logs?kind=error&device=' + encodeURIComponent('PC-หน้าร้าน')), env, opts)).json();
    t('kind=error & device filter narrows to exact error row', gErr.count === 1 && gErr.logs[0].action === 'EDIT-DELETE-FAILED');

    const gSearch = await (await mod.handleRequest(req('GET', '/orgs/test/logs?q=251269-001'), env, opts)).json();
    t('search q matches inside detail_json', gSearch.count === 1 && gSearch.logs[0].id === 'a_1');

    // Org isolation: orgs/main has 0 rows
    const gMain = await (await mod.handleRequest(req('GET', '/orgs/main/logs'), env, opts)).json();
    t('orgs/main stays completely isolated from orgs/test', gMain.count === 0);
  }

  console.log('\n2. Client cloud-logs.js (enqueue, dedupe, 50-item batching, partial fail, seedRecentLocal)');
  {
    const src = read('cloud-logs.js');
    const store = {};
    const postedBatches = [];
    let failSecondBatch = false;
    let callNum = 0;

    const sandbox = {
      window: {
        IS_TAURI: true,
        addEventListener() {},
        Sync: { _orgId: 'test', _deviceId: 'dev1', _deviceLabel: () => 'PC-ทดสอบ' },
      },
      localStorage: {
        getItem: k => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: k => { delete store[k]; },
      },
      navigator: { onLine: true },
      location: { pathname: '/invoices.html', hostname: 'tauri.localhost' },
      DB: {
        getActivity: () => [{ id: 'act1', userId: 'u1', username: 'admin', action: 'สร้างใบกำกับ', details: { invoiceNumber: '001' }, timestamp: '2026-12-25T10:00:00Z' }],
        getLogins: () => [{ id: 'log1', userId: 'u1', username: 'admin', success: true, browser: 'Edge', os: 'Windows', timestamp: '2026-12-25T09:00:00Z' }],
        getErrors: () => [
          { id: 'err1', type: 'INV-TRACE', message: 'noisy trace', timestamp: '2026-12-25T10:01:00Z' },
          { id: 'err2', type: 'SYNC-PUSH-FAIL', message: 'real err', page: 'payments.html', user: 'admin', timestamp: '2026-12-25T10:02:00Z' },
        ],
      },
      setTimeout: () => 1,
      clearTimeout() {},
      URLSearchParams, Date, Math, Array, Object, String, Number, Set, JSON, Promise, Error,
    };
    sandbox.Sync = sandbox.window.Sync;
    vm.runInNewContext(src, sandbox);
    const CL = sandbox.window.CloudLogs;

    // Seed recent local logs (skips INV-TRACE!)
    const seeded = CL.seedRecentLocal(50);
    t('seedRecentLocal enqueues activity, login, and real error (skips INV-TRACE)', seeded === 3 && CL.pendingCount() === 3, { seeded });

    // Duplicate enqueue ignored
    const dup = CL.enqueue('activity', { id: 'act1', action: 'dup' });
    t('duplicate ID enqueue is ignored', dup === false && CL.pendingCount() === 3);

    // Enqueue 55 more items → 58 total → flushes in 2 chunks (50 + 8); fail chunk 2 to prove chunk 1 is removed!
    for (let i = 0; i < 55; i++) CL.enqueue('activity', { id: 'bulk_' + i, action: 'test', username: 'u' });
    t('queue holds 58 items before flush', CL.pendingCount() === 58);

    failSecondBatch = true;
    const mockFetch = async (_url, init) => {
      callNum++;
      const parsed = JSON.parse(init.body);
      if (failSecondBatch && callNum === 2) return { ok: false, status: 503, text: async () => 'temp outage' };
      postedBatches.push(parsed.logs.length);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const r1 = await CL.flush({ fetchFn: mockFetch, token: 'tok-test' });
    t('partial flush commits chunk 1 (50) and retains chunk 2 (8) on failure',
      r1.ok === false && r1.flushed === 50 && r1.remaining === 8 && CL.pendingCount() === 8 && postedBatches[0] === 50,
      r1);

    // Retry finishes remaining 8
    failSecondBatch = false;
    const r2 = await CL.flush({ fetchFn: mockFetch, token: 'tok-test' });
    t('retry flush commits remaining 8 and clears localStorage queue',
      r2.ok === true && r2.flushed === 8 && CL.pendingCount() === 0 && !('wt_cloud_log_queue' in store),
      r2);
  }

  console.log('\n3. App wiring guards');
  {
    const dbSrc = read('db.js');
    t('db.js hooks CloudLogs.enqueue in logActivity, logLogin, and logError (skipping INV-TRACE)',
      dbSrc.includes("CloudLogs.enqueue('activity'") &&
      dbSrc.includes("CloudLogs.enqueue('login'") &&
      dbSrc.includes("type !== 'INV-TRACE'") &&
      dbSrc.includes("CloudLogs.enqueue('error'"));
    t('db.js Tauri _keep preserves wt_cloud_log_queue', dbSrc.includes("'wt_cloud_log_queue'"));
    t('auth.js flushes CloudLogs on logout', read('auth.js').includes('CloudLogs.flush'));
    t('nav.js auto-loads cloud-logs.js', read('nav.js').includes("'./cloud-logs.js'"));
    t('sw.js serves cloud-logs.js Network-First', read('sw.js').includes("endsWith('/cloud-logs.js')"));
    t('bump-version.js includes cloud-logs.js in BUST_FILES', read('scripts/bump-version.js').includes("'cloud-logs.js'"));
    const hist = read('history.html');
    t('history.html has Admin-only All-Devices cloud tab',
      hist.includes('id="tabBtnCloudWrap"') && hist.includes('id="tabCloud"') && hist.includes('loadCloudLogs('));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
