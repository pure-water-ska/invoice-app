#!/usr/bin/env node
/**
 * scripts/pc-mirror.js — Standalone PC Mirror CLI for Cloudflare R2 + D1 (Phase 4)
 *
 * Mirrors every full-resolution PDF and image from Cloudflare R2 to ANY folder/drive
 * on your Windows PC (e.g. D:\InvoiceArchive), without Tauri fs.scope restrictions.
 * Ideal for running automatically via Windows Task Scheduler even when the app is closed.
 *
 * Usage:
 *   node scripts/pc-mirror.js --dir "D:\InvoiceArchive" [--org main] [--reset]
 *
 * Auth (reads automatically in order):
 *   1. Env vars: WT_FIREBASE_EMAIL + WT_FIREBASE_PASSWORD
 *   2. Local firebase-config.js + firebase-credentials.js (teamEmail / teamPassword)
 */

const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WORKER_URL = process.env.WT_WORKER_URL || 'https://wt-invoice-files.pure-water-ska.workers.dev';

function parseArgs(argv) {
  const out = { dir: '', org: 'main', reset: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) out.dir = argv[++i];
    else if (a === '--org' && argv[i + 1]) out.org = argv[++i];
    else if (a === '--reset') out.reset = true;
  }
  return out;
}

function readLocalFirebaseCreds() {
  const cfgPath = path.join(ROOT, 'firebase-config.js');
  const credPath = path.join(ROOT, 'firebase-credentials.js');
  const cfgSrc = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
  const credSrc = fs.existsSync(credPath) ? fs.readFileSync(credPath, 'utf8') : '';

  const pick = (src, key) => {
    const m = new RegExp(key + `\\s*[:=]\\s*["']([^"']*)["']`).exec(src);
    return m ? m[1] : '';
  };

  return {
    apiKey:   process.env.WT_FIREBASE_API_KEY  || pick(cfgSrc, 'apiKey'),
    email:    process.env.WT_FIREBASE_EMAIL    || pick(credSrc, 'teamEmail') || pick(cfgSrc, 'teamEmail'),
    password: process.env.WT_FIREBASE_PASSWORD || pick(credSrc, 'teamPassword') || pick(cfgSrc, 'teamPassword'),
  };
}

async function signInFirebase(apiKey, email, password) {
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const data = await res.json();
  if (!res.ok || !data.idToken) {
    throw new Error('Firebase sign-in failed: ' + (data.error?.message || res.status));
  }
  return data.idToken;
}

function safeFileName(row) {
  const raw = (row.filename && String(row.filename).trim()) || '';
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(raw || row.r2_key || '');
  const ext = extMatch ? ('.' + extMatch[1].toLowerCase()) : '';
  const inv = row.invoice_number ? String(row.invoice_number).replace(/[^A-Za-z0-9._-]/g, '_') + '_' : '';
  const id  = String(row.id || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
  const base = inv && !id.startsWith(inv) ? (inv + id) : id;
  return base.endsWith(ext) ? base : (base + ext);
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.dir) {
    console.error('Usage: node scripts/pc-mirror.js --dir "D:\\InvoiceArchive" [--org main] [--reset]');
    process.exit(1);
  }

  const creds = readLocalFirebaseCreds();
  if (!creds.apiKey || !creds.email || !creds.password) {
    console.error('Missing Firebase credentials. Set WT_FIREBASE_EMAIL & WT_FIREBASE_PASSWORD or configure firebase-credentials.js.');
    process.exit(1);
  }

  fs.mkdirSync(args.dir, { recursive: true });
  const statePath = path.join(args.dir, `.pc-mirror-state-${args.org}.json`);
  let state = { lastManifestTs: 0, mirroredCount: 0, lastSyncAt: '' };
  if (!args.reset && fs.existsSync(statePath)) {
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
  }

  console.log(`[PC Mirror] Signing in as ${creds.email} (org: ${args.org})...`);
  const token = await signInFirebase(creds.apiKey, creds.email, creds.password);
  const authHdr = { Authorization: 'Bearer ' + token };

  let cursor = state.lastManifestTs || 0;
  let hasMore = true;
  let downloaded = 0;

  while (hasMore) {
    const manUrl = `${WORKER_URL}/orgs/${encodeURIComponent(args.org)}/manifest?since=${cursor}&limit=200`;
    const r = await fetch(manUrl, { headers: authHdr });
    const data = await r.json();
    if (!r.ok || !data.ok) throw new Error('Manifest failed: ' + (data.error || r.status));

    const files = data.files || [];
    hasMore = !!data.hasMore && files.length > 0;

    for (const row of files) {
      if (row.deleted_at != null) {
        if (row.updated_at > cursor) cursor = row.updated_at;
        continue;
      }
      const kindDir = String(row.kind || 'image').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'image';
      const outDir = path.join(args.dir, kindDir);
      fs.mkdirSync(outDir, { recursive: true });
      const outFile = path.join(outDir, safeFileName(row));

      const fUrl = `${WORKER_URL}/orgs/${encodeURIComponent(args.org)}/files/${encodeURIComponent(row.id)}`;
      const fr = await fetch(fUrl, { headers: authHdr });
      if (!fr.ok) throw new Error(`Download failed for ${row.id}: HTTP ${fr.status}`);
      const buf = Buffer.from(await fr.arrayBuffer());
      fs.writeFileSync(outFile, buf);

      downloaded++;
      state.mirroredCount = (state.mirroredCount || 0) + 1;
      if (row.updated_at > cursor) cursor = row.updated_at;
      state.lastManifestTs = cursor;
      state.lastSyncAt = new Date().toISOString();
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
      console.log(`  ↓ ${kindDir}/${path.basename(outFile)} (${buf.length} B)`);
    }

    if (files.length === 0) break;
  }

  state.lastSyncAt = new Date().toISOString();
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(`[PC Mirror] Done — downloaded ${downloaded} new file(s) into ${args.dir} (total mirrored: ${state.mirroredCount})`);
}

if (require.main === module) {
  main().catch(err => { console.error('[PC Mirror] ERROR:', err.message || err); process.exit(1); });
}

module.exports = { parseArgs, safeFileName };
