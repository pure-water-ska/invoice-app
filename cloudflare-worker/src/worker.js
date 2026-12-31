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
const MAX_QUOTA_BATCH = 20;
const LOG_RETENTION_MS = 180 * 86400 * 1000; // 180 days
const QUOTA_RETENTION_DAYS = 90;
const ALLOWED_DIAG_STATUS = new Set(['pending', 'completed', 'failed', 'cancelled']);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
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
    'Access-Control-Allow-Methods': 'GET, PUT, POST, PATCH, DELETE, OPTIONS',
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

// ── Per-PC Firestore Quota Stats (Cloudflare D1) ─────────────────────────────

async function handlePostQuota(request, env, auth, orgId) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
  }
  const items = Array.isArray(body?.items) ? body.items : (body && body.day ? [body] : []);
  if (!items.length) {
    return jsonResponse(request, { ok: true, orgId, accepted: 0 }, 200);
  }
  if (items.length > MAX_QUOTA_BATCH) {
    return jsonResponse(request, { error: `Batch too large (max ${MAX_QUOTA_BATCH})` }, 400);
  }

  const now = Date.now();
  const stmtSql =
    `INSERT INTO quota_stats
       (org_id, device_id, day, device_name, app_version, writes_total, reads_total, writes_json, reads_json, health_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id, device_id, day) DO UPDATE SET
       device_name  = excluded.device_name,
       app_version  = excluded.app_version,
       writes_total = excluded.writes_total,
       reads_total  = excluded.reads_total,
       writes_json  = excluded.writes_json,
       reads_json   = excluded.reads_json,
       health_json  = excluded.health_json,
       updated_at   = excluded.updated_at`;

  const stmts = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const deviceId = clipStr(raw.deviceId || raw.device_id, 80);
    const day      = clipStr(raw.day, 10);
    if (!deviceId || !ID_RE.test(deviceId) || !DAY_RE.test(day)) continue;

    const deviceName  = clipStr(raw.deviceName || raw.device_name, 80);
    const appVersion  = clipStr(raw.appVersion || raw.app_version, 40);
    const writesTotal = Math.max(0, Math.round(Number(raw.writesTotal ?? raw.writes_total ?? 0) || 0));
    const readsTotal  = Math.max(0, Math.round(Number(raw.readsTotal  ?? raw.reads_total  ?? 0) || 0));

    let writesJson = '{}';
    let readsJson  = '{}';
    let healthJson = '{}';
    try {
      const w = raw.writes ?? raw.writes_json;
      writesJson = typeof w === 'string' ? w.slice(0, 4000) : JSON.stringify(w || {}).slice(0, 4000);
    } catch {}
    try {
      const r = raw.reads ?? raw.reads_json;
      readsJson = typeof r === 'string' ? r.slice(0, 4000) : JSON.stringify(r || {}).slice(0, 4000);
    } catch {}
    try {
      const h = raw.health ?? raw.health_json;
      healthJson = typeof h === 'string' ? h.slice(0, 4000) : JSON.stringify(h || {}).slice(0, 4000);
    } catch {}

    stmts.push(
      env.FILES_DB.prepare(stmtSql).bind(
        orgId, deviceId, day, deviceName, appVersion, writesTotal, readsTotal, writesJson, readsJson, healthJson, now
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

  // Opportunistic 90-day pruning
  if (Math.random() < 0.02) {
    try {
      const cutoffDay = new Date(now - QUOTA_RETENTION_DAYS * 86400000).toISOString().slice(0, 10);
      await env.FILES_DB.prepare('DELETE FROM quota_stats WHERE org_id = ? AND day < ?').bind(orgId, cutoffDay).run();
    } catch {}
  }

  return jsonResponse(request, { ok: true, orgId, accepted: stmts.length, updatedAt: now, uploadedBy: auth.email }, 200);
}

async function handleGetQuota(request, env, orgId) {
  const url = new URL(request.url);
  const day    = clipStr(url.searchParams.get('day') || '', 10);
  const device = clipStr(url.searchParams.get('device') || '', 80);
  const daysN  = Math.min(90, Math.max(1, parseInt(url.searchParams.get('days') || '14', 10) || 14));

  const where = ['org_id = ?'];
  const params = [orgId];
  if (day && DAY_RE.test(day)) {
    where.push('day = ?');
    params.push(day);
  } else {
    const cutoff = new Date(Date.now() - (daysN + 1) * 86400000).toISOString().slice(0, 10);
    where.push('day >= ?');
    params.push(cutoff);
  }
  if (device) {
    where.push('device_name = ?');
    params.push(device);
  }

  const [rowsRes, daysRes] = await Promise.all([
    env.FILES_DB.prepare(
      `SELECT device_id, day, device_name, app_version, writes_total, reads_total, writes_json, reads_json, health_json, updated_at
       FROM quota_stats
       WHERE ${where.join(' AND ')}
       ORDER BY day DESC, writes_total DESC, device_name ASC
       LIMIT 500`
    ).bind(...params).all(),
    env.FILES_DB.prepare(
      `SELECT DISTINCT day FROM quota_stats WHERE org_id = ? ORDER BY day DESC LIMIT 90`
    ).bind(orgId).all(),
  ]);

  const rows = (rowsRes.results || []).map(r => {
    let writes = {}, reads = {}, health = {};
    try { writes = JSON.parse(r.writes_json || '{}'); } catch {}
    try { reads  = JSON.parse(r.reads_json  || '{}'); } catch {}
    try { health = JSON.parse(r.health_json || '{}'); } catch {}
    return {
      deviceId: r.device_id,
      day: r.day,
      deviceName: r.device_name || r.device_id,
      appVersion: r.app_version || '',
      writesTotal: Number(r.writes_total || 0),
      readsTotal: Number(r.reads_total || 0),
      writes,
      reads,
      health,
      updatedAt: Number(r.updated_at || 0),
    };
  });
  const days = (daysRes.results || []).map(d => d.day).filter(Boolean);

  return jsonResponse(request, { ok: true, orgId, count: rows.length, days, rows }, 200);
}

// ── Remote Diagnostic Request Tickets (Cloudflare D1) ────────────────────────

async function handlePostDiagRequest(request, env, auth, orgId) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
  }
  const targetDevice = clipStr(body?.targetDevice || body?.target_device, 80);
  if (!targetDevice) {
    return jsonResponse(request, { error: 'targetDevice is required' }, 400);
  }
  const rawId = clipStr(body?.id, 80);
  const id = (rawId && ID_RE.test(rawId))
    ? rawId
    : ('diag_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8));
  const fromDate = clipStr(body?.fromDate || body?.from_date, 10);
  const toDate   = clipStr(body?.toDate   || body?.to_date, 10);
  if (fromDate && !DAY_RE.test(fromDate)) return jsonResponse(request, { error: 'Invalid fromDate' }, 400);
  if (toDate && !DAY_RE.test(toDate))     return jsonResponse(request, { error: 'Invalid toDate' }, 400);

  const requestedBy = clipStr(body?.requestedBy || body?.requested_by || auth.email, 80);
  let optionsJson = '{}';
  try {
    const opt = body?.options ?? body?.options_json;
    optionsJson = typeof opt === 'string' ? opt.slice(0, 2000) : JSON.stringify(opt || {}).slice(0, 2000);
  } catch {}

  const now = Date.now();
  await env.FILES_DB.prepare(
    `INSERT INTO diag_requests
       (org_id, id, target_device, from_date, to_date, options_json, requested_by, status, r2_file_id, file_size, app_version, error_msg, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', 0, '', '', ?, NULL)`
  ).bind(orgId, id, targetDevice, fromDate, toDate, optionsJson, requestedBy, now).run();

  return jsonResponse(request, {
    ok: true,
    orgId,
    request: {
      id,
      targetDevice,
      fromDate,
      toDate,
      options: JSON.parse(optionsJson || '{}'),
      requestedBy,
      status: 'pending',
      r2FileId: '',
      fileSize: 0,
      appVersion: '',
      errorMsg: '',
      createdAt: now,
      completedAt: null,
    },
  }, 201);
}

async function handleGetDiagRequests(request, env, orgId) {
  const url = new URL(request.url);
  const device = clipStr(url.searchParams.get('device') || '', 80);
  const status = clipStr(url.searchParams.get('status') || '', 20);
  const limit  = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));

  const where = ['org_id = ?'];
  const params = [orgId];
  if (device) {
    where.push('target_device = ?');
    params.push(device);
  }
  if (status && ALLOWED_DIAG_STATUS.has(status)) {
    where.push('status = ?');
    params.push(status);
  }
  params.push(limit);

  const q = await env.FILES_DB.prepare(
    `SELECT id, target_device, from_date, to_date, options_json, requested_by, status, r2_file_id, file_size, app_version, error_msg, created_at, completed_at
     FROM diag_requests
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC
     LIMIT ?`
  ).bind(...params).all();

  const requests = (q.results || []).map(r => {
    let options = {};
    try { options = JSON.parse(r.options_json || '{}'); } catch {}
    return {
      id: r.id,
      targetDevice: r.target_device,
      fromDate: r.from_date || '',
      toDate: r.to_date || '',
      options,
      requestedBy: r.requested_by || '',
      status: r.status || 'pending',
      r2FileId: r.r2_file_id || '',
      fileSize: Number(r.file_size || 0),
      appVersion: r.app_version || '',
      errorMsg: r.error_msg || '',
      createdAt: Number(r.created_at || 0),
      completedAt: r.completed_at != null ? Number(r.completed_at) : null,
    };
  });

  return jsonResponse(request, { ok: true, orgId, count: requests.length, requests }, 200);
}

async function handlePatchDiagRequest(request, env, orgId, id) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
  }
  const status = clipStr(body?.status, 20);
  if (!ALLOWED_DIAG_STATUS.has(status)) {
    return jsonResponse(request, { error: 'Invalid status' }, 400);
  }
  const r2FileId   = clipStr(body?.r2FileId || body?.r2_file_id, 120);
  const fileSize   = Math.max(0, Math.round(Number(body?.fileSize ?? body?.file_size ?? 0) || 0));
  const appVersion = clipStr(body?.appVersion || body?.app_version, 40);
  const errorMsg   = clipStr(body?.errorMsg || body?.error_msg, 300);
  const completedAt = (status === 'completed' || status === 'failed' || status === 'cancelled') ? Date.now() : null;

  await env.FILES_DB.prepare(
    `UPDATE diag_requests
     SET status = ?, r2_file_id = COALESCE(NULLIF(?, ''), r2_file_id),
         file_size = CASE WHEN ? > 0 THEN ? ELSE file_size END,
         app_version = COALESCE(NULLIF(?, ''), app_version),
         error_msg = ?, completed_at = ?
     WHERE org_id = ? AND id = ?`
  ).bind(status, r2FileId, fileSize, fileSize, appVersion, errorMsg, completedAt, orgId, id).run();

  return jsonResponse(request, { ok: true, orgId, id, status, r2FileId, fileSize, appVersion, completedAt }, 200);
}

// ── Optional Gemini Flash Vision Slip OCR & Write-Only Secret Config ─────────

const GEMINI_SECRET_NAME = 'gemini_api_key';
const GEMINI_MODEL = 'gemini-2.5-flash';

async function resolveGeminiKey(env, orgId) {
  try {
    const row = await env.FILES_DB.prepare(
      'SELECT value, tail, updated_at FROM org_secrets WHERE org_id = ? AND name = ?'
    ).bind(orgId, GEMINI_SECRET_NAME).first();
    if (row && row.value) {
      return { key: String(row.value), tail: String(row.tail || row.value.slice(-4)), source: 'd1', updatedAt: Number(row.updated_at || 0) };
    }
  } catch {}
  if (env && env.GEMINI_API_KEY) {
    const k = String(env.GEMINI_API_KEY);
    return { key: k, tail: k.slice(-4), source: 'env', updatedAt: 0 };
  }
  return { key: '', tail: '', source: 'none', updatedAt: 0 };
}

async function handleGetOcrConfig(request, env, orgId) {
  const info = await resolveGeminiKey(env, orgId);
  return jsonResponse(request, {
    ok: true,
    orgId,
    configured: !!info.key,
    tail: info.key ? info.tail : '',
    source: info.source,
    model: GEMINI_MODEL,
    updatedAt: info.updatedAt,
  }, 200);
}

async function handlePutOcrConfig(request, env, auth, orgId, opts = {}) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
  }
  const apiKey = String(body?.apiKey || '').trim();
  if (!apiKey || apiKey.length < 10 || apiKey.length > 256) {
    return jsonResponse(request, { error: 'กรุณากรอก Gemini API Key ให้ถูกต้อง' }, 400);
  }

  let tested = false;
  if (body?.test !== false) {
    const fetcher = opts.fetcher || fetch;
    const testUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}?key=${encodeURIComponent(apiKey)}`;
    const tr = await fetcher(testUrl, { method: 'GET' });
    if (!tr.ok) {
      const errBody = await tr.json().catch(() => ({}));
      const msg = errBody?.error?.message || `Gemini API HTTP ${tr.status}`;
      return jsonResponse(request, { error: 'ทดสอบ API Key ไม่ผ่าน: ' + msg }, 400);
    }
    tested = true;
  }

  const tail = apiKey.slice(-4);
  const now = Date.now();
  await env.FILES_DB.prepare(
    `INSERT INTO org_secrets (org_id, name, value, tail, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id, name) DO UPDATE SET
       value      = excluded.value,
       tail       = excluded.tail,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`
  ).bind(orgId, GEMINI_SECRET_NAME, apiKey, tail, auth.email || '', now).run();

  return jsonResponse(request, { ok: true, orgId, configured: true, tail, tested, source: 'd1', updatedAt: now }, 200);
}

async function handleDeleteOcrConfig(request, env, orgId) {
  await env.FILES_DB.prepare(
    'DELETE FROM org_secrets WHERE org_id = ? AND name = ?'
  ).bind(orgId, GEMINI_SECRET_NAME).run();
  const after = await resolveGeminiKey(env, orgId);
  return jsonResponse(request, {
    ok: true,
    orgId,
    configured: !!after.key,
    tail: after.tail,
    source: after.source,
  }, 200);
}

async function handlePostOcrSlip(request, env, orgId, opts = {}) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON body' }, 400);
  }
  const rawImg = String(body?.imageBase64 || '').trim();
  if (!rawImg) {
    return jsonResponse(request, { error: 'Missing imageBase64' }, 400);
  }
  if (rawImg.length > 6 * 1024 * 1024) {
    return jsonResponse(request, { error: 'Image too large for OCR (max 6 MB)' }, 413);
  }

  const keyInfo = await resolveGeminiKey(env, orgId);
  if (!keyInfo.key) {
    return jsonResponse(request, { error: 'ยังไม่ได้ตั้งค่า Gemini API Key — Admin ตั้งค่าได้ที่ ตั้งค่า → คลาวด์' }, 400);
  }

  const commaIdx = rawImg.indexOf(',');
  const b64Data = commaIdx >= 0 ? rawImg.slice(commaIdx + 1) : rawImg;
  const mimeMatch = commaIdx >= 0 ? /:([^;]+);/.exec(rawImg.slice(0, commaIdx)) : null;
  const mimeType = String(body?.mime || (mimeMatch && mimeMatch[1]) || 'image/jpeg');
  const acctHints = Array.isArray(body?.accounts)
    ? body.accounts.slice(0, 20).map(a => `${a.bank || ''} ${a.name || ''} ${a.number || ''}`.trim()).filter(Boolean)
    : [];

  const prompt = [
    'Extract transfer slip details from this Thai bank transfer slip image.',
    'Return ONLY valid JSON with these exact keys (use null if unreadable):',
    '{"amount": number|null, "dateISO": "YYYY-MM-DD"|null, "timeHHMM": "HH:MM"|null, "sourceBankCode": "KBANK"|"SCB"|"KTB"|"BBL"|"BAY"|"TTB"|"CIMB"|"UOB"|"TISCO"|"KKP"|"LH"|"GHB"|"GSB"|"BAAC"|"TMB"|"ICBC"|"SC"|"OTHER"|null, "destBankCode": string|null, "destAccountName": string|null, "destAccountDigits": string|null, "transRef": string|null}',
    'Rules:',
    '- Convert Thai Buddhist year (พ.ศ., e.g. 2569 or 69) to Christian year (ค.ศ., subtract 543, e.g. 2026).',
    '- amount must be the transferred amount (NOT fee 0.00 and NOT remaining balance).',
    '- timeHHMM must be 24-hour HH:MM.',
    acctHints.length ? ('Known receiver accounts: ' + acctHints.join(' ; ')) : '',
  ].filter(Boolean).join('\n');

  const fetcher = opts.fetcher || fetch;
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(keyInfo.key)}`;
  const gRes = await fetcher(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{
        parts: [
          { text: prompt },
          { inlineData: { mimeType, data: b64Data } },
        ],
      }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!gRes.ok) {
    const errJson = await gRes.json().catch(() => ({}));
    const msg = errJson?.error?.message || `Gemini HTTP ${gRes.status}`;
    return jsonResponse(request, { error: 'Gemini OCR ล้มเหลว: ' + msg }, 502);
  }

  const gData = await gRes.json();
  const textOut = gData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  let parsed = {};
  try {
    const cleaned = String(textOut).replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    parsed = JSON.parse(cleaned || '{}');
  } catch {
    return jsonResponse(request, { error: 'ไม่สามารถแปลงผลลัพธ์จาก AI เป็นข้อมูลได้' }, 502);
  }

  const numAmt = Number(parsed.amount);
  const amount = (Number.isFinite(numAmt) && numAmt > 0) ? Math.round(numAmt * 100) / 100 : null;
  const dateISO = (typeof parsed.dateISO === 'string' && DAY_RE.test(parsed.dateISO.trim())) ? parsed.dateISO.trim() : '';
  const timeHHMM = (typeof parsed.timeHHMM === 'string' && /^\d{2}:\d{2}$/.test(parsed.timeHHMM.trim())) ? parsed.timeHHMM.trim() : '';

  return jsonResponse(request, {
    ok: true,
    engine: 'gemini',
    model: GEMINI_MODEL,
    data: {
      amount,
      dateISO,
      timeHHMM,
      sourceBankCode: clipStr(parsed.sourceBankCode, 16).toUpperCase(),
      destBankCode: clipStr(parsed.destBankCode, 16).toUpperCase(),
      destAccountName: clipStr(parsed.destAccountName, 120),
      destAccountDigits: clipStr(parsed.destAccountDigits, 20),
      transRef: clipStr(parsed.transRef, 80),
    },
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

  // Match /orgs/:orgId/(manifest|stats|logs|price-history|quota|ocr-config|ocr-slip|diag-requests|diag-requests/:id|files/:id)
  const orgMatch = /^\/orgs\/([^/]+)\/(manifest|stats|logs|price-history|quota|ocr-config|ocr-slip|diag-requests(?:\/([^/]+))?|files\/([^/]+))$/.exec(path);
  if (!orgMatch) {
    return jsonResponse(request, { error: 'Not found' }, 404);
  }

  const orgId = orgMatch[1];
  const resource = orgMatch[2];
  const diagId = orgMatch[3] || '';
  const fileId = orgMatch[4] || '';

  if (!ORG_RE.test(orgId)) {
    return jsonResponse(request, { error: 'Invalid orgId' }, 400);
  }
  if (fileId && !ID_RE.test(fileId)) {
    return jsonResponse(request, { error: 'Invalid file id' }, 400);
  }
  if (diagId && !ID_RE.test(diagId)) {
    return jsonResponse(request, { error: 'Invalid diag request id' }, 400);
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
    if (resource === 'quota') {
      if (request.method === 'POST') return await handlePostQuota(request, env, auth, orgId);
      if (request.method === 'GET')  return await handleGetQuota(request, env, orgId);
    }
    if (resource === 'ocr-config') {
      if (request.method === 'GET')    return await handleGetOcrConfig(request, env, orgId);
      if (request.method === 'PUT')    return await handlePutOcrConfig(request, env, auth, orgId, opts);
      if (request.method === 'DELETE') return await handleDeleteOcrConfig(request, env, orgId);
    }
    if (resource === 'ocr-slip' && request.method === 'POST') {
      return await handlePostOcrSlip(request, env, orgId, opts);
    }
    if (resource === 'diag-requests') {
      if (request.method === 'POST') return await handlePostDiagRequest(request, env, auth, orgId);
      if (request.method === 'GET')  return await handleGetDiagRequests(request, env, orgId);
    }
    if (diagId) {
      if (request.method === 'PATCH') return await handlePatchDiagRequest(request, env, orgId, diagId);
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
