// test-report-by-bank-account.js — v1.0.273
//
// A reports tab grouping money RECEIVED in the period by the account it landed in.
//
// Built on paymentsInRange, which already drops cancelled payments, pending cheques and
// non-cash settlements (write-offs, carry-forwards) — so it is cash in hand, not invoices
// raised. Cash and cheques carry no account at all, so they get their own row instead of
// being dropped: without it the total would silently disagree with the ยอดชำระ summary
// directly above it, which is the kind of discrepancy that surfaces months later in a
// reconciliation.
//
// Two defects here were found only by running it against the real data, after the
// source-level reasoning looked fine:
//
//   1. The account lookup was keyed by NAME. Live data has "บัณฑิต" holding three
//      accounts — ออมสิน, กสิกรไทย and ไทยพาณิชย์ — with payments against all three, so
//      every one of them resolved to whichever was last in the list.
//   2. Every configured account has accountNo: '', and the code treated "no number
//      recorded" as "not in the account list", flagging all six accounts as missing.
//
// Run: node test-report-by-bank-account.js

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (name, cond, shown) => {
  if (cond) { pass++; console.log('  PASS  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
  else { fail++; console.log('  FAIL  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
};
const section = s => console.log('\n' + s);

const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const src = read('reports.html');
const codeOf = s => s.split(/\r?\n/).filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

// ── the real renderByBankAccount, lifted with stubs for everything it touches ──
function build(accounts) {
  const start = src.indexOf('function renderByBankAccount(');
  const end = src.indexOf('// ── 6. รายยี่ห้อ');
  if (start < 0 || end < 0 || end < start) throw new Error('renderByBankAccount not found');
  const captured = { groups: {}, headers: null, rows: null, footer: null, html: '' };
  const ctx = {
    DB: { getTransferAccounts: () => accounts },
    Utils: { getBankName: v => v, formatNumber: n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) },
    esc: s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    fmt: n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    pctBadge: p => '<b>' + p + '%</b>',
    tableHtml: (h, r, f) => { captured.headers = h; captured.rows = r; captured.footer = f; return '[TABLE]'; },
  };
  const fn = new Function('DB', 'Utils', 'esc', 'fmt', 'pctBadge', 'tableHtml', 'reportGroups',
    src.slice(start, end) + '\nreturn renderByBankAccount;'
  )(ctx.DB, ctx.Utils, ctx.esc, ctx.fmt, ctx.pctBadge, ctx.tableHtml, captured.groups);
  return (payments) => {
    const area = { set innerHTML(v) { captured.html = v; }, get innerHTML() { return captured.html; } };
    fn(payments, [], area);
    return captured;
  };
}

const pay = (amount, accountName, destBank, extra) =>
  Object.assign({ id: 'p' + Math.random(), amount, accountName, destBank, invoiceNumber: 'X', customerId: 'c' }, extra || {});

section('money is grouped by the account it landed in');
{
  const run = build([]);
  const r = run([
    pay(100, 'บัณฑิต', 'ออมสิน (GSB)'),
    pay(50, 'บัณฑิต', 'ออมสิน (GSB)'),
    pay(25, 'ดวงรัตน์', 'กรุงไทย (KTB)'),
  ]);
  t('one row per account', r.rows.length === 2, r.rows.length);
  t('…biggest first', r.rows[0][0].includes('บัณฑิต') && r.rows[1][0].includes('ดวงรัตน์'));
  t('counts are per account', r.rows[0][2] === 2 && r.rows[1][2] === 1);
  t('amounts are summed', r.rows[0][3] === '150.00', r.rows[0][3]);
  t('the footer totals every row', r.footer[2] === 3 && r.footer[3] === '175.00', r.footer);
  t('…and has a cell per header', r.footer.length === r.headers.length, { f: r.footer.length, h: r.headers.length });
}

section('one name, several banks — the bug the real data exposed');
{
  // "บัณฑิต" genuinely holds three accounts at three banks, with payments against all
  // three. Grouping or looking up by NAME alone merges or misresolves them.
  const accounts = [
    { name: 'บัณฑิต', bank: 'ออมสิน (GSB)', accountNo: '020-1-11111-1' },
    { name: 'บัณฑิต', bank: 'กสิกรไทย (KBANK)', accountNo: '111-2-22222-2' },
    { name: 'บัณฑิต', bank: 'ไทยพาณิชย์ (SCB)', accountNo: '222-3-33333-3' },
  ];
  const r = build(accounts)([
    pay(300, 'บัณฑิต', 'ออมสิน (GSB)'),
    pay(200, 'บัณฑิต', 'กสิกรไทย (KBANK)'),
  ]);
  t('the same name stays SPLIT by bank', r.rows.length === 2, r.rows.length);
  t('each row names its own bank',
    r.rows[0][1] === 'ออมสิน (GSB)' && r.rows[1][1] === 'กสิกรไทย (KBANK)', r.rows.map(x => x[1]));
  // The lookup must match on bank too, or each row shows the wrong account number.
  t('the GSB row shows the GSB number', r.rows[0][0].includes('020-1-11111-1'), r.rows[0][0]);
  t('the KBANK row shows the KBANK number', r.rows[1][0].includes('111-2-22222-2'), r.rows[1][0]);
  t('neither borrows the other\'s number',
    !r.rows[0][0].includes('111-2-22222-2') && !r.rows[1][0].includes('020-1-11111-1'));
}

section('"no number recorded" is not "not in the list"');
{
  // Every account in the live data has accountNo: ''. Treating that as missing flagged
  // all six configured accounts as unknown.
  const r = build([{ name: 'หสม.', bank: 'กรุงไทย (KTB)', accountNo: '' }])(
    [pay(10, 'หสม.', 'กรุงไทย (KTB)')]);
  t('an account with no number is NOT flagged missing',
    !r.rows[0][0].includes('ไม่พบในรายการบัญชี'), r.rows[0][0]);

  const r2 = build([{ name: 'อื่น', bank: 'กรุงไทย (KTB)', accountNo: '1' }])(
    [pay(10, 'ชื่อที่ไม่มีในรายการ', 'กรุงไทย (KTB)')]);
  t('a name genuinely absent IS flagged',
    r2.rows[0][0].includes('ไม่พบในรายการบัญชี'), r2.rows[0][0]);

  // With no list configured at all there is nothing to be missing from.
  const r3 = build([])([pay(10, 'ใครสักคน', 'กรุงไทย (KTB)')]);
  t('with no accounts configured, nothing is flagged',
    !r3.rows[0][0].includes('ไม่พบในรายการบัญชี'), r3.rows[0][0]);
}

section('cash keeps the total honest');
{
  const r = build([])([
    pay(100, 'บัณฑิต', 'ออมสิน (GSB)'),
    pay(400, '', ''),            // cash — no account
    pay(10, null, null),         // cheque — fields absent
  ]);
  const cashRow = r.rows.find(x => x[0].includes('เงินสด'));
  t('cash gets its own row', !!cashRow, r.rows.map(x => x[0]));
  t('…and is not attributed to a bank', cashRow[1].includes('—'));
  t('…with every account-less payment in it', cashRow[2] === 2, cashRow[2]);
  t('the grand total covers cash as well as banks', r.footer[3] === '510.00', r.footer[3]);
  t('the caption says cash is included', /เงินสด\/ไม่ผ่านบัญชี/.test(r.html), r.html);
  t('…and counts only real accounts as accounts', /— 1 บัญชี/.test(r.html), r.html);
}

section('drill-through');
{
  const r = build([])([
    pay(100, 'บัณฑิต', 'ออมสิน (GSB)'),
    pay(50, 'ดวงรัตน์', 'กรุงไทย (KTB)'),
    pay(400, '', ''),
  ]);
  t('every row is drillable', r.rows.every(x => x._drill), r.rows.map(x => x._drill));
  // The key lands inside onclick="drillDown('…')". Account names are user-entered and
  // may contain a quote, so the key must be an index, never the name.
  t('drill keys are indexes, not names', r.rows.every(x => /^bank\d+$/.test(x._drill)), r.rows.map(x => x._drill));
  t('…so a quote in a name cannot break the markup',
    build([])([pay(1, "O'Brien \"x\"", 'KTB')]).rows[0]._drill === 'bank0');
  t('each group carries its own payments',
    r.groups[r.rows[0]._drill].payments.length === 1 &&
    r.groups[r.rows.find(x => x[0].includes('เงินสด'))._drill].payments.length === 1);
  // Not r.groups['bank0']: rows sort by AMOUNT, and here the cash row is the largest.
  const bandit = r.rows.find(x => x[0].includes('บัณฑิต'));
  t('the group label names account and bank',
    /บัณฑิต · ออมสิน/.test(r.groups[bandit._drill].label), r.groups[bandit._drill].label);
  t('the cash group is labelled plainly',
    /^เงินสด \/ ไม่ผ่านบัญชี$/.test(r.groups[r.rows.find(x => x[0].includes('เงินสด'))._drill].label));
}

section('a name is never injected raw into the table');
{
  const r = build([])([pay(1, '<img src=x onerror=alert(1)>', '<b>bank</b>')]);
  t('the account name is escaped', !/<img/.test(r.rows[0][0]), r.rows[0][0].slice(0, 60));
  t('the bank is escaped', !/<b>/.test(r.rows[0][1]), r.rows[0][1]);
}

section('empty period');
{
  const r = build([])([]);
  t('says so rather than drawing an empty table', /ไม่มีรายการชำระ/.test(r.html));
  t('…and renders no table', r.rows === null);
}

section('the tab is wired up');
{
  const code = codeOf(src);
  t('a บัญชีรับเงิน tab button exists', /switchTab\('bank',this\)/.test(code));
  t('renderTab routes to it', /currentTab==='bank'\)\s*renderByBankAccount\(paymentsInRange/.test(code));
  // It is payment-based, so an empty INVOICE list must not blank it: money can arrive in
  // a period against invoices raised earlier, which is the case the report is for.
  t('an empty invoice list does not blank it',
    /currentTab !== 'payment' && currentTab !== 'bank'/.test(code));
}

section('tableHtml no longer eats the last column (shipped bug)');
{
  // Every drillable row lost its final cell: the filter dropped index length-1 whenever
  // _drill was set — but _drill is a PROPERTY, never an element, so it never occupied a
  // slot and the filter could only delete a real column. Measured in the browser on
  // รายเดือน: 6 headers, 5 cells, %ชำระ blank in month, year, customer, shipping,
  // payment, brand and paybehavior alike.
  const code = codeOf(src);
  t('the cell-dropping filter is gone', !/r\.filter\(\(_,i\)=>i!==r\.length-1/.test(code));
  t('every cell is rendered', /const trs = rows\.map\(r=>`<tr[\s\S]{0,200}?r\.map\(\(c,i\)=>/.test(code));
  t('drill-down still fires from the row', /onclick="drillDown\('\$\{r\._drill\}'\)"/.test(code));

  // Prove it on the real helper rather than by reading it.
  const s = src.indexOf('function tableHtml(');
  const e = src.indexOf('// ── 1. รายเดือน');
  const tableHtml = new Function(src.slice(s, e) + '\nreturn tableHtml;')();
  const row = ['a', 'b', 'c', 'd', 'e', '<b>90%</b>'];
  row._drill = 'k';
  const html = tableHtml([{ label: '1' }, { label: '2' }, { label: '3' }, { label: '4' }, { label: '5' }, { label: '6' }], [row]);
  const tds = (html.match(/<td /g) || []).length;
  t('a 6-cell drillable row renders 6 cells', tds === 6, tds);
  t('…including the last one', /<b>90%<\/b>/.test(html));
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
