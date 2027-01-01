// test-punch-center-mark.js — run:  node test-punch-center-mark.js
//
// Verifies Style A (vertical tick |) top-center hole-puncher alignment mark on
// both A5 printouts (invoice-create.html + payments.html) and PDF output with
// guaranteed zero layout shift inside the existing 6mm / 8mm top margins.

const fs = require('fs');
const path = require('path');

const DIR = __dirname;
let pass = 0, fail = 0;
const t = (label, cond, detail) => {
  cond ? pass++ : fail++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
};
const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');

const css = read('style.css');
const inv = read('invoice-create.html');
const pay = read('payments.html');

console.log('\n[1] style.css (.punch-center-mark screen + @media print rules)');
t('style.css defines .punch-center-mark as position:absolute at left:50% (0mm layout shift)',
  /\.punch-center-mark\s*\{[^}]*position:\s*absolute[^}]*left:\s*50%[^}]*transform:\s*translateX\(-50%\)/s.test(css));
t('style.css @media print places tick at top:1.5mm, height:3.5mm (5.0mm total < 6mm header border)',
  /@media print[\s\S]*?\.punch-center-mark\s*\{[^}]*top:\s*1\.5mm[^}]*height:\s*3\.5mm[^}]*width:\s*0\.35mm[^}]*background:\s*#000/s.test(css));
t('style.css keeps existing .invoice-preview print padding:6mm untouched',
  /@media print[\s\S]*?\.invoice-preview\s*\{[^}]*padding:\s*6mm\s*!important/s.test(css));

console.log('\n[2] invoice-create.html (A5 Invoice Print & PDF)');
const invPageIdx = inv.indexOf('<div class="invoice-preview inv-page"');
const invFitIdx  = inv.indexOf('<div class="inv-fit"', invPageIdx);
const invMarkIdx = inv.indexOf('<div class="punch-center-mark" aria-hidden="true"></div>', invPageIdx);
t('invoice-create.html renders .punch-center-mark inside .inv-page BEFORE .inv-fit (unaffected by overflow scaling)',
  invPageIdx > 0 && invMarkIdx > invPageIdx && invMarkIdx < invFitIdx);
t('invoice-create.html PdfGen._wrapHtml replicates .punch-center-mark print CSS for PDF export',
  /PdfGen[\s\S]*?\.punch-center-mark\{[^}]*top:1\.5mm!important[^}]*left:50%!important[^}]*height:3\.5mm!important/s.test(inv));
t('invoice-create.html keeps PdfGen .invoice-preview padding:6mm untouched',
  inv.includes('padding:6mm!important'));

console.log('\n[3] payments.html (A5 Payment Summary Print)');
const payPrintIdx = pay.indexOf("document.getElementById('payPrintArea').innerHTML");
const payBlock = pay.slice(payPrintIdx, payPrintIdx + 500);
t('payments.html payment summary wrapper has position:relative and keeps padding:8mm untouched',
  payBlock.includes('position:relative;') && payBlock.includes('padding:8mm'));
t('payments.html renders .punch-center-mark inside payment summary A5 wrapper',
  payBlock.includes('<div class="punch-center-mark" aria-hidden="true"></div>'));

console.log(`\n═══════════════════════════════════════════════════`);
console.log(`  test-punch-center-mark.js:  ${pass} passed, ${fail} failed`);
console.log(`═══════════════════════════════════════════════════\n`);
process.exit(fail ? 1 : 0);
