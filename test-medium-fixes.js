// test-medium-fixes.js — run:  node test-medium-fixes.js
//
// Regression suite covering:
//   1. DB._set() logError() argument order when window.Sync is undefined in Tauri
//   2. DB._set() IDB_OVERFLOW error logging (decodes LZString via _get, uses standard
//      timestamp/id/page/user/detail schema, writes to IDB instead of full localStorage)
//   3. Auth.requirePage() awaits Tauri dialog.message() before redirecting to dashboard.html
//      while still returning null synchronously; Web path stays synchronous alert + redirect
//   4. style.css cache-busting re-enabled + CLAUDE.md stale note cleaned up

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

const dbSrc = fs.readFileSync(path.join(DIR, 'db.js'), 'utf8');
const setMethod = sliceBalanced(dbSrc, '  _set(key, val) {');

function makeDbEnv({ isTauri = false, quotaFull = false, initialErrors = [] } = {}) {
  const lsStore = {};
  const idbStore = {};
  const logged = [];
  const localStorage = {
    getItem: k => (k in lsStore ? lsStore[k] : null),
    setItem: (k, v) => {
      if (quotaFull) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      lsStore[k] = String(v);
    },
    removeItem: k => { delete lsStore[k]; },
  };
  const sessionStorage = {
    getItem: k => (k === 'wt_session' ? JSON.stringify({ username: 'staff1' }) : null),
    setItem() {},
  };
  const IDB = {
    data: {
      async set(k, v) { idbStore[k] = v; },
    },
  };
  const windowObj = {
    IS_TAURI: isTauri,
    location: { pathname: '/invoices.html' },
  };
  const obj = new Function('window', 'localStorage', 'sessionStorage', 'IDB', 'LZString', 'console',
    `return { ${setMethod} };`)(
    windowObj, localStorage, sessionStorage, IDB, undefined, { log() {}, warn() {}, error() {} }
  );
  Object.assign(obj, {
    K: {
      INVOICES: 'wt_invoices',
      PAYMENTS: 'wt_payments',
      CUSTOMERS: 'wt_customers',
      PRODUCTS: 'wt_products',
      PRICING: 'wt_pricing',
      USERS: 'wt_users',
      ERRORS: 'wt_errors',
    },
    _cache: { wt_errors: initialErrors.slice() },
    _idbKeys: new Set(),
    _tauri: { dataDir: null, write() {} },
    _get(k) { return this._cache[k] || []; },
    _persistIdbKeys() {},
    _notifyIdbOverflow() {},
    _warnQuota() {},
    logError(type, message, detail) { logged.push({ type, message, detail }); },
  });
  return { DB: obj, lsStore, idbStore, logged };
}

(async () => {
  console.log('1. DB._set() logError() argument order (Tauri without Sync)');
  {
    const { DB, logged } = makeDbEnv({ isTauri: true });
    DB._set('wt_invoices', [{ id: '1' }]);
    const entry = logged.find(e => e.type === 'SYNC-UNDEFINED');
    t('logs SYNC-UNDEFINED as string type (not an Error object)',
      !!entry && typeof entry.type === 'string' && typeof entry.message === 'string',
      JSON.stringify(entry));
    t('message names the dropped key and detail carries key + source',
      entry && entry.message.includes('wt_invoices') && entry.detail && entry.detail.key === 'wt_invoices' && entry.detail.source === 'db._set',
      JSON.stringify(entry));
  }

  console.log('\n2. DB._set() IDB_OVERFLOW error logging');
  {
    const existingErr = { id: 'old1', timestamp: '2026-12-25T00:00:00.000Z', type: 'PREV', message: 'prev' };
    const { DB, idbStore } = makeDbEnv({ isTauri: false, quotaFull: true, initialErrors: [existingErr] });
    DB._set('wt_invoices', [{ id: 'inv1' }]);
    await new Promise(r => setTimeout(r, 10));

    const errs = DB._cache.wt_errors;
    t('preserves existing errors and prepends IDB_OVERFLOW',
      Array.isArray(errs) && errs.length === 2 && errs[0].type === 'IDB_OVERFLOW' && errs[1].id === 'old1',
      JSON.stringify(errs));
    t('uses standard logError schema (timestamp, id, page, user, detail) instead of ts',
      errs[0] && typeof errs[0].timestamp === 'string' && !('ts' in errs[0]) &&
      errs[0].page === 'invoices.html' && errs[0].user === 'staff1' && errs[0].detail && errs[0].detail.key === 'wt_invoices',
      JSON.stringify(errs[0]));
    t('persists wt_errors to IndexedDB instead of failing on full localStorage',
      DB._idbKeys.has('wt_errors') && Array.isArray(idbStore.wt_errors) && idbStore.wt_errors[0].type === 'IDB_OVERFLOW');
  }

  console.log('\n3. Auth.requirePage() Tauri async dialog wait vs Web sync alert');
  {
    const authSrc = fs.readFileSync(path.join(DIR, 'auth.js'), 'utf8');
    const loadAuth = (windowObj, alertFn) => {
      const sessionStore = { wt_session: JSON.stringify({ userId: 'u1', username: 'user1', role: 'staff', permissions: ['dashboard'] }) };
      return new Function('window', 'sessionStorage', 'localStorage', 'navigator', 'alert',
        `${authSrc}\nreturn Auth;`)(
        windowObj,
        { getItem: k => sessionStore[k] || null, setItem() {}, removeItem() {} },
        { getItem: () => null, setItem() {}, removeItem() {} },
        { userAgent: 'Chrome/120', maxTouchPoints: 0 },
        alertFn
      );
    };

    // 3a. Tauri: must NOT redirect until dialog.message() resolves
    let resolveDialog = null;
    let dialogArgs = null;
    const tauriWin = {
      IS_TAURI: true,
      innerWidth: 1280,
      location: { href: 'settings.html' },
      __TAURI__: {
        dialog: {
          message(msg, opts) {
            dialogArgs = { msg, opts };
            return new Promise(r => { resolveDialog = r; });
          },
        },
      },
    };
    const AuthTauri = loadAuth(tauriWin, () => { throw new Error('window.alert should not be called on Tauri'); });
    const resTauri = AuthTauri.requirePage('users');
    t('Tauri requirePage returns null synchronously when denied', resTauri === null);
    t('Tauri requirePage opens native dialog.message', dialogArgs && dialogArgs.msg.includes('ไม่มีสิทธิ์'));
    t('Tauri requirePage does NOT redirect before dialog is dismissed', tauriWin.location.href === 'settings.html');
    resolveDialog();
    await new Promise(r => setTimeout(r, 10));
    t('Tauri requirePage redirects to dashboard.html AFTER dialog resolves', tauriWin.location.href === 'dashboard.html');

    // 3b. Web: synchronous alert + immediate redirect
    let webAlerted = false;
    const webWin = { IS_TAURI: false, innerWidth: 1280, location: { href: 'settings.html' } };
    const AuthWeb = loadAuth(webWin, () => { webAlerted = true; });
    const resWeb = AuthWeb.requirePage('users');
    t('Web requirePage alerts, redirects immediately, and returns null',
      resWeb === null && webAlerted && webWin.location.href === 'dashboard.html');

    // 3c. Allowed page returns session
    const webWinOk = { IS_TAURI: false, innerWidth: 1280, location: { href: 'dashboard.html' } };
    const AuthOk = loadAuth(webWinOk, () => {});
    const resOk = AuthOk.requirePage('dashboard');
    t('Allowed page returns session without redirecting', resOk && resOk.username === 'user1' && webWinOk.location.href === 'dashboard.html');
  }

  console.log('\n4. style.css cache-busting & CLAUDE.md cleanup');
  {
    const bumpSrc = fs.readFileSync(path.join(DIR, 'scripts', 'bump-version.js'), 'utf8');
    t('BUST_CSS includes style.css', /const BUST_CSS = \['style\.css'\];/.test(bumpSrc));
    const claudeMd = fs.readFileSync(path.join(DIR, 'CLAUDE.md'), 'utf8');
    t('CLAUDE.md stale cap-stock note updated', !claudeMd.includes('does NOT currently filter out cancelled invoices'));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
