// test-sw-offline-fallback.js — run:  node test-sw-offline-fallback.js
//
// Executes the REAL sw.js inside a simulated ServiceWorkerGlobalScope to verify:
//   1. HTML pages are fetched Network-First online, cached in RUNTIME_CACHE, and served
//      offline (including query-string URLs like invoice-create.html?edit=123).
//   2. Core Network-First scripts (nav.js, sync.js, db.js, pc-mirror.js, ...) are ALWAYS
//      fetched fresh online, cached for offline use, and NEVER fall back to index.html!
//   3. Cache-First versioned assets (utils.js?v=1.0.279) still match by EXACT url online
//      (preserving cache-busting), and fall back to the bare pathname copy when offline.
//   4. Uncached offline requests always resolve to a valid Response (503 HTML or 503 empty),
//      never undefined (which causes SW TypeError).
//   5. CDN / Font Stale-While-Revalidate resolves cleanly to 503 when offline and uncached.

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};

const swSrc = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');

class MockResponse {
  constructor(body = '', init = {}) {
    this._body = String(body);
    this.status = init.status !== undefined ? init.status : 200;
    this.statusText = init.statusText || 'OK';
    this.headers = init.headers || {};
  }
  clone() {
    return new MockResponse(this._body, { status: this.status, statusText: this.statusText, headers: { ...this.headers } });
  }
  async text() { return this._body; }
}

class MockRequest {
  constructor(input, init = {}) {
    this.url = typeof input === 'string' ? input : input.url;
    this.method = init.method || (typeof input === 'object' && input.method) || 'GET';
    this.cache = init.cache || 'default';
    this.destination = init.destination || (typeof input === 'object' && input.destination) || '';
  }
}

function bootSW(networkHandler) {
  const ORIGIN = 'https://app.example.com';
  const BASE = ORIGIN + '/invoice-app/';
  const cacheMap = new Map(); // cacheName -> Map<absUrl, MockResponse>
  const listeners = {};
  const fetchLog = [];

  const resolveKey = (reqOrUrl) => {
    const raw = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
    return new URL(raw, BASE).href;
  };

  function openCache(name) {
    if (!cacheMap.has(name)) cacheMap.set(name, new Map());
    const store = cacheMap.get(name);
    return {
      async match(req, opts) {
        if (opts && opts.ignoreSearch) throw new Error('ignoreSearch must not be used');
        const hit = store.get(resolveKey(req));
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        store.set(resolveKey(req), res.clone());
      },
      async add(url) {
        const abs = resolveKey(url);
        const res = await fetchFn(new MockRequest(abs));
        if (res.status === 200) store.set(abs, res.clone());
      },
    };
  }

  const caches = {
    async open(name) { return openCache(name); },
    async keys() { return Array.from(cacheMap.keys()); },
    async delete(name) { return cacheMap.delete(name); },
    async match(req, opts) {
      if (opts && opts.ignoreSearch) throw new Error('ignoreSearch must not be used');
      const k = resolveKey(req);
      for (const store of cacheMap.values()) {
        if (store.has(k)) return store.get(k).clone();
      }
      return undefined;
    },
  };

  let online = true;
  const fetchFn = async (req) => {
    const url = typeof req === 'string' ? req : req.url;
    const cacheMode = typeof req === 'object' ? req.cache : undefined;
    fetchLog.push({ url, cacheMode });
    if (!online) throw new TypeError('Failed to fetch (offline)');
    return networkHandler(url, req);
  };

  const selfObj = {
    location: new URL(BASE + 'sw.js'),
    addEventListener(type, fn) { listeners[type] = fn; },
    skipWaiting() {},
    clients: { claim() {}, matchAll: async () => [] },
  };

  new Function('self', 'caches', 'fetch', 'Request', 'Response', 'URL', 'console', swSrc)(
    selfObj, caches, fetchFn, MockRequest, MockResponse, URL, { log() {}, warn() {}, error() {} }
  );

  async function dispatchFetch(relOrAbsUrl, opts = {}) {
    const abs = new URL(relOrAbsUrl, BASE).href;
    const req = new MockRequest(abs, opts);
    let responsePromise = null;
    listeners.fetch({
      request: req,
      respondWith(p) { responsePromise = p; },
    });
    if (!responsePromise) return null;
    const res = await responsePromise;
    // Allow background cache.put microtasks to settle
    await new Promise(r => setTimeout(r, 5));
    return res;
  }

  async function runInstall() {
    let p = null;
    listeners.install({ waitUntil(pr) { p = pr; } });
    if (p) await p;
  }

  return {
    BASE,
    cacheMap,
    fetchLog,
    setOnline: v => { online = v; },
    dispatchFetch,
    runInstall,
  };
}

(async () => {
  console.log('1. HTML navigation: Network-First online, cached & served offline');
  {
    let ver = 1;
    const sw = bootSW((url) => {
      if (url.includes('index.html')) return new MockResponse(`<html>INDEX v${ver}</html>`);
      if (url.includes('invoices.html')) return new MockResponse(`<html>INVOICES v${ver}</html>`);
      if (url.includes('invoice-create.html')) return new MockResponse(`<html>CREATE v${ver}</html>`);
      return new MockResponse('/* asset */');
    });

    const r1 = await sw.dispatchFetch('invoices.html', { destination: 'document' });
    t('online HTML returns fresh v1', (await r1.text()) === '<html>INVOICES v1</html>');
    t('online HTML fetched with cache: no-store', sw.fetchLog[sw.fetchLog.length - 1].cacheMode === 'no-store');

    ver = 2;
    const r2 = await sw.dispatchFetch('invoices.html', { destination: 'document' });
    t('online HTML always gets fresh v2 (never stale)', (await r2.text()) === '<html>INVOICES v2</html>');

    // Also visit index.html and invoice-create.html?edit=001 online
    await sw.dispatchFetch('index.html', { destination: 'document' });
    await sw.dispatchFetch('invoice-create.html?edit=001', { destination: 'document' });

    // Go offline
    sw.setOnline(false);
    const offInv = await sw.dispatchFetch('invoices.html', { destination: 'document' });
    t('offline visited HTML serves cached v2', offInv.status === 200 && (await offInv.text()) === '<html>INVOICES v2</html>');

    const offEditDifferentQuery = await sw.dispatchFetch('invoice-create.html?edit=999', { destination: 'document' });
    t('offline HTML with different query string falls back to cached bare pathname',
      offEditDifferentQuery.status === 200 && (await offEditDifferentQuery.text()) === '<html>CREATE v2</html>');

    const offUnvisited = await sw.dispatchFetch('reports.html', { destination: 'document' });
    t('offline unvisited HTML falls back to cached index.html',
      offUnvisited.status === 200 && (await offUnvisited.text()) === '<html>INDEX v2</html>');
  }

  console.log('\n2. Core scripts (nav.js, sync.js, db.js): Network-First online, NEVER fall back to index.html offline');
  {
    let ver = 1;
    const sw = bootSW((url) => {
      if (url.includes('index.html')) return new MockResponse('<!DOCTYPE html>INDEX');
      if (url.includes('nav.js')) return new MockResponse(`// nav v${ver}`);
      if (url.includes('sync.js')) return new MockResponse(`// sync v${ver}`);
      if (url.includes('db.js')) return new MockResponse(`// db v${ver}`);
      return new MockResponse('// other');
    });

    await sw.dispatchFetch('index.html', { destination: 'document' });
    const nav1 = await sw.dispatchFetch('nav.js?v=1.0.278', { destination: 'script' });
    t('online nav.js fetched fresh v1', (await nav1.text()) === '// nav v1');

    ver = 2;
    const nav2 = await sw.dispatchFetch('nav.js?v=1.0.279', { destination: 'script' });
    t('online nav.js fetched fresh v2', (await nav2.text()) === '// nav v2');

    sw.setOnline(false);
    const navOffExact = await sw.dispatchFetch('nav.js?v=1.0.279', { destination: 'script' });
    t('offline nav.js exact version hits RUNTIME_CACHE', navOffExact.status === 200 && (await navOffExact.text()) === '// nav v2');

    const navOffNewVer = await sw.dispatchFetch('nav.js?v=1.0.280', { destination: 'script' });
    t('offline nav.js with unseen ?v= falls back to cached bare nav.js',
      navOffNewVer.status === 200 && (await navOffNewVer.text()) === '// nav v2');

    // Never-visited script (sync.js) offline MUST return 503 empty, NEVER index.html!
    const syncOffMiss = await sw.dispatchFetch('sync.js?v=1.0.279', { destination: 'script' });
    const syncBody = await syncOffMiss.text();
    t('offline uncached .js returns 503, NEVER index.html',
      syncOffMiss.status === 503 && !syncBody.includes('<!DOCTYPE'),
      `status=${syncOffMiss.status} body=${JSON.stringify(syncBody)}`);
  }

  console.log('\n3. Cache-First versioned scripts (utils.js?v=...): exact-URL online, bare fallback offline');
  {
    let ver = 'precache';
    const sw = bootSW((url) => {
      if (url.includes('utils.js?v=1.0.279')) return new MockResponse('// utils 279');
      if (url.includes('utils.js?v=1.0.280')) return new MockResponse('// utils 280');
      if (url.includes('utils.js')) return new MockResponse(`// utils ${ver}`);
      return new MockResponse('// shell');
    });

    await sw.runInstall();

    // Online: requesting ?v=1.0.279 MUST NOT serve precached bare ./utils.js
    const u279 = await sw.dispatchFetch('utils.js?v=1.0.279', { destination: 'script' });
    t('online utils.js?v=1.0.279 bypasses bare precache and fetches fresh 279',
      (await u279.text()) === '// utils 279');

    // Online: requesting ?v=1.0.280 STILL fetches fresh 280 (cache-busting preserved!)
    const u280 = await sw.dispatchFetch('utils.js?v=1.0.280', { destination: 'script' });
    t('online utils.js?v=1.0.280 fetches fresh 280 (cache-busting intact)',
      (await u280.text()) === '// utils 280');

    // Offline: requesting an unseen ?v=1.0.281 falls back to the latest bare pathname copy (280)
    sw.setOnline(false);
    const uOff = await sw.dispatchFetch('utils.js?v=1.0.281', { destination: 'script' });
    t('offline utils.js?v=1.0.281 falls back to cached bare utils.js (not 503)',
      uOff.status === 200 && (await uOff.text()) === '// utils 280',
      `status=${uOff.status} body=${JSON.stringify(await uOff.text())}`);
  }

  console.log('\n4. Cold offline (nothing cached): always returns valid Response (never undefined)');
  {
    const sw = bootSW(() => new MockResponse('ok'));
    sw.setOnline(false);

    const coldHtml = await sw.dispatchFetch('dashboard.html', { destination: 'document' });
    t('cold offline HTML returns 503 offline HTML page (never undefined)',
      coldHtml instanceof MockResponse && coldHtml.status === 503 && (await coldHtml.text()).includes('ออฟไลน์'));

    const coldCdn = await sw.dispatchFetch('https://cdn.jsdelivr.net/npm/bootstrap.min.css');
    t('cold offline CDN returns 503 Response (never undefined)',
      coldCdn instanceof MockResponse && coldCdn.status === 503);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
