// test-invoice-footer-counts.js — run:  node test-invoice-footer-counts.js
//
// Verifies Option 1 invoice footer logic in invoice-create.html:
//   1. _versionPrintCount() uses versionPrintCount when present, falling back to printCount for legacy docs.
//   2. Full print/view/edit lifecycle:
//      - 1st print of original: paper has NO พิมพ์ซ้ำ; View after 1st print ALSO has NO พิมพ์ซ้ำ.
//      - 2nd print of original: paper shows พิมพ์ซ้ำครั้งที่ 1; View shows พิมพ์ซ้ำครั้งที่ 1.
//      - Edit #1 resets versionPrintCount to 0 while keeping lifetime printCount & printHistory.
//      - 1st print of Edit #1: paper & PDF BOTH show แก้ไขแล้ว 1 ครั้ง with NO พิมพ์ซ้ำ.
//      - 2nd print of Edit #1: paper & View show แก้ไขแล้ว 1 ครั้ง + พิมพ์ซ้ำครั้งที่ 1.
//   3. saveInvoiceEdit() passes currentInvNum to PdfGen.run() with _E{editCount}_P1.pdf filename.
//   4. doPrint() refreshes renderPreview() immediately after window.print().

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = __dirname;
let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};

const html = fs.readFileSync(path.join(DIR, 'invoice-create.html'), 'utf8');

function sliceFn(src, sig) {
  const start = src.indexOf(sig);
  if (start < 0) throw new Error('Function not found: ' + sig);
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

const helperSrc = sliceFn(html, 'function _versionPrintCount(page) {');
const _dpStart = html.indexOf('async function doPrint(opts = {}) {');
const _dpEnd = html.indexOf('async function deleteThis()', _dpStart);
const doPrintSrc = html.slice(_dpStart, _dpEnd).trim();
const _bpStart = html.indexOf("function buildInvoicePage(page, cust, cfg, pageNum, totalPages, copyType = '', reprintCount = 0, editCount = 0) {");
const _bpEnd = html.indexOf('// Scale each printed .inv-page', _bpStart);
const buildPageSrc = html.slice(_bpStart, _bpEnd).trim();

(async () => {
  console.log('\n── 1. _versionPrintCount() helper & legacy fallback ──');
  const _versionPrintCount = vm.runInNewContext(`(${helperSrc})`);
  t('returns versionPrintCount=0 even when lifetime printCount=3 (post-edit)',
    _versionPrintCount({ printCount: 3, versionPrintCount: 0 }) === 0);
  t('returns versionPrintCount=2 when present',
    _versionPrintCount({ printCount: 5, versionPrintCount: 2 }) === 2);
  t('legacy invoice without versionPrintCount falls back to printCount',
    _versionPrintCount({ printCount: 2 }) === 2);
  t('missing/null page returns 0', _versionPrintCount(null) === 0 && _versionPrintCount({}) === 0);

  console.log('\n── 2. Full print / view / edit lifecycle using real doPrint() + buildInvoicePage() ──');
  const invoices = [{
    id: 'pg1',
    invoiceNumber: '301269-001',
    page: 1,
    totalPages: 1,
    customerId: 'C1',
    items: [{ name: 'น้ำดื่ม', qty: 10, unitSize: 12, remainder: 0, price: 30, total: 300 }],
    totalAmount: 300,
    createdAt: '2026-12-30T00:00:00.000Z',
    issuedAt: '2026-12-30T09:00:00.000Z',
    printCount: 0,
    versionPrintCount: 0,
    printHistory: [],
    editCount: 0,
    editHistory: [],
  }];
  const printedHtmls = [];
  const pdfRuns = [];
  let previewRefreshCount = 0;

  const ctx = {
    ROWS_PER_PAGE: 14,
    currentInvNum: '301269-001',
    session: { userId: 'u1', username: 'aing', name: 'Aing' },
    document: {
      getElementById: id => ({
        set innerHTML(v) { if (id === 'printArea') printedHtmls.push(v); },
      }),
    },
    window: {
      print() {},
      Sync: { flushNow() {} },
    },
    sessionStorage: { getItem: () => null, removeItem() {} },
    DB: {
      getCurrentPagesByNumber: () => invoices.map(x => ({ ...x })),
      getSettings: () => ({ companyName: 'Pure Water', address: '', phone: '' }),
      getCustomers: () => [{ id: 'C1', name: 'ร้าน ก' }],
      updateInvoice: (id, patch) => {
        const rec = invoices.find(x => x.id === id);
        if (rec) Object.assign(rec, patch);
      },
      logActivity() {},
      logError() {},
    },
    Utils: {
      apTrace() {},
      showAlert() {},
      formatDateTH: () => '30/12/2569',
      formatDateTimeTH: () => '30/12/2569 09:00',
      formatNumber: n => String(n),
      numberToThaiWords: () => 'สามร้อยบาทถ้วน',
    },
    PdfGen: {
      sanitize: s => String(s || '').replace(/\s+/g, '_'),
      run: async (body, fn, invNum) => { pdfRuns.push({ body, fn, invNum }); },
    },
    _fitPrintPages() {},
    renderPreview() { previewRefreshCount++; },
    Date, Array, Object, JSON, Math, Number, String, Promise, setTimeout,
  };
  vm.runInNewContext(`${helperSrc}\n${buildPageSrc}\n${doPrintSrc}\nthis.doPrint = doPrint; this.buildInvoicePage = buildInvoicePage;`, ctx);

  // Print #1 of original (editCount=0)
  await ctx.doPrint();
  t('1st print of original: NO พิมพ์ซ้ำ and NO แก้ไขแล้ว on paper',
    !printedHtmls[0].includes('พิมพ์ซ้ำ') && !printedHtmls[0].includes('แก้ไขแล้ว'));
  t('1st print increments printCount=1 & versionPrintCount=1, refreshes preview, PDF is _E0_P1.pdf',
    invoices[0].printCount === 1 && invoices[0].versionPrintCount === 1 &&
    previewRefreshCount === 1 && pdfRuns[0].fn.endsWith('_E0_P1.pdf') && pdfRuns[0].invNum === '301269-001');

  // View screen after 1st print (Math.max(0, versionPrintCount - 1) === 0)
  const viewAfter1 = Math.max(0, _versionPrintCount(invoices[0]) - 1);
  t('View screen after 1st print shows 0 reprints (no misleading พิมพ์ซ้ำครั้งที่ 1)', viewAfter1 === 0);

  // Print #2 of original (reprint #1)
  await ctx.doPrint();
  t('2nd print of original: paper shows พิมพ์ซ้ำครั้งที่ 1 and PDF is _E0_P2.pdf',
    printedHtmls[1].includes('พิมพ์ซ้ำครั้งที่ 1') && !printedHtmls[1].includes('แก้ไขแล้ว') &&
    pdfRuns[1].fn.endsWith('_E0_P2.pdf'));
  const viewAfter2 = Math.max(0, _versionPrintCount(invoices[0]) - 1);
  t('View screen after 2nd print shows พิมพ์ซ้ำครั้งที่ 1', viewAfter2 === 1);

  // Simulate Edit #1 (saveInvoiceEdit preserves printCount=2, resets versionPrintCount=0, editCount=1)
  invoices[0].editCount = 1;
  invoices[0].versionPrintCount = 0;

  // Print #1 of Edit #1
  await ctx.doPrint();
  t('1st print of Edit #1: shows แก้ไขแล้ว 1 ครั้ง ONLY (NO พิมพ์ซ้ำ) and PDF is _E1_P1.pdf',
    printedHtmls[2].includes('แก้ไขแล้ว 1 ครั้ง') && !printedHtmls[2].includes('พิมพ์ซ้ำ') &&
    pdfRuns[2].fn.endsWith('_E1_P1.pdf'));
  t('lifetime printCount incremented to 3 while versionPrintCount=1, printHistory tagged editCount=1',
    invoices[0].printCount === 3 && invoices[0].versionPrintCount === 1 &&
    invoices[0].printHistory[2].editCount === 1);
  t('View screen after 1st print of Edit #1 shows NO พิมพ์ซ้ำ',
    Math.max(0, _versionPrintCount(invoices[0]) - 1) === 0);

  // Print #2 of Edit #1
  await ctx.doPrint();
  t('2nd print of Edit #1: shows แก้ไขแล้ว 1 ครั้ง AND พิมพ์ซ้ำครั้งที่ 1, PDF is _E1_P2.pdf',
    printedHtmls[3].includes('แก้ไขแล้ว 1 ครั้ง') && printedHtmls[3].includes('พิมพ์ซ้ำครั้งที่ 1') &&
    pdfRuns[3].fn.endsWith('_E1_P2.pdf') && invoices[0].printCount === 4 && invoices[0].versionPrintCount === 2);

  console.log('\n── 3. Source wiring guards in invoice-create.html ──');
  t('saveInvoice initializes versionPrintCount: 0', /printCount:\s*0,\s*\r?\n\s*versionPrintCount:\s*0/.test(html));
  t('saveInvoiceEdit resets versionPrintCount: 0 while preserving printCount',
    /printCount:\s*meta\.printCount\s*\|\|\s*0,\s*\r?\n\s*versionPrintCount:\s*0/.test(html));
  t('saveInvoiceEdit passes currentInvNum to PdfGen.run() with _E{newEditCount}_P1.pdf',
    html.includes('PdfGen.run(_ePdfBody, _eFn, currentInvNum)') && html.includes('`E${newEditCount}`'));
  t('renderPreview computes reprintCount as Math.max(0, _versionPrintCount(firstPage) - 1)',
    html.includes('Math.max(0, _versionPrintCount(firstPage) - 1)'));
  t('previewInvoice in edit mode previews reprintCount = 0 (clean first print of new revision)',
    html.includes("buildInvoicePage(tempPage, cust, cfg, pi + 1, chunks.length, 'Preview Only', 0, editCount)"));

  console.log('\n── 4. Immutable Per-Revision R2 PDF Archive & Optional Edit Reason ──');
  {
    const imgStoreSrc = fs.readFileSync(path.join(DIR, 'image-store.js'), 'utf8');
    const serverFs = { pdf_pages: {} };
    const serverR2 = {};
    const sbox = {
      window: {},
      console: { log() {}, warn() {}, error() {} },
      FIREBASE_CONFIG: { orgId: 'main' },
      Utils: { uuid: () => 'u1' },
      Sync: {
        ready: true, _orgId: 'main', _deviceId: 'd1', countWrite() {},
        _orgRef: () => ({
          collection: col => ({
            doc: id => ({
              set: async data => { serverFs[col][id] = data; },
            }),
          }),
        }),
      },
      firebase: { auth: () => ({ currentUser: { getIdToken: async () => 'tok' } }) },
      fetch: async (url, init = {}) => {
        const m = /\/orgs\/([^/]+)\/files\/([^/?]+)/.exec(url);
        const id = decodeURIComponent(m[2]);
        const bytes = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
        serverR2[id] = { bytes, filename: decodeURIComponent(init.headers['X-File-Name'] || '') };
        return new Response(JSON.stringify({ ok: true, id, r2Key: `orgs/main/pdf/${id}`, size: bytes.length, mime: init.headers['Content-Type'] }), { status: 200 });
      },
      Blob, Response, Uint8Array, Buffer, atob, btoa,
      setTimeout, clearTimeout, Date, Map, Set, Array, Object, JSON, Math, Number, String, Error, Promise,
      URLSearchParams, encodeURIComponent,
    };
    sbox.window = sbox;
    vm.runInNewContext(imgStoreSrc, sbox);
    const FULL = 'data:image/jpeg;base64,' + Buffer.from('IMG').toString('base64');
    const PDF0 = new Blob([new Uint8Array([1, 2, 3])], { type: 'application/pdf' });
    const PDF1 = new Blob([new Uint8Array([4, 5, 6, 7])], { type: 'application/pdf' });

    // Store E0 then E1 → both stay in R2 without overwriting each other, while Firestore points to E1!
    const r0 = await sbox.Images.storePdf('301269-001', FULL, PDF0, 'Cust_301269-001_E0_P1.pdf', { editCount: 0 });
    const r1 = await sbox.Images.storePdf('301269-001', FULL, PDF1, 'Cust_301269-001_E1_P1.pdf', { editCount: 1 });
    t('storePdf with editCount=0 & editCount=1 keeps BOTH pdf_301269-001_E0 and _E1 in R2',
      r0.r2PdfId === 'pdf_301269-001_E0' && r1.r2PdfId === 'pdf_301269-001_E1' &&
      !!serverR2['pdf_301269-001_E0'] && !!serverR2['pdf_301269-001_E1']);
    t('Firestore pdf_pages/301269-001 points to latest revision (E1)',
      serverFs.pdf_pages['301269-001'].r2PdfId === 'pdf_301269-001_E1' &&
      serverFs.pdf_pages['301269-001'].editCount === 1);

    // Backwards compatibility: omitting editCount still writes legacy pdf_{invNum}
    const rLeg = await sbox.Images.storePdf('301269-002', FULL, PDF0, '301269-002.pdf');
    t('storePdf without editCount stays backwards-compatible (pdf_301269-002)',
      rLeg.r2PdfId === 'pdf_301269-002' && !!serverR2['pdf_301269-002']);

    // UI wiring: optional edit reason input + buildHistorySection PDF download buttons
    t('Edit mode renders optional #invEditReason input with quick chips',
      html.includes('id="invEditReason"') && html.includes('ไม่บังคับ'));
    t('saveInvoiceEdit records optional reason, previousPdfId, previousPdfFilename in editHistory',
      html.includes('reason:              editReason') &&
      html.includes('previousPdfId:       _prevPdfId') &&
      html.includes('previousPdfFilename: _prevPdfFn'));

    const _bhStart = html.indexOf('function buildHistorySection(page) {');
    const _bhEnd = html.indexOf('// ── PREVIEW / PRINT RENDER', _bhStart);
    const bhSrc = html.slice(_bhStart, _bhEnd).trim();
    const bhCtx = {
      Utils: { formatDateTimeTH: () => '30/12/2569 15:10', formatNumber: n => String(n) },
      parseFloat, String,
    };
    const buildHistorySection = vm.runInNewContext(`(${bhSrc})`, bhCtx);
    const histHtml = buildHistorySection({
      id: 'p1',
      totalAmount: 3100,
      editCount: 1,
      printCount: 2,
      latestPdfId: 'pdf_301269-001_E1',
      latestPdfFilename: 'Cust_301269-001_E1_P1.pdf',
      editHistory: [{
        at: '2026-12-30T08:10:00Z',
        by: 'Joe',
        byUser: 'joe',
        reason: 'แก้ราคาต่อหน่วย',
        previousEditCount: 0,
        previousPdfId: 'pdf_301269-001_E0',
        previousPdfFilename: 'Cust_301269-001_E0_P1.pdf',
        previous: { totalAmount: 3200, items: [{ name: 'น้ำดื่ม', qty: 10, total: 3200 }] },
      }],
      printHistory: [{ at: '2026-12-30T08:11:00Z', by: 'Joe', byUser: 'joe', editCount: 1 }],
    });
    t('buildHistorySection renders optional reason + PDF เดิม (E0) + PDF ล่าสุด (E1) buttons',
      histHtml.includes('เหตุผล: แก้ราคาต่อหน่วย') &&
      histHtml.includes("downloadRevisionPdf('pdf_301269-001_E0'") &&
      histHtml.includes('PDF เดิม (E0)') &&
      histHtml.includes("downloadRevisionPdf('pdf_301269-001_E1'") &&
      histHtml.includes('PDF ล่าสุด (E1)'));
  }

  console.log(`\nResult: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
