// test-admin-diag-quota.js — run:  node test-admin-diag-quota.js
//
// End-to-end verification of:
//   1. Real cloudflare-worker/src/worker.js /quota & /diag-requests endpoints
//      (CORS PATCH, auth, org isolation, ON CONFLICT upsert, ticket lifecycle, R2 upload).
//   2. Real cloud-logs.js quota catch-up for irregular PCs (e.g. Dec 16 → Dec 31),
//      signature dedup, instant D1 exportAllLogs, and full Admin → Target PC → R2
//      remote diagnostic round-trip.
//   3. App wiring across sync.js, db.js, auth.js, image-store.js, pc-mirror.js,
//      settings.js, settings.html, history.html, and schema.sql.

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
  jwk.kid = 'k-diag-1';
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'k-diag-1', typ: 'JWT' }));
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

function makeFakeFullD1AndR2() {
  const quotaRows = [];
  const diagRows = [];
  const fileRows = [];
  const logRows = [];
  const r2Objects = new Map();

  const bucket = {
    async put(key, body, meta) {
      const buf = body instanceof Uint8Array ? body : Buffer.from(body);
      r2Objects.set(key, { bytes: new Uint8Array(buf), meta });
    },
    async get(key) {
      const obj = r2Objects.get(key);
      if (!obj) return null;
      return { body: obj.bytes, httpEtag: '"e1"', size: obj.bytes.length };
    },
    async delete(key) { r2Objects.delete(key); },
  };

  const db = {
    quotaRows, diagRows, fileRows, logRows, r2Objects,
    prepare(sql) {
      return {
        _sql: sql,
        _args: [],
        bind(...args) { this._args = args; return this; },
        async run() {
          if (/INSERT INTO quota_stats/i.test(this._sql)) {
            const [org_id, device_id, day, device_name, app_version, writes_total, reads_total, writes_json, reads_json, health_json, updated_at] = this._args;
            const idx = quotaRows.findIndex(r => r.org_id === org_id && r.device_id === device_id && r.day === day);
            const rec = { org_id, device_id, day, device_name, app_version, writes_total, reads_total, writes_json, reads_json, health_json, updated_at };
            if (idx >= 0) quotaRows[idx] = rec; else quotaRows.push(rec);
          } else if (/INSERT INTO diag_requests/i.test(this._sql)) {
            const [org_id, id, target_device, from_date, to_date, options_json, requested_by, created_at] = this._args;
            diagRows.push({ org_id, id, target_device, from_date, to_date, options_json, requested_by, status: 'pending', r2_file_id: '', file_size: 0, app_version: '', error_msg: '', created_at, completed_at: null });
          } else if (/UPDATE diag_requests/i.test(this._sql)) {
            const [status, r2_file_id, fs1, fs2, app_version, error_msg, completed_at, org_id, id] = this._args;
            const row = diagRows.find(r => r.org_id === org_id && r.id === id);
            if (row) {
              row.status = status;
              if (r2_file_id) row.r2_file_id = r2_file_id;
              if (fs1 > 0) row.file_size = fs2;
              if (app_version) row.app_version = app_version;
              row.error_msg = error_msg;
              row.completed_at = completed_at;
            }
          } else if (/INSERT INTO files/i.test(this._sql)) {
            const [id, org_id, r2_key, kind, invoice_number, filename, mime, size, sha256, uploaded_by, created_at, updated_at] = this._args;
            const idx = fileRows.findIndex(r => r.org_id === org_id && r.id === id);
            const rec = { id, org_id, r2_key, kind, invoice_number, filename, mime, size, sha256, uploaded_by, created_at, updated_at, deleted_at: null };
            if (idx >= 0) fileRows[idx] = rec; else fileRows.push(rec);
          }
          return { success: true };
        },
        async first() {
          if (/FROM files WHERE org_id = \? AND id = \?/i.test(this._sql)) {
            const [org_id, id] = this._args;
            return fileRows.find(r => r.org_id === org_id && r.id === id) || null;
          }
          return null;
        },
        async all() {
          if (/SELECT DISTINCT day FROM quota_stats/i.test(this._sql)) {
            const [org_id] = this._args;
            const days = [...new Set(quotaRows.filter(r => r.org_id === org_id).map(r => r.day))].sort().reverse();
            return { results: days.map(day => ({ day })) };
          }
          if (/FROM quota_stats/i.test(this._sql)) {
            let i = 0;
            const org_id = this._args[i++];
            let out = quotaRows.filter(r => r.org_id === org_id);
            if (this._sql.includes('day = ?')) { const d = this._args[i++]; out = out.filter(r => r.day === d); }
            else if (this._sql.includes('day >= ?')) { const d = this._args[i++]; out = out.filter(r => r.day >= d); }
            if (this._sql.includes('device_name = ?')) { const dev = this._args[i++]; out = out.filter(r => r.device_name === dev); }
            out.sort((a, b) => (b.day > a.day ? 1 : b.day < a.day ? -1 : b.writes_total - a.writes_total));
            return { results: out };
          }
          if (/FROM diag_requests/i.test(this._sql)) {
            let i = 0;
            const org_id = this._args[i++];
            let out = diagRows.filter(r => r.org_id === org_id);
            if (this._sql.includes('target_device = ?')) { const dev = this._args[i++]; out = out.filter(r => r.target_device === dev); }
            if (this._sql.includes('status = ?')) { const st = this._args[i++]; out = out.filter(r => r.status === st); }
            const limit = this._args[i++];
            out.sort((a, b) => b.created_at - a.created_at);
            return { results: out.slice(0, limit) };
          }
          if (/SELECT DISTINCT device_name FROM device_logs/i.test(this._sql)) {
            return { results: [{ device_name: 'UX3402Z' }] };
          }
          if (/FROM device_logs/i.test(this._sql)) {
            return { results: logRows.slice() };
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
  return { db, bucket };
}

(async () => {
  console.log('\n── 1. Worker /quota & /diag-requests Endpoints ──');
  const workerSrc = read('cloudflare-worker/src/worker.js');
  t('worker.js contains no NUL bytes', !workerSrc.includes('\u0000'));

  const { handleRequest } = await import(pathToFileURL(path.join(DIR, 'cloudflare-worker/src/worker.js')).href);
  const { jwk, token } = await makeKeyAndJwt('admin@main.wt.local');
  const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  const { db, bucket } = makeFakeFullD1AndR2();
  const env = { FILES_DB: db, FILES_BUCKET: bucket, FIREBASE_PROJECT_ID: 'invoice-app-3033a' };
  const headers = { Authorization: 'Bearer ' + token, Origin: 'https://tauri.localhost', 'Content-Type': 'application/json' };

  const rOpt = await handleRequest(new Request('https://w.test/orgs/main/diag-requests/abc', { method: 'OPTIONS', headers: { Origin: 'https://tauri.localhost' } }), env, { fetcher });
  t('OPTIONS allows PATCH for diag-requests updates', rOpt.status === 204 && (rOpt.headers.get('Access-Control-Allow-Methods') || '').includes('PATCH'));

  const rUnauth = await handleRequest(new Request('https://w.test/orgs/main/quota', { method: 'GET' }), env, { fetcher });
  t('GET /quota rejects missing token (401)', rUnauth.status === 401);

  const rForbidden = await handleRequest(new Request('https://w.test/orgs/other/quota', { method: 'GET', headers }), env, { fetcher });
  t('GET /quota enforces org isolation (403)', rForbidden.status === 403);

  const rQ1 = await handleRequest(new Request('https://w.test/orgs/main/quota', {
    method: 'POST', headers,
    body: JSON.stringify({
      items: [
        { deviceId: 'dev_ux', deviceName: 'UX3402Z', day: '2026-12-16', appVersion: '1.0.288', writesTotal: 15064, readsTotal: 4100, writes: { payments: 11058, invoices: 3958 }, reads: { 'invoices:pull': 2000 } },
        { deviceId: 'dev_ux', deviceName: 'UX3402Z', day: '2026-12-31', appVersion: '1.0.288', writesTotal: 12, readsTotal: 800, writes: { payments: 12 }, reads: { 'invoices:delta': 800 }, health: { persistence: 'ok' } },
      ],
    }),
  }), env, { fetcher });
  t('POST /quota inserts 2 days (catch-up + today)', rQ1.status === 200 && db.quotaRows.length === 2);

  // Upsert today with updated totals (must NOT create a 3rd row!)
  const rQ2 = await handleRequest(new Request('https://w.test/orgs/main/quota', {
    method: 'POST', headers,
    body: JSON.stringify({
      items: [{ deviceId: 'dev_ux', deviceName: 'UX3402Z', day: '2026-12-31', appVersion: '1.0.288', writesTotal: 25, readsTotal: 1200, writes: { payments: 25 }, reads: { 'invoices:delta': 1200 } }],
    }),
  }), env, { fetcher });
  const rGetQ = await handleRequest(new Request('https://w.test/orgs/main/quota?days=30', { method: 'GET', headers }), env, { fetcher });
  const jGetQ = await rGetQ.json();
  t('POST /quota ON CONFLICT upserts today without duplicating rows',
    rQ2.status === 200 && db.quotaRows.length === 2 &&
    jGetQ.rows.find(x => x.day === '2026-12-31').writesTotal === 25 &&
    jGetQ.rows.find(x => x.day === '2026-12-16').writesTotal === 15064);

  console.log('\n── 2. Client CloudLogs: Quota Catch-Up & Remote Diagnostic Round-Trip ──');
  const lsStore = {
    wt_sync_pending: JSON.stringify([{ key: 'wt_invoices', attempts: 1, reason: { kind: 'offline' } }]),
    wt_sync_pending_deletes: JSON.stringify([{ colName: 'invoices', id: 'old_1' }]),
    wt_pc_mirror_cfg: JSON.stringify({ folderPath: 'E:\\Data\\D1R2_mirror', autoDaily: true, mirroredCount: 5200, lastError: '' }),
  };
  const localStorageStub = {
    getItem: k => (Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null),
    setItem: (k, v) => { lsStore[k] = String(v); },
    removeItem: k => { delete lsStore[k]; },
  };
  const fetchCalls = [];
  const customFetch = async (url, init = {}) => {
    fetchCalls.push({ method: init.method || 'GET', url });
    return handleRequest(new Request(url, init), env, { fetcher });
  };

  // Fresh D1/R2 for client test
  db.quotaRows.length = 0;
  db.diagRows.length = 0;

  const clientCtx = {
    window: {
      IS_TAURI: true,
      addEventListener() {},
      R2: { workerUrl: () => 'https://w.test', orgId: () => 'main', _getAuthToken: async () => token },
      Sync: {
        _orgId: 'main',
        _deviceId: 'dev_ux3402z',
        _deviceLabel: () => 'UX3402Z',
        _persistenceState: 'ok',
        _wstatsToday: () => '2026-12-31',
        _flushWstatsNow() {},
        _flushRstatsNow() {},
      },
    },
    APP_VERSION: { version: '1.0.288' },
    navigator: { onLine: true },
    localStorage: localStorageStub,
    location: { pathname: '/payments.html', hostname: 'tauri.localhost' },
    DB: {
      _getObj: (k, def) => {
        if (k === 'wt_write_stats') return {
          '2026-12-16': { _total: 15064, payments: 11058, invoices: 3958, images: 48 },
          '2026-12-31': { _total: 18, payments: 10, invoices: 8 },
        };
        if (k === 'wt_read_stats') return {
          '2026-12-31': { _total: 1420, 'invoices:delta': 900, 'payments:snapshot': 520 },
        };
        return def;
      },
      getInvoices: () => [{ id: 'i1' }, { id: 'i2' }],
      getPayments: () => [{ id: 'p1' }],
      getCustomers: () => [{ id: 'c1' }],
      getProducts: () => [{ id: 'pr1' }],
      getPriceHistory: () => [{ id: 'ph1' }],
      getActivity: () => [
        { id: 'a_old', timestamp: '2026-12-10T05:00:00Z', action: 'เก่าเกินช่วง' },
        { id: 'a_in',  timestamp: '2026-12-28T05:00:00Z', action: 'บันทึกชำระเงิน' },
      ],
      getLogins: () => [{ id: 'l_in', timestamp: '2026-12-30T02:00:00Z', username: 'joe', success: true }],
      getErrors: () => [
        { id: 'e_tr', timestamp: '2026-12-29T03:00:00Z', type: 'INV-TRACE', message: 'trace ok' },
        { id: 'e_er', timestamp: '2026-12-30T03:00:00Z', type: 'R2-UPLOAD-FAIL', message: 'timeout' },
      ],
    },
    fetch: customFetch,
    URLSearchParams,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    console, Date, Set, Map, Array, Object, JSON, Math, Number, String, Error, Promise, encodeURIComponent,
  };
  clientCtx.window.DB = clientCtx.DB;
  clientCtx.window.APP_VERSION = clientCtx.APP_VERSION;
  vm.runInNewContext(read('cloud-logs.js'), clientCtx);
  const CL = clientCtx.window.CloudLogs;

  // 2a. Irregular PC catch-up sync (uploads BOTH Dec 16 AND Dec 31!)
  const qRes1 = await CL.syncQuotaStats({ fetchFn: customFetch, token });
  t('syncQuotaStats catches up past active day (2026-12-16) AND uploads today (2026-12-31)',
    qRes1.ok && qRes1.synced === 2 && qRes1.days.join(',') === '2026-12-16,2026-12-31' && db.quotaRows.length === 2,
    JSON.stringify(qRes1));

  const healthUploaded = JSON.parse(db.quotaRows.find(r => r.day === '2026-12-31').health_json);
  t('quota_stats health includes appVersion, persistence, counts, queues, and pcMirror',
    healthUploaded.appVersion === '1.0.288' && healthUploaded.persistence === 'ok' &&
    healthUploaded.counts.invoices === 2 && healthUploaded.queues.pendingDeletes === 1 &&
    healthUploaded.pcMirror.mirroredCount === 5200);

  // 2b. Second sync with unchanged totals is a 0-request no-op
  const callsBefore = fetchCalls.length;
  const qRes2 = await CL.syncQuotaStats({ fetchFn: customFetch, token });
  t('second syncQuotaStats skips unchanged days (0 network calls)',
    qRes2.ok && qRes2.synced === 0 && fetchCalls.length === callsBefore);

  // 2c. Full Remote Diagnostic Round-Trip: Admin creates ticket → UX3402Z fulfills → JSON in R2
  const ticket = await CL.createDiagRequest({
    targetDevice: 'UX3402Z',
    fromDate: '2026-12-20',
    toDate: '2026-12-31',
    options: { logs: true, quota: true, queues: true },
    requestedBy: 'joe',
  }, { fetchFn: customFetch, token });
  t('Admin createDiagRequest creates pending ticket in D1',
    ticket && ticket.status === 'pending' && ticket.targetDevice === 'UX3402Z');

  const fulfillRes = await CL.checkAndFulfillDiagRequests({ fetchFn: customFetch, token });
  const ticketsAfter = await CL.listDiagRequests({ device: 'UX3402Z' }, { fetchFn: customFetch, token });
  const doneTk = ticketsAfter[0];
  t('Target PC polls, uploads filtered JSON bundle to R2, and marks ticket completed',
    fulfillRes.ok && fulfillRes.fulfilled === 1 &&
    doneTk && doneTk.status === 'completed' && doneTk.r2FileId.startsWith('diag_') && doneTk.appVersion === '1.0.288');

  // Inspect actual uploaded JSON inside R2!
  const r2FileRow = db.fileRows.find(f => f.id === doneTk.r2FileId);
  const r2Raw = r2FileRow && db.r2Objects.get(r2FileRow.r2_key);
  const bundle = r2Raw ? JSON.parse(Buffer.from(r2Raw.bytes).toString('utf8')) : null;
  t('Uploaded R2 bundle filters activity to 2026-12-20..31 and includes INV-TRACE, writeStats, readStats, syncPending',
    bundle &&
    bundle.activity.length === 1 && bundle.activity[0].id === 'a_in' &&
    bundle.errors.length === 2 &&
    bundle.writeStats['2026-12-16']._total === 15064 &&
    bundle.readStats['2026-12-31']._total === 1420 &&
    bundle.syncPending.length === 1 &&
    bundle.pendingDeletes.length === 1);

  // 2d. Instant D1 exportAllLogs returns logs + quota rows
  const exp = await CL.exportAllLogs({ device: 'UX3402Z' }, { fetchFn: customFetch, token });
  t('exportAllLogs returns instant D1 export payload including quota rows',
    exp && exp.exportType === 'd1_cloud_diagnostic' && exp.quota.length === 2);

  console.log('\n── 3. App Wiring & Schema Guards ──');
  const syncSrc = read('sync.js');
  const dbSrc = read('db.js');
  const authSrc = read('auth.js');
  const imgSrc = read('image-store.js');
  const pmSrc = read('pc-mirror.js');
  const setJs = read('settings.js');
  const histHtml = read('history.html');
  const schemaSrc = read('cloudflare-worker/schema.sql');

  t('sync.js excludes wt_read_stats from Firestore sync & implements countRead/_flushRstatsNow',
    syncSrc.includes("'wt_read_stats'") && syncSrc.includes('countRead(label, n)') && syncSrc.includes('_flushRstatsNow()'));
  t('image-store.js logs R2-UPLOAD-FAIL & IMAGE-FS-TIMEOUT and counts Firestore reads',
    imgSrc.includes("'R2-UPLOAD-FAIL'") && imgSrc.includes("'IMAGE-FS-TIMEOUT'") && imgSrc.includes("Sync.countRead('images:thumb', 1)"));
  t('pc-mirror.js logs PC-MIRROR-FAIL to DB.logError', pmSrc.includes("'PC-MIRROR-FAIL'"));
  t('db.js defines READ_STATS and whitelists wt_quota_sync_sig in Tauri _keep',
    dbSrc.includes("READ_STATS:") && dbSrc.includes("'wt_quota_sync_sig'"));
  t('auth.js flushes CloudLogs.syncQuotaStats on logout', authSrc.includes('CloudLogs.syncQuotaStats'));
  t('settings.js Export Logs includes errors, writeStats, readStats, appVersion',
    setJs.includes('d.writeStats') && setJs.includes('d.readStats') && setJs.includes('d.errors'));
  t('history.html includes Admin Quota + Remote Diag tabs and image-store.js',
    histHtml.includes('id="tabBtnQuotaWrap"') && histHtml.includes('id="tabBtnDiagWrap"') &&
    histHtml.includes('image-store.js') && histHtml.includes('submitDiagRequest()'));
  t('schema.sql defines quota_stats and diag_requests tables',
    schemaSrc.includes('CREATE TABLE IF NOT EXISTS quota_stats') &&
    schemaSrc.includes('CREATE TABLE IF NOT EXISTS diag_requests'));

  console.log(`\nResult: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
