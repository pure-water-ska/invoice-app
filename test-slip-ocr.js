// test-slip-ocr.js — run:  node test-slip-ocr.js
//
// End-to-end verification of Hybrid Transfer Slip OCR:
//   1. Real cloudflare-worker/src/worker.js /ocr-config & /ocr-slip endpoints
//      (write-only D1 org_secrets, never leaks key, Gemini test ping, env fallback,
//       org isolation, auth 401, Gemini Vision JSON extraction).
//   2. Real slip-ocr.js offline engine: BOT EMVCo Mini-QR TLV parser, Thai/English
//      slip OCR text parser (BE dates, Thai digits, fee exclusion, masked accounts),
//      destination transfer account matcher, duplicate slipRef detector, client API.
//   3. App wiring across payments.html, settings.html, settings.js, sw.js,
//      scripts/bump-version.js, vendor/jsQR.js, and cloudflare-worker/schema.sql.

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

async function makeKeyAndJwt(email, kid = 'k-ocr-1') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  jwk.kid = kid;
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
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

function makeFakeSecretsD1() {
  const secrets = new Map(); // `${org_id}::${name}` -> row
  return {
    secrets,
    prepare(sql) {
      return {
        _sql: sql,
        _args: [],
        bind(...args) { this._args = args; return this; },
        async first() {
          if (/FROM org_secrets WHERE org_id = \? AND name = \?/i.test(this._sql)) {
            const [org_id, name] = this._args;
            return secrets.get(`${org_id}::${name}`) || null;
          }
          return null;
        },
        async run() {
          if (/INSERT INTO org_secrets/i.test(this._sql)) {
            const [org_id, name, value, tail, updated_by, updated_at] = this._args;
            secrets.set(`${org_id}::${name}`, { org_id, name, value, tail, updated_by, updated_at });
          } else if (/DELETE FROM org_secrets WHERE org_id = \? AND name = \?/i.test(this._sql)) {
            const [org_id, name] = this._args;
            secrets.delete(`${org_id}::${name}`);
          }
          return { success: true };
        },
        async all() { return { results: [] }; },
      };
    },
  };
}

function makeTlv(tag, val) {
  const s = String(val);
  return tag + String(s.length).padStart(2, '0') + s;
}

function makeBotSlipQr(bankId, transRef) {
  const inner = makeTlv('00', '000001') + makeTlv('01', bankId) + makeTlv('02', transRef);
  return makeTlv('00', inner) + makeTlv('51', 'TH') + '9104ABCD';
}

(async () => {
  console.log('\n[1] Worker /ocr-config & /ocr-slip (real cloudflare-worker/src/worker.js)');
  const workerMod = await import(pathToFileURL(path.join(DIR, 'cloudflare-worker/src/worker.js')).href);
  const { handleRequest } = workerMod;

  const { jwk, token } = await makeKeyAndJwt('admin@main.wt.local', 'k-ocr-1');
  const { jwk: jwkOther, token: tokenOther } = await makeKeyAndJwt('other@other.wt.local', 'k-ocr-2');
  const d1 = makeFakeSecretsD1();
  const env = { FILES_DB: d1, FIREBASE_PROJECT_ID: 'invoice-app-3033a' };
  const makeFetcher = (geminiHandler) => async (u, init) => {
    const s = String(u);
    if (s.includes('generativelanguage.googleapis.com')) {
      return geminiHandler ? geminiHandler(s, init) : new Response('{}', { status: 200 });
    }
    return new Response(JSON.stringify({ keys: [jwk, jwkOther] }), { status: 200 });
  };
  const baseOpts = { fetcher: makeFetcher() };
  const authHdr = { Authorization: `Bearer ${token}`, Origin: 'https://pure-water-ska.github.io' };

  // 1a. Auth guard
  const unauthRes = await handleRequest(new Request('https://w.test/orgs/main/ocr-config'), env, baseOpts);
  t('GET /ocr-config without Bearer token returns 401', unauthRes.status === 401);

  // 1b. Unconfigured status
  const cfg0Res = await handleRequest(new Request('https://w.test/orgs/main/ocr-config', { headers: authHdr }), env, baseOpts);
  const cfg0 = await cfg0Res.json();
  t('Initial GET /ocr-config returns configured:false, source:none', cfg0Res.status === 200 && cfg0.configured === false && cfg0.source === 'none');

  // 1c. POST /ocr-slip without key -> 400
  const slipNoKey = await handleRequest(new Request('https://w.test/orgs/main/ocr-slip', {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: 'data:image/jpeg;base64,/9j/4AAQ' }),
  }), env, baseOpts);
  t('POST /ocr-slip returns 400 when no Gemini key is configured', slipNoKey.status === 400);

  // 1d. PUT /ocr-config rejects invalid key when test ping fails
  const badKeyRes = await handleRequest(new Request('https://w.test/orgs/main/ocr-config', {
    method: 'PUT',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: 'AIzaSyFAKEKEY_INVALID_1234', test: true }),
  }), env, {
    fetcher: makeFetcher(async () => new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 400 })),
  });
  t('PUT /ocr-config rejects invalid key on failed Gemini test ping and does not persist', badKeyRes.status === 400 && d1.secrets.size === 0);

  // 1e. PUT /ocr-config succeeds with valid key test ping
  const secretKey = 'AIzaSyRealSecretTestKey9876WXYZ';
  let pingedUrl = '';
  const saveKeyRes = await handleRequest(new Request('https://w.test/orgs/main/ocr-config', {
    method: 'PUT',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: secretKey, test: true }),
  }), env, {
    fetcher: makeFetcher(async (u) => { pingedUrl = u; return new Response(JSON.stringify({ name: 'models/gemini-2.5-flash' }), { status: 200 }); }),
  });
  const saveKeyJson = await saveKeyRes.json();
  t('PUT /ocr-config saves key to D1 after live model ping', saveKeyRes.status === 200 && saveKeyJson.configured === true && saveKeyJson.tail === 'WXYZ' && saveKeyJson.tested === true && pingedUrl.includes('gemini-2.5-flash'));

  // 1f. Write-only security check: GET never leaks full API key
  const cfg1Res = await handleRequest(new Request('https://w.test/orgs/main/ocr-config', { headers: authHdr }), env, baseOpts);
  const cfg1Text = await cfg1Res.text();
  const cfg1 = JSON.parse(cfg1Text);
  t('GET /ocr-config is write-only (shows tail WXYZ, never leaks API key)', cfg1.configured === true && cfg1.tail === 'WXYZ' && cfg1.source === 'd1' && !cfg1Text.includes(secretKey));

  // 1g. Org isolation check
  const cfgOtherRes = await handleRequest(new Request('https://w.test/orgs/other/ocr-config', {
    headers: { Authorization: `Bearer ${tokenOther}` },
  }), env, baseOpts);
  const cfgOther = await cfgOtherRes.json();
  t('D1 org_secrets are isolated per orgId', cfgOtherRes.status === 200 && cfgOther.configured === false);

  // 1h. POST /ocr-slip calls Gemini 2.5 Flash Vision and returns normalized data
  let capturedGeminiBody = null;
  const slipOkRes = await handleRequest(new Request('https://w.test/orgs/main/ocr-slip', {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imageBase64: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      accounts: [{ bank: 'กสิกรไทย (KBANK)', name: 'บจก.เพียววอเตอร์', number: '123-4-56789-0' }],
    }),
  }), env, {
    fetcher: makeFetcher(async (u, init) => {
      capturedGeminiBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                amount: 3450.5,
                dateISO: '2026-12-31',
                timeHHMM: '14:25',
                sourceBankCode: 'scb',
                destBankCode: 'kbank',
                destAccountName: 'บจก.เพียววอเตอร์',
                destAccountDigits: '6789',
                transRef: '20261231142500SCB999',
              }),
            }],
          },
        }],
      }), { status: 200 });
    }),
  });
  const slipOk = await slipOkRes.json();
  t('POST /ocr-slip normalizes Gemini Vision JSON response', slipOkRes.status === 200 && slipOk.engine === 'gemini' && slipOk.data.amount === 3450.5 && slipOk.data.dateISO === '2026-12-31' && slipOk.data.timeHHMM === '14:25' && slipOk.data.sourceBankCode === 'SCB' && slipOk.data.destBankCode === 'KBANK' && slipOk.data.transRef === '20261231142500SCB999');
  t('POST /ocr-slip forwards inline image & receiver account hints to Gemini', capturedGeminiBody?.contents?.[0]?.parts?.[1]?.inlineData?.data === '/9j/4AAQSkZJRg==' && capturedGeminiBody?.contents?.[0]?.parts?.[0]?.text.includes('123-4-56789-0'));

  // 1i. POST /ocr-slip handles malformed Gemini JSON with 502
  const slipBadRes = await handleRequest(new Request('https://w.test/orgs/main/ocr-slip', {
    method: 'POST',
    headers: { ...authHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: 'data:image/jpeg;base64,/9j/4AAQ' }),
  }), env, {
    fetcher: makeFetcher(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'not valid json {{{' }] } }] }), { status: 200 })),
  });
  t('POST /ocr-slip returns 502 on unparseable AI response', slipBadRes.status === 502);

  // 1j. DELETE /ocr-config removes D1 key and falls back to env.GEMINI_API_KEY when present
  const delRes = await handleRequest(new Request('https://w.test/orgs/main/ocr-config', {
    method: 'DELETE',
    headers: authHdr,
  }), { ...env, GEMINI_API_KEY: 'AIzaSyEnvFallbackKey7777' }, baseOpts);
  const delJson = await delRes.json();
  t('DELETE /ocr-config removes D1 key and falls back to env secret if configured', delRes.status === 200 && delJson.configured === true && delJson.source === 'env' && delJson.tail === '7777');

  const cfgAfterDel = await (await handleRequest(new Request('https://w.test/orgs/main/ocr-config', { headers: authHdr }), env, baseOpts)).json();
  t('Without env secret, DELETE leaves org unconfigured (offline-only)', cfgAfterDel.configured === false && cfgAfterDel.source === 'none');

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n[2] Client slip-ocr.js (Mini-QR TLV, Thai OCR parser, account match, duplicate ref)');
  const store = new Map();
  const paymentsFixture = [
    { id: 'pay-1', invoiceNumber: 'INV-2569-0100', amount: 1250, payDate: '2026-12-30', slipRef: '01505814320000012345', cancelled: false },
    { id: 'pay-2', invoiceNumber: 'INV-2569-0101', amount: 500,  payDate: '2026-12-30', slipRef: 'CANCELLEDREF999999', cancelled: true },
  ];
  const savedAccounts = [
    { bank: 'กสิกรไทย (KBANK)', name: 'บจก. เพียววอเตอร์ สงขลา', accountNo: '012-3-45678-9' },
    { bank: 'ไทยพาณิชย์ (SCB)', name: 'นายสมชาย น้ำดื่ม', accountNo: '405-9-87654-3' },
    { bank: 'กรุงไทย (KTB)',    name: 'บจก. เพียววอเตอร์ (ออมทรัพย์)', accountNo: '901-0-11223-4' },
  ];
  const sandbox = {
    window: {},
    localStorage: {
      getItem: k => store.has(k) ? store.get(k) : null,
      setItem: (k, v) => store.set(k, String(v)),
    },
    Utils: {
      BANKS: [
        { code: 'KBANK', name: 'กสิกรไทย (KBANK)' },
        { code: 'SCB',   name: 'ไทยพาณิชย์ (SCB)' },
        { code: 'KTB',   name: 'กรุงไทย (KTB)' },
        { code: 'BBL',   name: 'กรุงเทพ (BBL)' },
        { code: 'BAY',   name: 'กรุงศรีอยุธยา (BAY)' },
        { code: 'TTB',   name: 'ทหารไทยธนชาต (TTB)' },
      ],
    },
    DB: {
      getPayments: () => paymentsFixture,
      getTransferAccounts: () => savedAccounts,
    },
    FIREBASE_CONFIG: { orgId: 'main' },
    fetch: async (url, init) => {
      // Route client calls directly into the real Worker handleRequest!
      const req = new Request(url, init);
      return handleRequest(req, { ...env, GEMINI_API_KEY: 'AIzaSyClientTest9999' }, {
        fetcher: makeFetcher(async () => new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"amount": 2500, "dateISO": "2026-12-31", "timeHHMM": "10:15", "sourceBankCode": "KBANK", "destBankCode": "SCB", "destAccountDigits": "7654", "transRef": "REFCLIENT888888"}' }] } }],
        }), { status: 200 })),
      });
    },
  };
  sandbox.window = sandbox;
  sandbox.window.R2 = {
    WORKER_URL: 'https://w.test',
    orgId: () => 'main',
    getAuthToken: async () => token,
  };
  vm.createContext(sandbox);
  vm.runInContext(read('slip-ocr.js'), sandbox);
  const SlipOCR = sandbox.window.SlipOCR;

  // 2a. BOT Mini-QR TLV tests
  const qrKbank = SlipOCR.parseThaiSlipQr(makeBotSlipQr('004', '01505814320000012345'));
  const qrScb   = SlipOCR.parseThaiSlipQr(makeBotSlipQr('014', '20261231000099887766'));
  const qrKtb   = SlipOCR.parseThaiSlipQr(makeBotSlipQr('006', 'KTBREF202612310001'));
  const qrBbl   = SlipOCR.parseThaiSlipQr(makeBotSlipQr('002', 'BBL20261231999999'));
  const qrBad   = SlipOCR.parseThaiSlipQr('https://example.com/not-a-slip');
  t('parseThaiSlipQr decodes KBANK (004) + exact transRef', qrKbank.valid && qrKbank.sourceBankCode === 'KBANK' && qrKbank.transRef === '01505814320000012345');
  t('parseThaiSlipQr decodes SCB (014), KTB (006), BBL (002)', qrScb.sourceBankCode === 'SCB' && qrKtb.sourceBankCode === 'KTB' && qrBbl.sourceBankCode === 'BBL');
  t('parseThaiSlipQr rejects non-BOT QR payloads', qrBad.valid === false);

  // 2b. Thai OCR text parser tests (K+ 2-digit BE year + fee 0.00 + Thai time)
  const kplusSlip = `
    โอนเงินสำเร็จ
    31 ธ.ค. 69 14:32 น.
    K+ กสิกรไทย
    นายลูกค้า ใจดี
    xxx-x-x1111-x
    ไปยัง บจก. เพียววอเตอร์ สงขลา
    ธ.กสิกรไทย
    xxx-x-x5678-x
    เลขที่รายการ 01636514320000099887
    จำนวน 1,250.50 บาท
    ค่าธรรมเนียม 0.00 บาท
  `;
  const p1 = SlipOCR.parseThaiSlipText(kplusSlip);
  t('parseThaiSlipText parses K+ slip (amount 1250.5, skips 0.00 fee, 2-digit BE 69 -> 2026-12-31, 14:32, dest 5678)',
    p1.amount === 1250.5 && p1.dateISO === '2026-12-31' && p1.dateBE === '31/12/2569' &&
    p1.timeHHMM === '14:32' && p1.sourceBankCode === 'KBANK' && p1.destAccountDigits === '5678' &&
    p1.transRef === '01636514320000099887');

  // 2c. SCB slip with 4-digit BE year, Thai digits, dot-time "09.15 น."
  const scbSlip = `
    SCB ไทยพาณิชย์
    โอนเงินสำเร็จ
    ๑๕ พฤศจิกายน ๒๕๖๙ - 09.15 น.
    รหัสอ้างอิง: 20261115SCB0012345
    จาก นาย ก.
    xxxx-9999
    ไปยัง นายสมชาย น้ำดื่ม
    ไทยพาณิชย์
    xxxx-7654
    จำนวนเงิน 4,800.00
    ค่าธรรมเนียม 0.00
  `;
  const p2 = SlipOCR.parseThaiSlipText(scbSlip);
  t('parseThaiSlipText parses SCB slip with Thai digits, full Thai month, and 09.15 น.',
    p2.amount === 4800 && p2.dateISO === '2026-11-15' && p2.dateBE === '15/11/2569' &&
    p2.timeHHMM === '09:15' && p2.sourceBankCode === 'SCB' && p2.destAccountDigits === '7654');

  // 2d. Destination account matching
  const m1 = SlipOCR.matchTransferAccount(p1, savedAccounts);
  const m2 = SlipOCR.matchTransferAccount(p2, savedAccounts);
  const mBankOnly = SlipOCR.matchTransferAccount({ destBankCode: 'KTB' }, savedAccounts);
  const mAmbiguous = SlipOCR.matchTransferAccount({ destBankCode: 'KBANK' }, [
    { bank: 'กสิกรไทย (KBANK)', name: 'บัญชี 1', accountNo: '111-1111' },
    { bank: 'กสิกรไทย (KBANK)', name: 'บัญชี 2', accountNo: '222-2222' },
  ]);
  t('matchTransferAccount matches saved accounts by masked digits (KBANK #0 & SCB #1)', m1?.index === 0 && m2?.index === 1);
  t('matchTransferAccount matches unique bank fallback (KTB #2) and rejects ambiguous bank-only match', mBankOnly?.index === 2 && mAmbiguous === null);

  // 2e. Duplicate slip ref detection & bank code -> select value mapping
  const dupHit = SlipOCR.findDuplicateSlipRef('01505814320000012345');
  const dupSelf = SlipOCR.findDuplicateSlipRef('01505814320000012345', 'pay-1');
  const dupCancelled = SlipOCR.findDuplicateSlipRef('CANCELLEDREF999999');
  t('findDuplicateSlipRef flags active duplicate, ignores self and cancelled payments', dupHit?.invoiceNumber === 'INV-2569-0100' && dupSelf === null && dupCancelled === null);
  t('bankCodeToSelectValue maps KBANK -> กสิกรไทย (KBANK)', SlipOCR.bankCodeToSelectValue('KBANK') === 'กสิกรไทย (KBANK)');

  // 2f. Offline-first default preference & live client-to-worker Gemini call
  t('shouldPreferAi defaults to false (offline-first priority)', SlipOCR.shouldPreferAi() === false);
  SlipOCR.setPreferAi(true);
  t('setPreferAi persists user opt-in preference', SlipOCR.shouldPreferAi() === true);
  SlipOCR.setPreferAi(false);

  const clientCfg = await SlipOCR.getConfig();
  const clientScan = await SlipOCR.scanWithGemini('data:image/jpeg;base64,/9j/4AAQ', { accounts: savedAccounts });
  t('Client SlipOCR.getConfig & scanWithGemini round-trip cleanly through Worker',
    clientCfg.configured === true && clientScan.ok === true && clientScan.engine === 'gemini' &&
    clientScan.data.amount === 2500 && clientScan.data.dateBE === '31/12/2569' && clientScan.matchedAccount?.index === 1);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n[3] App Wiring Checks');
  const jsQrStat = fs.statSync(path.join(DIR, 'vendor/jsQR.js'));
  const payHtml = read('payments.html');
  const setHtml = read('settings.html');
  const setJs = read('settings.js');
  const swJs = read('sw.js');
  const bumpJs = read('scripts/bump-version.js');
  const schemaSql = read('cloudflare-worker/schema.sql');

  t('vendor/jsQR.js is bundled locally (>50 KB)', jsQrStat.size > 50000, `${jsQrStat.size} bytes`);
  t('payments.html loads vendor/jsQR.js & slip-ocr.js', payHtml.includes('./vendor/jsQR.js') && /slip-ocr\.js\?v=/.test(payHtml));
  t('payments.html wires OCR controls in both single & multi-bill modals',
    payHtml.includes('id="paySlipPreferAi"') && payHtml.includes('id="paySlipOcrBar"') &&
    payHtml.includes('id="multiSlipPreferAi"') && payHtml.includes('id="multiSlipOcrBar"') &&
    payHtml.includes("runSlipOcr('single'") && payHtml.includes("runSlipOcr('multi'"));
  t('payments.html stores slipRef in both collectPaymentData & saveMultiPay',
    (payHtml.match(/slipRef:/g) || []).length >= 2);
  t('settings.html has admin-only #geminiOcrCard and loads slip-ocr.js',
    setHtml.includes('id="geminiOcrCard"') && setHtml.includes('id="geminiApiKeyInput"') &&
    setHtml.includes('saveGeminiOcrKey()') && setHtml.includes('deleteGeminiOcrKey()') && /slip-ocr\.js\?v=/.test(setHtml));
  t('settings.js defines Gemini config handlers once (no duplicates)',
    (setJs.match(/async function refreshGeminiOcrConfig\(/g) || []).length === 1 &&
    setJs.includes('async function saveGeminiOcrKey(') && setJs.includes('async function deleteGeminiOcrKey('));
  t('sw.js precaches ./vendor/jsQR.js and Network-Firsts /slip-ocr.js',
    swJs.includes("'./vendor/jsQR.js'") && swJs.includes("'/slip-ocr.js'"));
  t('scripts/bump-version.js includes slip-ocr.js in BUST_FILES', bumpJs.includes("'slip-ocr.js'"));
  t('cloudflare-worker/schema.sql defines org_secrets table', /CREATE TABLE IF NOT EXISTS org_secrets/i.test(schemaSql));

  console.log(`\n═══════════════════════════════════════════════════`);
  console.log(`  test-slip-ocr.js:  ${pass} passed, ${fail} failed`);
  console.log(`═══════════════════════════════════════════════════\n`);
  process.exit(fail ? 1 : 0);
})();
