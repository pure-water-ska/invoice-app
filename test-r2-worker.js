// test-r2-worker.js — Phase 2: Cloudflare R2 + D1 Worker gateway tests
//
// Exercises the REAL cloudflare-worker/src/worker.js with real Web Crypto RS256
// JWT signing + verification and in-memory R2 & D1 stubs:
//   • Health check + CORS (GitHub Pages, Tauri https://tauri.localhost)
//   • Firebase Auth ID token verification (alg, aud, iss, exp, domain, RS256 sig)
//   • Multi-org isolation (main can test on `test`; foreign org cannot touch `main`)
//   • PUT / GET / 304 ETag / ?download=1 / DELETE / manifest / stats lifecycle
//   • Path traversal & invalid kind rejection
//   • tauri-copy-dist.js excludes cloudflare-worker/
//
// Run: node test-r2-worker.js

const fs = require('fs');
const path = require('path');
const { webcrypto } = require('crypto');

if (!globalThis.crypto) globalThis.crypto = webcrypto;

let pass = 0, fail = 0;
const t = (name, cond, shown) => {
  if (cond) { pass++; console.log('  PASS  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
  else { fail++; console.log('  FAIL  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
};
const section = s => console.log('\n' + s);

function b64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signJwt(privateKey, header, payload) {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const data = new TextEncoder().encode(`${h}.${p}`);
  const sig = await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data);
  return `${h}.${p}.${b64url(sig)}`;
}

// Lightweight in-memory R2 + D1 stubs implementing the exact queries worker.js runs
function makeEnv() {
  const r2 = new Map();
  const rows = new Map(); // key: `${org_id}|${id}`

  const FILES_BUCKET = {
    async put(key, body, opts) {
      const bytes = new Uint8Array(body);
      r2.set(key, { bytes, opts });
    },
    async get(key) {
      const entry = r2.get(key);
      if (!entry) return null;
      return {
        body: entry.bytes,
        size: entry.bytes.byteLength,
        httpMetadata: entry.opts?.httpMetadata || {},
      };
    },
    async delete(key) { r2.delete(key); },
    _map: r2,
  };

  const FILES_DB = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (/INSERT INTO files/i.test(sql)) {
                const [id, org_id, r2_key, kind, invoice_number, filename, mime, size, sha256, uploaded_by, created_at, updated_at] = args;
                const k = `${org_id}|${id}`;
                const prev = rows.get(k);
                rows.set(k, {
                  id, org_id, r2_key, kind, invoice_number, filename, mime, size, sha256, uploaded_by,
                  created_at: prev ? prev.created_at : created_at,
                  updated_at,
                  deleted_at: null,
                });
                return { success: true };
              }
              if (/UPDATE files SET deleted_at/i.test(sql)) {
                const [deleted_at, updated_at, org_id, id] = args;
                const row = rows.get(`${org_id}|${id}`);
                if (row) { row.deleted_at = deleted_at; row.updated_at = updated_at; }
                return { success: true };
              }
              throw new Error('Unhandled SQL run: ' + sql);
            },
            async first() {
              if (/WHERE org_id = \? AND id = \?/i.test(sql)) {
                const [org_id, id] = args;
                return rows.get(`${org_id}|${id}`) || null;
              }
              throw new Error('Unhandled SQL first: ' + sql);
            },
            async all() {
              if (/GROUP BY kind/i.test(sql)) {
                const [org_id] = args;
                const agg = new Map();
                for (const r of rows.values()) {
                  if (r.org_id !== org_id || r.deleted_at != null) continue;
                  const cur = agg.get(r.kind) || { kind: r.kind, count: 0, bytes: 0 };
                  cur.count++; cur.bytes += r.size;
                  agg.set(r.kind, cur);
                }
                return { results: [...agg.values()] };
              }
              if (/FROM files\s+WHERE/i.test(sql)) {
                const org_id = args[0];
                const since = args[1];
                const excludeDel = /deleted_at IS NULL/i.test(sql);
                const hasKind = /kind = \?/i.test(sql);
                const kind = hasKind ? args[2] : null;
                const limit = args[args.length - 1];
                const matched = [...rows.values()]
                  .filter(r => r.org_id === org_id && r.updated_at > since)
                  .filter(r => !excludeDel || r.deleted_at == null)
                  .filter(r => !kind || r.kind === kind)
                  .sort((a, b) => (a.updated_at - b.updated_at) || a.id.localeCompare(b.id))
                  .slice(0, limit);
                return { results: matched };
              }
              throw new Error('Unhandled SQL all: ' + sql);
            }
          };
        }
      };
    },
    _rows: rows,
  };

  return { FIREBASE_PROJECT_ID: 'invoice-app-3033a', FILES_BUCKET, FILES_DB };
}

(async () => {
  const worker = await import('./cloudflare-worker/src/worker.js');
  const { handleRequest, isOrgAuthorized } = worker;

  // Generate real RS256 keypair for signing test Firebase ID tokens
  const kp = await webcrypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await webcrypto.subtle.exportKey('jwk', kp.publicKey);
  pubJwk.kid = 'test-kid-1';
  const opts = { getJwk: async (kid) => (kid === 'test-kid-1' ? pubJwk : null) };

  const nowSec = Math.floor(Date.now() / 1000);
  const makeToken = (overrides = {}) => signJwt(
    kp.privateKey,
    { alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' },
    {
      aud: 'invoice-app-3033a',
      iss: 'https://securetoken.google.com/invoice-app-3033a',
      sub: 'uid-admin-1',
      email: 'team@main.wt.local',
      iat: nowSec - 10,
      exp: nowSec + 3600,
      ...overrides,
    }
  );

  const env = makeEnv();

  section('1. Health check, CORS, and static packaging guards');
  {
    const h = await handleRequest(new Request('https://wt-invoice-files.pure-water-ska.workers.dev/health'), env, opts);
    const body = await h.json();
    t('GET /health returns 200 ok', h.status === 200 && body.ok === true, body);

    const pre = await handleRequest(new Request('https://wt-invoice-files.pure-water-ska.workers.dev/orgs/test/files/a', {
      method: 'OPTIONS',
      headers: { Origin: 'https://tauri.localhost' },
    }), env, opts);
    t('OPTIONS returns 204 with Tauri CORS origin',
      pre.status === 204 && pre.headers.get('Access-Control-Allow-Origin') === 'https://tauri.localhost');

    const copyDist = fs.readFileSync(path.join(__dirname, 'scripts/tauri-copy-dist.js'), 'utf8');
    t('tauri-copy-dist.js skips cloudflare-worker/', copyDist.includes("'cloudflare-worker'"));
  }

  section('2. Firebase Auth RS256 verification & org isolation');
  {
    const noAuth = await handleRequest(new Request('https://x/orgs/test/stats'), env, opts);
    t('rejects missing Authorization header (401)', noAuth.status === 401);

    const badAud = await makeToken({ aud: 'other-project' });
    const rAud = await handleRequest(new Request('https://x/orgs/test/stats', { headers: { Authorization: `Bearer ${badAud}` } }), env, opts);
    t('rejects wrong Firebase project audience (401)', rAud.status === 401);

    const expired = await makeToken({ exp: nowSec - 60 });
    const rExp = await handleRequest(new Request('https://x/orgs/test/stats', { headers: { Authorization: `Bearer ${expired}` } }), env, opts);
    t('rejects expired JWT (401)', rExp.status === 401);

    const gmail = await makeToken({ email: 'someone@gmail.com' });
    const rGmail = await handleRequest(new Request('https://x/orgs/test/stats', { headers: { Authorization: `Bearer ${gmail}` } }), env, opts);
    t('rejects non-*.wt.local email domain (401)', rGmail.status === 401);

    const validTok = await makeToken();
    const tampered = validTok.slice(0, -4) + 'AAAA';
    const rTamp = await handleRequest(new Request('https://x/orgs/test/stats', { headers: { Authorization: `Bearer ${tampered}` } }), env, opts);
    t('rejects tampered signature (401)', rTamp.status === 401);

    t('main token allowed on main and test, denied on other',
      isOrgAuthorized('main', 'main') && isOrgAuthorized('main', 'test') && !isOrgAuthorized('main', 'other'));
    t('other token allowed on other only, denied on main and test',
      isOrgAuthorized('other', 'other') && !isOrgAuthorized('other', 'main') && !isOrgAuthorized('other', 'test'));

    const otherTok = await makeToken({ email: 'u@other.wt.local' });
    const rCross = await handleRequest(new Request('https://x/orgs/main/stats', { headers: { Authorization: `Bearer ${otherTok}` } }), env, opts);
    t('cross-org access returns 403', rCross.status === 403);
  }

  section('3. Full PUT → GET → 304 → download → manifest → stats → DELETE lifecycle');
  {
    const tok = await makeToken();
    const authHdr = { Authorization: `Bearer ${tok}` };

    // Reject invalid kind
    const rKind = await handleRequest(new Request('https://x/orgs/test/files/f1', {
      method: 'PUT',
      headers: { ...authHdr, 'Content-Type': 'image/jpeg', 'X-File-Kind': 'malware' },
      body: new Uint8Array([1, 2, 3]),
    }), env, opts);
    t('rejects invalid file kind (400)', rKind.status === 400);

    // PUT image
    const payload = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5]);
    const rPut = await handleRequest(new Request('https://x/orgs/test/files/slip_001', {
      method: 'PUT',
      headers: {
        ...authHdr,
        'Content-Type': 'image/jpeg',
        'X-File-Kind': 'image',
        'X-Invoice-Number': '241269-001',
        'X-File-Name': 'slip_001.jpg',
      },
      body: payload,
    }), env, opts);
    const putJson = await rPut.json();
    t('PUT stores object in R2 under orgs/test/image/slip_001.jpg and indexes in D1',
      rPut.status === 200 && putJson.ok === true && putJson.r2Key === 'orgs/test/image/slip_001.jpg' && putJson.size === payload.byteLength && putJson.sha256.length === 64,
      { r2Key: putJson.r2Key, size: putJson.size });

    // GET image
    const rGet = await handleRequest(new Request('https://x/orgs/test/files/slip_001', { headers: authHdr }), env, opts);
    const gotBytes = new Uint8Array(await rGet.arrayBuffer());
    const etag = rGet.headers.get('ETag');
    t('GET streams exact bytes back with ETag and Content-Type',
      rGet.status === 200 && rGet.headers.get('Content-Type') === 'image/jpeg' && gotBytes.length === payload.length && gotBytes[0] === 0xFF && !!etag);

    // 304 Not Modified
    const r304 = await handleRequest(new Request('https://x/orgs/test/files/slip_001', {
      headers: { ...authHdr, 'If-None-Match': etag },
    }), env, opts);
    t('GET with matching If-None-Match returns 304', r304.status === 304);

    // ?download=1
    const rDl = await handleRequest(new Request('https://x/orgs/test/files/slip_001?download=1', { headers: authHdr }), env, opts);
    t('GET ?download=1 sets Content-Disposition attachment',
      rDl.status === 200 && /attachment; filename="slip_001\.jpg"/.test(rDl.headers.get('Content-Disposition') || ''));

    // Manifest
    const rMan = await handleRequest(new Request('https://x/orgs/test/manifest?since=0', { headers: authHdr }), env, opts);
    const man = await rMan.json();
    t('GET /manifest?since=0 lists uploaded file',
      rMan.status === 200 && man.count === 1 && man.files[0].id === 'slip_001' && man.files[0].invoice_number === '241269-001');

    const rMan2 = await handleRequest(new Request(`https://x/orgs/test/manifest?since=${man.nextSince}`, { headers: authHdr }), env, opts);
    const man2 = await rMan2.json();
    t('GET /manifest?since=<nextSince> returns 0 new files', man2.count === 0);

    // Stats
    const rStats = await handleRequest(new Request('https://x/orgs/test/stats', { headers: authHdr }), env, opts);
    const stats = await rStats.json();
    t('GET /stats reports accurate totalCount and byKind',
      stats.totalCount === 1 && stats.totalBytes === payload.byteLength && stats.byKind.image.count === 1, stats);

    // Main org cannot see test file
    const rMainStats = await handleRequest(new Request('https://x/orgs/main/stats', { headers: authHdr }), env, opts);
    const mainStats = await rMainStats.json();
    t('orgs/main stays completely isolated from orgs/test', mainStats.totalCount === 0);

    // DELETE
    const rDel = await handleRequest(new Request('https://x/orgs/test/files/slip_001', { method: 'DELETE', headers: authHdr }), env, opts);
    const delJson = await rDel.json();
    t('DELETE removes R2 object and soft-deletes in D1',
      rDel.status === 200 && delJson.deleted === true && !env.FILES_BUCKET._map.has('orgs/test/image/slip_001.jpg'));

    const rAfterDel = await handleRequest(new Request('https://x/orgs/test/files/slip_001', { headers: authHdr }), env, opts);
    t('GET after DELETE returns 404', rAfterDel.status === 404);

    const rManDel = await handleRequest(new Request('https://x/orgs/test/manifest?since=0&includeDeleted=1', { headers: authHdr }), env, opts);
    const manDel = await rManDel.json();
    t('manifest?includeDeleted=1 exposes soft-delete tombstone for PC Mirror',
      manDel.count === 1 && manDel.files[0].deleted_at != null);
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
