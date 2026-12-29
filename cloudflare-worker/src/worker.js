// cloudflare-worker/src/worker.js — wt-invoice-files
//
// Authenticated media gateway for ระบบใบกำกับสินค้า (wt-invoice):
//   • Stores full-resolution images & PDFs in Cloudflare R2 (`FILES_BUCKET`)
//   • Indexes metadata in Cloudflare D1 (`FILES_DB`) for fast incremental PC Auto-Mirror
//   • Verifies Firebase Auth ID tokens (RS256 via Google's public JWKs) — zero client secrets
//   • Isolates `orgs/main` and `orgs/test` by primary key `(org_id, id)` and R2 key prefix
//
// Endpoints:
//   GET    /health
//   PUT    /orgs/:orgId/files/:id
//   GET    /orgs/:orgId/files/:id[?download=1]
//   DELETE /orgs/:orgId/files/:id
//   GET    /orgs/:orgId/manifest[?since=0&limit=500&includeDeleted=1]
//   GET    /orgs/:orgId/stats
//   POST   /orgs/:orgId/logs
//   GET    /orgs/:orgId/logs[?kind=&device=&user=&from=&to=&q=&limit=100&beforeTs=]
//   POST   /orgs/:orgId/price-history
//   GET    /orgs/:orgId/price-history[?since=0&afterId=&limit=500|?countOnly=1]

const ALLOWED_KINDS = new Set([
  'image',        // payment slips, cheques, signed invoices
  'pdf_page',     // rendered invoice PDF page images
  'pdf',          // full raw PDF documents
  'label',        // bottle label photos (versions.html)
  'return',       // product return photos (returns.html)
  'cap_receipt',  // bottle-cap receipt photos (cap-stock.html)
  'backup',       // optional archived JSON snapshots
]);

const ALLOWED_ORIGINS = new Set([
  'https://pure-water-ska.github.io',
  'https://tauri.localhost',
  'tauri://localhost',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB safety cap per file
const ALLOWED_LOG_KINDS = new Set(['activity', 'login', 'error']);
const MAX_LOG_BATCH = 50;
const MAX_PRICE_HISTORY_BATCH = 200;
const LOG_RETENTION_MS = 180 * 86400 * 1000; // 180 days
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const ORG_RE = /^[a-z0-9-]{1,32}$/;
const ID_RE  = /^[A-Za-z0-9._-]{1,128}$/;

// Module-level read-only cache of Google's public JWKs (shared across requests, never request-scoped).
let _jwksCache = { keys: new Map(), expiresAt: 0 };

// ── Helpers ──────────────────────────────────────────────────────────────────

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = ALLOWED_ORIGINS.has(origin) ? origin : 'https://pure-water-ska.github.io';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-File-Kind, X-Invoice-Number, X-File-Name, If-None-Match',
    'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Type, X-File-Sha256, X-File-Size, X-File-Kind',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function jsonResponse(request, data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request),
      ...extraHeaders,
    },
  });
}

function base64UrlToUint8Array(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJwtPart(part) {
  const bytes = base64UrlToUint8Array(part);
  return JSON.parse(new TextDecoder().decode(bytes));
}

function toHex(buf) {
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function extFromMime(mime, filename) {
  const lower = String(mime || '').toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('png'))  return '.png';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('pdf'))  return '.pdf';
  if (lower.includes('json')) return '.json';
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(filename || ''));
  return m ? '.' + m[1].toLowerCase() : '';
}

function sanitizeHeaderValue(v, maxLen = 180) {
  if (!v) return '';
  try { v = decodeURIComponent(v); } catch {}
  return String(v).replace(/[\r\n\0]/g, '').trim().slice(0, maxLen);
}

// ── Firebase ID Token Verification (RS256 + Google JWKs) ─────────────────────

async function getGoogleJwk(kid, fetcher = fetch) {
  const now = Date.now();
  if (_jwksCache.expiresAt > now && _jwksCache.keys.has(kid)) {
    return _jwksCache.keys.get(kid);
  }
  const res = await fetcher(JWKS_URL);
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
  const cc = res.headers.get('Cache-Control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cc);
  const ttlSec = maxAgeMatch ? Math.min(Math.max(parseInt(maxAgeMatch[1], 10), 60), 21600) : 3600;
  const body = await res.json();
  const map = new Map();
  for (const jwk of (body.keys || [])) {
    if (jwk.kid) map.set(jwk.kid, jwk);
  }
  _jwksCache = { keys: map, expiresAt: now + ttlSec * 1000 };
  return map.get(kid) || null;
}

export async function verifyFirebaseToken(token, projectId, opts = {}) {
  if (!token || typeof token !== 'string') return { ok: false, error: 'Missing bearer token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, error: 'Malformed JWT' };

  let header, payload;
  try {
    header  = decodeJwtPart(parts[0]);
    payload = decodeJwtPart(parts[1]);
  } catch {
    return { ok: false, error: 'Invalid JWT encoding' };
  }

  if (header.alg !== 'RS256' || !header.kid) {
    return { ok: false, error: 'Unsupported JWT algorithm' };
  }

  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const expectedIss = `https://securetoken.google.com/${projectId}`;

  if (payload.aud !== projectId)     return { ok: false, error: 'Invalid token audience' };
  if (payload.iss !== expectedIss)   return { ok: false, error: 'Invalid token issuer' };
  if (!payload.sub || typeof payload.sub !== 'string') return { ok: false, error: 'Missing subject' };
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return { ok: false, error: 'Token expired' };
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) return { ok: false, error: 'Token issued in future' };

  const email = String(payload.email || '');
  const emailMatch = /^[^@\s]+@([a-z0-9-]+)\.wt\.local$/i.exec(email);
  if (!emailMatch) {
    return { ok: false, error: 'Unauthorized email domain' };
  }

  const jwk = opts.getJwk
    ? await opts.getJwk(header.kid)
    : await getGoogleJwk(header.kid, opts.fetcher || fetch);
  if (!jwk) return { ok: false, error: 'Unknown signing key' };

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlToUint8Array(parts[2]);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signingInput);
  if (!valid) return { ok: false, error: 'Invalid token signature' };

  return {
    ok: true,
    uid: payload.sub,
    email,
    tokenOrg: emailMatch[1].toLowerCase(),
  };
}

// Mirror firestore.rules org isolation, while permitting `*@main.wt.local`
// (the shared team credentials used by `scripts/make-test-build.js`) to access `test`.
export function isOrgAuthorized(tokenOrg, requestedOrg) {
  if (!ORG_RE.test(requestedOrg)) return false;
  if (tokenOrg === requestedOrg) return true;
  if (tokenOrg === 'main' && requestedOrg === 'test') return true;
  return false;
}

// ── Route Handlers ───────────────────────────────────────────────────────────

async function handlePutFile(request, env, auth, orgId, id) {
  const url = new URL(request.url);
  const kind = sanitizeHeaderValue(
    request.headers.get('X-File-Kind') || url.searchParams.get('kind') || 'image',
    32
  ).toLowerCase();
  if (!ALLOWED_KINDS.has(kind)) {
    return jsonResponse(request, { error: 'Invalid file kind', allowed: [...ALLOWED_KINDS] }, 400);
  }

  const contentLenHdr = request.headers.get('Content-Length');
  if (contentLenHdr && parseInt(contentLenHdr, 10) > MAX_UPLOAD_BYTES) {
    return jsonResponse(request, { error: `File exceeds ${MAX_UPLOAD_BYTES} byte limit` }, 413);
  }

  const buf = await request.arrayBuffer();
  if (!buf || buf.byteLength === 0) {
    return jsonResponse(request, { error: 'Empty request body' }, 400);
  }
  if (buf.byteLength > MAX_UPLOAD_BYTES) {
    return jsonResponse(request, { error: `File exceeds ${MAX_UPLOAD_BYTES} byte limit` }, 413);
  }

  const mime = sanitizeHeaderValue(
    request.headers.get('Content-Type') || 'application/octet-stream',
    120
  ).split(';')[0].trim() || 'application/octet-stream';
  const invoiceNumber = sanitizeHeaderValue(
    request.headers.get('X-Invoice-Number') || url.searchParams.get('invoiceNumber') || '',
    64
  );
  const filename = sanitizeHeaderValue(
    request.headers.get('X-File-Name') || url.searchParams.get('filename') || '',
    180
  );

  const sha256 = toHex(await crypto.subtle.digest('SHA-256', buf));
  const ext = extFromMime(mime, filename);
  const r2Key = `orgs/${orgId}/${kind}/${id}${ext}`;
  const now = Date.now();

  await env.FILES_BUCKET.put(r2Key, buf, {
    httpMetadata: { contentType: mime },
    customMetadata: {
      orgId,
      id,
      kind,
      invoiceNumber,
      filename,
      sha256,
      uploadedBy: auth.email,
    },
  });

  await env.FILES_DB.prepare(
    `INSERT INTO files (id, org_id, r2_key, kind, invoice_number, filename, mime, size, sha256, uploaded_by, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(org_id, id) DO UPDATE SET
       r2_key = excluded.r2_key,
       kind = excluded.kind,
       invoice_number = excluded.invoice_number,
       filename = excluded.filename,
       mime = excluded.mime,
       size = excluded.size,
       sha256 = excluded.sha256,
       uploaded_by = excluded.uploaded_by,
       updated_at = excluded.updated_at,
       deleted_at = NULL`
  ).bind(id, orgId, r2Key, kind, invoiceNumber, filename, mime, buf.byteLength, sha256, auth.email, now, now).run();

  return jsonResponse(request, {
    ok: true,
    id,
    orgId,
    r2Key,
    kind,
    invoiceNumber,
    filename,
    mime,
    size: buf.byteLength,
    sha256,
    updatedAt: now,
  }, 200);
}

async function handleGetFile(request, env, orgId, id) {
  const row = await env.FILES_DB.prepare(
    'SELECT id, r2_key, kind, filename, mime, size, sha256, deleted_at FROM files WHERE org_id = ? AND id = ?'
  ).bind(orgId, id).first();

  if (!row || row.deleted_at != null) {
    return jsonResponse(request, { error: 'File not found' }, 404);
  }

  const ifNoneMatch = request.headers.get('If-None-Match');
  const etag = `"${row.sha256 || row.id}"`;
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag, ...corsHeaders(request) } });
  }

  const obj = await env.FILES_BUCKET.get(row.r2_key);
  if (!obj) {
    return jsonResponse(request, { error: 'Object missing in storage' }, 404);
  }

  const headers = new Headers({
    'Content-Type': row.mime || obj.httpMetadata?.contentType || 'application/octet-stream',
    'ETag': etag,
    'Cache-Control': 'private, max-age=86400',
    'X-File-Kind': row.kind || '',
    'X-File-Sha256': row.sha256 || '',
    'X-File-Size': String(row.size || obj.size || 0),
    ...corsHeaders(request),
  });
  if (obj.size != null) headers.set('Content-Length', String(obj.size));

  const url = new URL(request.url);
  if (url.searchParams.get('download') === '1') {
    const dlName = (row.filename || (id + extFromMime(row.mime, ''))).replace(/["\\]/g, '_');
    headers.set('Content-Disposition', `attachment; filename="${dlName}"`);
  }

  return new Response(obj.body, { status: 200, headers });
}

async function handleDeleteFile(request, env, orgId, id) {
  const row = await env.FILES_DB.prepare(
    'SELECT r2_key, deleted_at FROM files WHERE org_id = ? AND id = ?'
  ).bind(orgId, id).first();

  if (!row) {
    return jsonResponse(request, { ok: true, id, deleted: false, reason: 'not-found' }, 200);
  }

  if (row.r2_key) {
    await env.FILES_BUCKET.delete(row.r2_key);
  }

  const now = Date.now();
  await env.FILES_DB.prepare(
    'UPDATE files SET deleted_at = ?, updated_at = ? WHERE org_id = ? AND id = ?'
  ).bind(now, now, orgId, id).run();

  return jsonResponse(request, { ok: true, id, deleted: true, deletedAt: now }, 200);
}

async function handleManifest(request, env, orgId) {
  const url = new URL(request.url);
  const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
  const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get('limit') || '500', 10) || 500));
  const includeDeleted = url.searchParams.get('includeDeleted') === '1';
  const kind = url.searchParams.get('kind') || '';

  const where = ['org_id = ?', 'updated_at > ?'];
  const params = [orgId, since];
  if (!includeDeleted) where.push('deleted_at IS NULL');
  if (kind && ALLOWED_KINDS.has(kind)) {
    where.push('kind = ?');
    params.push(kind);
  }
  params.push(limit + 1);

  const q = await env.FILES_DB.prepare(
    `SELECT id, r2_key, kind, invoice_number, filename, mime, size, sha256, uploaded_by, created_at, updated_at, deleted_at
     FROM files
     WHERE ${where.join(' AND ')}
     ORDER BY updated_at ASC, id ASC
     LIMIT ?`
  ).bind(...params).all();

  const rows = q.results || [];
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextSince = items.length ? items[items.length - 1].updated_at : since;

  return jsonResponse(request, {
    ok: true,
    orgId,
    since,
    nextSince,
    hasMore,
    count: items.length,
    files: items,
  });
}

async function handleStats(request, env, orgId) {
  const q = await env.FILES_DB.prepare(
    `SELECT kind, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
     FROM files
     WHERE org_id = ? AND deleted_at IS NULL
     GROUP BY kind`
  ).bind(orgId).all();

  const byKind = {};
  let totalCount = 0;
  let totalBytes = 0;
  for (const r of (q.results || [])) {
    byKind[r.kind] = { count: Number(r.count || 0), bytes: Number(r.bytes || 0) };
    totalCount += Number(r.count || 0);
    totalBytes += Number(r.bytes || 0);
  }

  return jsonResponse(request, {
    ok: true,
    orgId,
    totalCount,
    totalBytes,
    byKind,
  });
}

// ── Device Logs (Cloudflare D1) ──────────────────────────────────────────────

function clipStr(v, max) {
  if (v == null) return '';
  return String(v).replace(/\u0000/g, '').slice(0, max);
}

async function handlePostLogs(request, env, auth, orgId) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
  }
  const items = Array.isArray(body?.logs) ? body.logs : [];
  if (!items.length) {
    return jsonResponse(request, { ok: true, orgId, accepted: 0 }, 200);
  }
  if (items.length > MAX_LOG_BATCH) {
    return jsonResponse(request, { error: `Batch too large (max ${MAX_LOG_BATCH})` }, 400);
  }

  const now = Date.now();
  const stmtSql =
    `INSERT OR IGNORE INTO device_logs
       (org_id, id, kind, device_id, device_name, user_id, username, action, page, message, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  const stmts = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = clipStr(raw.kind, 20);
    if (!ALLOWED_LOG_KINDS.has(kind)) continue;
    const id = clipStr(raw.id, 80);
    if (!id || !ID_RE.test(id)) continue;

    const deviceId   = clipStr(raw.deviceId || raw.device_id, 80);
    const deviceName = clipStr(raw.deviceName || raw.device_name, 80);
    const userId     = clipStr(raw.userId || raw.user_id, 80);
    const username   = clipStr(raw.username, 80);
    const action     = clipStr(raw.action, 120);
    const page       = clipStr(raw.page, 80);
    const message    = clipStr(raw.message, 600);
    let detailJson   = '{}';
    try {
      const d = raw.detail != null ? raw.detail : raw.detail_json;
      detailJson = typeof d === 'string' ? d.slice(0, 4000) : JSON.stringify(d || {}).slice(0, 4000);
    } catch { detailJson = '{}'; }
    const createdAt = Number.isFinite(Number(raw.createdAt ?? raw.created_at))
      ? Math.max(0, Math.round(Number(raw.createdAt ?? raw.created_at)))
      : now;

    stmts.push(
      env.FILES_DB.prepare(stmtSql).bind(
        orgId, id, kind, deviceId, deviceName, userId, username, action, page, message, detailJson, createdAt
      )
    );
  }

  if (stmts.length) {
    if (typeof env.FILES_DB.batch === 'function') {
      await env.FILES_DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }
  }

  // Opportunistic 180-day retention pruning (~2% of batches, zero cron overhead)
  if (Math.random() < 0.02) {
    try {
      const cutoff = now - LOG_RETENTION_MS;
      await env.FILES_DB.prepare('DELETE FROM device_logs WHERE org_id = ? AND created_at < ?').bind(orgId, cutoff).run();
    } catch {}
  }

  return jsonResponse(request, { ok: true, orgId, accepted: stmts.length, uploadedBy: auth.email }, 200);
}

async function handleGetLogs(request, env, orgId) {
  const url = new URL(request.url);
  const kind     = (url.searchParams.get('kind') || '').trim();
  const device   = (url.searchParams.get('device') || '').trim();
  const user     = (url.searchParams.get('user') || '').trim();
  const q        = (url.searchParams.get('q') || '').trim();
  const fromMs   = parseInt(url.searchParams.get('from') || '0', 10) || 0;
  const toMs     = parseInt(url.searchParams.get('to') || '0', 10) || 0;
  const beforeTs = parseInt(url.searchParams.get('beforeTs') || '0', 10) || 0;
  const limit    = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10) || 100));

  const where = ['org_id = ?'];
  const params = [orgId];

  if (kind && ALLOWED_LOG_KINDS.has(kind)) {
    where.push('kind = ?');
    params.push(kind);
  }
  if (device) {
    where.push('device_name = ?');
    params.push(device);
  }
  if (user) {
    where.push('username = ?');
    params.push(user);
  }
  if (fromMs > 0) {
    where.push('created_at >= ?');
    params.push(fromMs);
  }
  if (toMs > 0) {
    where.push('created_at <= ?');
    params.push(toMs);
  }
  if (beforeTs > 0) {
    where.push('created_at < ?');
    params.push(beforeTs);
  }
  if (q) {
    const like = '%' + q.slice(0, 120) + '%';
    where.push('(username LIKE ? OR device_name LIKE ? OR action LIKE ? OR message LIKE ? OR detail_json LIKE ? OR page LIKE ?)');
    params.push(like, like, like, like, like, like);
  }
  params.push(limit + 1);

  const [rowsRes, devRes] = await Promise.all([
    env.FILES_DB.prepare(
      `SELECT id, kind, device_id, device_name, user_id, username, action, page, message, detail_json, created_at
       FROM device_logs
       WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    ).bind(...params).all(),
    env.FILES_DB.prepare(
      `SELECT DISTINCT device_name FROM device_logs
       WHERE org_id = ? AND device_name != ''
       ORDER BY device_name ASC LIMIT 100`
    ).bind(orgId).all(),
  ]);

  const rows = rowsRes.results || [];
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).map(r => {
    let detail = {};
    try { detail = JSON.parse(r.detail_json || '{}'); } catch { detail = {}; }
    return {
      id: r.id,
      kind: r.kind,
      deviceId: r.device_id || '',
      deviceName: r.device_name || '',
      userId: r.user_id || '',
      username: r.username || '',
      action: r.action || '',
      page: r.page || '',
      message: r.message || '',
      detail,
      createdAt: Number(r.created_at || 0),
    };
  });
  const nextBeforeTs = items.length ? items[items.length - 1].createdAt : 0;
  const devices = (devRes.results || []).map(d => d.device_name).filter(Boolean);

  return jsonResponse(request, {
    ok: true,
    orgId,
    count: items.length,
    hasMore,
    nextBeforeTs,
    devices,
    logs: items,
  }, 200);
}

// ── Price History (Cloudflare D1) ────────────────────────────────────────────

async function handlePostPriceHistory(request, env, auth, orgId) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
  }
  const items = Array.isArray(body?.items) ? body.items : [];
  if (!items.length) {
    return jsonResponse(request, { ok: true, orgId, accepted: 0, serverTime: Date.now() }, 200);
  }
  if (items.length > MAX_PRICE_HISTORY_BATCH) {
    return jsonResponse(request, { error: `Batch too large (max ${MAX_PRICE_HISTORY_BATCH})` }, 400);
  }

  const now = Date.now();
  const stmtSql =
    `INSERT OR IGNORE INTO price_history
       (org_id, id, product_id, customer_id, shipping_method, price, changed_at, payload_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  const stmts = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const id = clipStr(raw.id, 80);
    if (!id || !ID_RE.test(id)) continue;

    const productId      = clipStr(raw.productId ?? raw.product_id, 80);
    const customerId     = clipStr(raw.customerId ?? raw.customer_id, 80);
    const shippingMethod = clipStr(raw.shippingMethod ?? raw.shipping_method, 80);
    const numPrice       = Number(raw.price);
    const price          = Number.isFinite(numPrice) ? numPrice : 0;
    const changedAt      = clipStr(raw.changedAt ?? raw.changed_at, 40);

    const payloadObj = { ...raw, id, productId, customerId, shippingMethod, price, changedAt };
    let payloadJson = '{}';
    try {
      payloadJson = JSON.stringify(payloadObj).slice(0, 4000);
    } catch { payloadJson = '{}'; }

    stmts.push(
      env.FILES_DB.prepare(stmtSql).bind(
        orgId, id, productId, customerId, shippingMethod, price, changedAt, payloadJson, now
      )
    );
  }

  if (stmts.length) {
    if (typeof env.FILES_DB.batch === 'function') {
      await env.FILES_DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }
  }

  return jsonResponse(request, {
    ok: true,
    orgId,
    accepted: stmts.length,
    serverTime: now,
    uploadedBy: auth.email,
  }, 200);
}

async function handleGetPriceHistory(request, env, orgId) {
  const url = new URL(request.url);
  if (url.searchParams.get('countOnly') === '1') {
    const row = await env.FILES_DB.prepare(
      'SELECT COUNT(*) AS count FROM price_history WHERE org_id = ?'
    ).bind(orgId).first();
    return jsonResponse(request, {
      ok: true,
      orgId,
      count: Number(row?.count || 0),
    }, 200);
  }

  const since   = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
  const afterId = clipStr(url.searchParams.get('afterId') || '', 80);
  const limit   = Math.min(1000, Math.max(1, parseInt(url.searchParams.get('limit') || '500', 10) || 500));

  const q = await env.FILES_DB.prepare(
    `SELECT id, product_id, customer_id, shipping_method, price, changed_at, payload_json, updated_at
     FROM price_history
     WHERE org_id = ? AND (updated_at > ? OR (updated_at = ? AND id > ?))
     ORDER BY updated_at ASC, id ASC
     LIMIT ?`
  ).bind(orgId, since, since, afterId, limit + 1).all();

  const rows = q.results || [];
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;

  const items = slice.map(r => {
    let obj = {};
    try { obj = JSON.parse(r.payload_json || '{}'); } catch { obj = {}; }
    if (!obj || typeof obj !== 'object') obj = {};
    return {
      ...obj,
      id: r.id,
      productId: obj.productId ?? r.product_id ?? '',
      customerId: obj.customerId ?? r.customer_id ?? '',
      shippingMethod: obj.shippingMethod ?? r.shipping_method ?? '',
      price: Number.isFinite(Number(obj.price)) ? Number(obj.price) : Number(r.price || 0),
      changedAt: obj.changedAt ?? r.changed_at ?? '',
    };
  });

  const last = slice.length ? slice[slice.length - 1] : null;
  const nextSince   = last ? Number(last.updated_at || since) : since;
  const nextAfterId = last ? String(last.id || '') : afterId;

  return jsonResponse(request, {
    ok: true,
    orgId,
    since,
    nextSince,
    nextAfterId,
    hasMore,
    count: items.length,
    items,
  }, 200);
}

// ── Main Fetch Entrypoint ────────────────────────────────────────────────────

export async function handleRequest(request, env, opts = {}) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'GET' && path === '/health') {
    return jsonResponse(request, { ok: true, service: 'wt-invoice-files', version: '1.0.0' });
  }

  // Match /orgs/:orgId/manifest | /orgs/:orgId/stats | /orgs/:orgId/logs | /orgs/:orgId/price-history | /orgs/:orgId/files/:id
  const orgMatch = /^\/orgs\/([^/]+)\/(manifest|stats|logs|price-history|files\/([^/]+))$/.exec(path);
  if (!orgMatch) {
    return jsonResponse(request, { error: 'Not found' }, 404);
  }

  const orgId = orgMatch[1];
  const resource = orgMatch[2];
  const fileId = orgMatch[3] || '';

  if (!ORG_RE.test(orgId)) {
    return jsonResponse(request, { error: 'Invalid orgId' }, 400);
  }
  if (fileId && !ID_RE.test(fileId)) {
    return jsonResponse(request, { error: 'Invalid file id' }, 400);
  }

  // Verify Firebase Auth ID token
  const authHeader = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!m) {
    return jsonResponse(request, { error: 'Missing Authorization Bearer token' }, 401);
  }

  const projectId = env.FIREBASE_PROJECT_ID || 'invoice-app-3033a';
  const auth = await verifyFirebaseToken(m[1].trim(), projectId, opts);
  if (!auth.ok) {
    return jsonResponse(request, { error: auth.error }, 401);
  }
  if (!isOrgAuthorized(auth.tokenOrg, orgId)) {
    return jsonResponse(request, { error: 'Forbidden for org' }, 403);
  }

  try {
    if (resource === 'manifest' && request.method === 'GET') {
      return await handleManifest(request, env, orgId);
    }
    if (resource === 'stats' && request.method === 'GET') {
      return await handleStats(request, env, orgId);
    }
    if (resource === 'logs') {
      if (request.method === 'POST') return await handlePostLogs(request, env, auth, orgId);
      if (request.method === 'GET')  return await handleGetLogs(request, env, orgId);
    }
    if (resource === 'price-history') {
      if (request.method === 'POST') return await handlePostPriceHistory(request, env, auth, orgId);
      if (request.method === 'GET')  return await handleGetPriceHistory(request, env, orgId);
    }
    if (fileId) {
      if (request.method === 'PUT')    return await handlePutFile(request, env, auth, orgId, fileId);
      if (request.method === 'GET')    return await handleGetFile(request, env, orgId, fileId);
      if (request.method === 'DELETE') return await handleDeleteFile(request, env, orgId, fileId);
    }
    return jsonResponse(request, { error: 'Method not allowed' }, 405);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', path, orgId, error: err?.message || String(err) }));
    return jsonResponse(request, { error: 'Internal server error' }, 500);
  }
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
