// utils.js - Shared utilities

// ── Reliable cross-platform Tauri detection ─────────────────────────────────
// The desktop app is served from different origins per OS:
//   • macOS / Linux → tauri://localhost   (location.protocol === 'tauri:')
//   • Windows       → https://tauri.localhost (protocol 'https:', host 'tauri.localhost')
// Checking only protocol === 'tauri:' silently fails on Windows, disabling all
// desktop-only logic (HDD storage, skip Google OAuth, update button, PC name).
// IS_TAURI covers both. Evaluated at load (protocol/hostname are available before
// any script runs) so it's safe for early guards in db.js etc.
window.IS_TAURI = (
  location.protocol === 'tauri:' ||           // macOS / Linux
  location.hostname === 'tauri.localhost' ||  // Windows (https://tauri.localhost)
  typeof window.__TAURI__ !== 'undefined'     // global injected by withGlobalTauri
);

// Global error capture — ต้องอยู่บนสุดก่อน script อื่น
window.addEventListener('error', e => {
  if (typeof DB !== 'undefined') {
    DB.logError('JS Error', e.message, {
      file: e.filename ? e.filename.split('/').pop() : '',
      line: e.lineno,
      col:  e.colno,
      stack: e.error ? String(e.error.stack || '').slice(0, 300) : ''
    });
  }
});
window.addEventListener('unhandledrejection', e => {
  if (typeof DB !== 'undefined') {
    DB.logError('Unhandled Promise', String(e.reason || '').slice(0, 300), {});
  }
});

// ── LZString — UTF-16 localStorage compression ─────────────────────────────
// Ported from lz-string by pieroxy (MIT). Only compressToUTF16 and
// decompressFromUTF16 are included — everything else is trimmed.
const LZString = (function () {
  function _c(uncompressed, bitsPerChar, getCharFromInt) {
    if (uncompressed == null) return '';
    var i, value,
        dict = {}, dictToCreate = {},
        c = '', wc = '', w = '',
        enlargeIn = 2, dictSize = 3, numBits = 2,
        data = [], dv = 0, dp = 0;
    for (var ii = 0; ii < uncompressed.length; ii++) {
      c = uncompressed.charAt(ii);
      if (!Object.prototype.hasOwnProperty.call(dict, c)) {
        dict[c] = dictSize++;
        dictToCreate[c] = true;
      }
      wc = w + c;
      if (Object.prototype.hasOwnProperty.call(dict, wc)) {
        w = wc;
      } else {
        if (Object.prototype.hasOwnProperty.call(dictToCreate, w)) {
          if (w.charCodeAt(0) < 256) {
            for (i = 0; i < numBits; i++) { dv <<= 1; if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; }
            value = w.charCodeAt(0);
            for (i = 0; i < 8; i++) { dv = (dv << 1) | (value & 1); if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value >>= 1; }
          } else {
            value = 1;
            for (i = 0; i < numBits; i++) { dv = (dv << 1) | value; if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value = 0; }
            value = w.charCodeAt(0);
            for (i = 0; i < 16; i++) { dv = (dv << 1) | (value & 1); if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value >>= 1; }
          }
          if (--enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
          delete dictToCreate[w];
        } else {
          value = dict[w];
          for (i = 0; i < numBits; i++) { dv = (dv << 1) | (value & 1); if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value >>= 1; }
        }
        if (--enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
        dict[wc] = dictSize++;
        w = String(c);
      }
    }
    if (w !== '') {
      if (Object.prototype.hasOwnProperty.call(dictToCreate, w)) {
        if (w.charCodeAt(0) < 256) {
          for (i = 0; i < numBits; i++) { dv <<= 1; if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; }
          value = w.charCodeAt(0);
          for (i = 0; i < 8; i++) { dv = (dv << 1) | (value & 1); if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value >>= 1; }
        } else {
          value = 1;
          for (i = 0; i < numBits; i++) { dv = (dv << 1) | value; if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value = 0; }
          value = w.charCodeAt(0);
          for (i = 0; i < 16; i++) { dv = (dv << 1) | (value & 1); if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value >>= 1; }
        }
        if (--enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
        delete dictToCreate[w];
      } else {
        value = dict[w];
        for (i = 0; i < numBits; i++) { dv = (dv << 1) | (value & 1); if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value >>= 1; }
      }
      if (--enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
    }
    value = 2;
    for (i = 0; i < numBits; i++) { dv = (dv << 1) | (value & 1); if (dp === bitsPerChar - 1) { dp = 0; data.push(getCharFromInt(dv)); dv = 0; } else dp++; value >>= 1; }
    for (;;) { dv <<= 1; if (dp === bitsPerChar - 1) { data.push(getCharFromInt(dv)); break; } else dp++; }
    return data.join('');
  }

  function _d(length, resetValue, getNextValue) {
    var dict = [], next, enlargeIn = 4, dictSize = 4, numBits = 3,
        entry = '', result = [], i, w, bits, resb, maxpower, power, c,
        data = { val: getNextValue(0), position: resetValue, index: 1 };
    for (i = 0; i < 3; i++) dict[i] = i;
    bits = 0; maxpower = 4; power = 1;
    while (power !== maxpower) { resb = data.val & data.position; data.position >>= 1; if (!data.position) { data.position = resetValue; data.val = getNextValue(data.index++); } bits |= (resb > 0 ? 1 : 0) * power; power <<= 1; }
    switch (next = bits) {
      case 0:
        bits = 0; maxpower = 256; power = 1;
        while (power !== maxpower) { resb = data.val & data.position; data.position >>= 1; if (!data.position) { data.position = resetValue; data.val = getNextValue(data.index++); } bits |= (resb > 0 ? 1 : 0) * power; power <<= 1; }
        c = String.fromCharCode(bits); break;
      case 1:
        bits = 0; maxpower = 65536; power = 1;
        while (power !== maxpower) { resb = data.val & data.position; data.position >>= 1; if (!data.position) { data.position = resetValue; data.val = getNextValue(data.index++); } bits |= (resb > 0 ? 1 : 0) * power; power <<= 1; }
        c = String.fromCharCode(bits); break;
      case 2: return '';
    }
    dict[3] = c; w = c; result.push(c);
    for (;;) {
      if (data.index > length) return '';
      bits = 0; maxpower = Math.pow(2, numBits); power = 1;
      while (power !== maxpower) { resb = data.val & data.position; data.position >>= 1; if (!data.position) { data.position = resetValue; data.val = getNextValue(data.index++); } bits |= (resb > 0 ? 1 : 0) * power; power <<= 1; }
      switch (c = bits) {
        case 0:
          bits = 0; maxpower = 256; power = 1;
          while (power !== maxpower) { resb = data.val & data.position; data.position >>= 1; if (!data.position) { data.position = resetValue; data.val = getNextValue(data.index++); } bits |= (resb > 0 ? 1 : 0) * power; power <<= 1; }
          dict[dictSize++] = String.fromCharCode(bits); c = dictSize - 1; if (--enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; } break;
        case 1:
          bits = 0; maxpower = 65536; power = 1;
          while (power !== maxpower) { resb = data.val & data.position; data.position >>= 1; if (!data.position) { data.position = resetValue; data.val = getNextValue(data.index++); } bits |= (resb > 0 ? 1 : 0) * power; power <<= 1; }
          dict[dictSize++] = String.fromCharCode(bits); c = dictSize - 1; if (--enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; } break;
        case 2: return result.join('');
      }
      // NOT a decrement — case 0/1 already decremented enlargeIn above; this only
      // checks whether that decrement hit zero. A stray `--` here (matching the
      // pattern below) double-decrements every iteration a new dictionary entry is
      // created, desyncing numBits from the encoder and corrupting the bitstream
      // for anything past a couple of characters — this was the actual cause of
      // decompressFromUTF16 returning null on real (non-trivial) data.
      if (enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
      entry = dict[c] !== undefined ? dict[c] : (c === dictSize ? w + w.charAt(0) : null);
      if (entry === null) return null;
      result.push(entry);
      dict[dictSize++] = w + entry.charAt(0);
      if (--enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
      w = entry;
    }
  }

  return {
    compressToUTF16(input) {
      if (input == null) return null;
      return _c(input, 15, a => String.fromCharCode(a + 32)) + ' ';
    },
    decompressFromUTF16(compressed) {
      if (compressed == null) return null;
      if (compressed === '') return null;
      return _d(compressed.length, 16384, idx => compressed.charCodeAt(idx) - 32);
    },
  };
})();
// ── End LZString ────────────────────────────────────────────────────────────

const APP_VERSION = {
  version: '1.0.279',
  date: '2026-12-25T11:25:00.621Z',
  label: 'v1.0.279 (25 ธ.ค. 2569)',
};

// Changelog — add new entry here when releasing a new version.
// Each entry: { version, date, label, highlights[], changes:[{category, items[]}] }
const APP_CHANGELOG = [
  {
    version: '1.0.91',
    date: '2026-06-03',
    label: 'v1.0.91 (3 มิ.ย. 2569)',
    highlights: [
      'ดู PDF ใบกำกับได้ทุกอุปกรณ์',
      'แนบใบกำกับที่ลูกค้าเซ็น',
      'ซิงค์ข้ามอุปกรณ์เสถียรขึ้น',
      'บันทึกประวัติครบทุกการกระทำ',
      'หน้าตา dropdown สม่ำเสมอ',
    ],
    changes: [
      { category: 'ใบกำกับ / PDF', items: [
        'ดูรูป PDF ใบกำกับได้จากทุกเครื่อง (เก็บภาพหน้าแรกบน Firestore)',
        'นำเข้า PDF: ดึงเลขที่ + ชื่อลูกค้าจากชื่อไฟล์ได้แม้เป็นไฟล์สแกน (กรอกยอด/วิธีจัดส่งเอง)',
        'แถบความคืบหน้าแสดง (กำลัง import X/ทั้งหมด)',
        'พรีวิวใบกำกับเป็นขนาด A5 แนวตั้ง',
        'ปุ่มพิมพ์หน้ารายการใบกำกับ',
      ]},
      { category: 'ชำระเงิน', items: [
        'แนบรูปใบกำกับที่ลูกค้าเซ็นรับ แยกได้ในหน้าชำระเงิน (ไม่ต้องผูกกับการชำระ)',
        'ช่องค้นหาลูกค้าเป็น dropdown แบบพิมพ์ค้นหา (รองรับ dark mode)',
        'แก้สถานะ "ชำระครบ" เพี้ยนเป็น "บางส่วน" เมื่อจ่ายเต็มยอดพอดี',
      ]},
      { category: 'ซิงค์ข้ามอุปกรณ์', items: [
        'แก้ปัญหาใบกำกับไม่ซิงค์ / หายหลังออกจากระบบ บนแอปเดสก์ท็อป',
        'แก้ชื่อเครื่อง (PC name) หายหลังเปิดแอปใหม่',
        'แก้โฟลเดอร์สำรอง (Local Folder) แสดงว่าหลุดทั้งที่ตั้งไว้แล้ว',
        'ลูกค้า / สินค้า / ราคา / ผู้ใช้ ซิงค์แบบรายรายการเสถียรขึ้น',
      ]},
      { category: 'ระบบ / ผู้ดูแล', items: [
        'บันทึกประวัติการใช้งานครบทุกการกระทำ (รวมตั้งชื่อเครื่อง, เลือกโฟลเดอร์, นำเข้าลูกค้า)',
        'แจ้งเตือนตั้งค่าโฟลเดอร์สำรองบนหน้าหลัก (เฉพาะผู้มีสิทธิ์)',
        'หน้าตา dropdown ทั้งแอปสม่ำเสมอเหมือนกัน',
        'ตั้งค่าเริ่มต้น: ซ่อนหัวกระดาษ (ข้อมูลบริษัท) บนใบกำกับ',
      ]},
    ],
  },
  {
    version: '1.0.0',
    date: '2026-05-06',
    label: 'v1.0.0 (6 พ.ค. 2569)',
    highlights: [
      'ระบบใบกำกับสินค้าครบวงจร',
      'จัดการลูกค้า / สินค้า / ราคา',
      'ระบบชำระเงิน & รายการค้างชำระ',
      'สต๊อกฝาขวด + ฉลากขวด',
      'คืนสินค้า (หลายรายการต่อใบ)',
      'Snapshots & Rollback (Admin)',
      'วินิจฉัยระบบ (Admin)',
    ],
    changes: [
      { category: 'ใบกำกับสินค้า', items: [
        'สร้าง / แก้ไข / ลบใบกำกับ รองรับหลายหน้าต่อใบ',
        'แนบรายการคืนสินค้าเป็นรายการหักในใบกำกับได้ทันที',
        'ค้นหา กรองตามสถานะ / ลูกค้า / วันที่',
        'แบ่งหน้า 30 รายการ / หน้า',
      ]},
      { category: 'ชำระเงิน', items: [
        'บันทึกการชำระหลายรูปแบบ (เงินสด / โอน / เช็ค)',
        'ดูรายการค้างชำระของลูกค้า พร้อมบันทึกภาพ / คัดลอก',
        'ยกเลิกรายการชำระ',
      ]},
      { category: 'ลูกค้า', items: [
        'จัดการข้อมูล ที่อยู่ เบอร์โทร แผนที่ Google Maps',
        'บันทึกยี่ห้อสินค้าของลูกค้า (หลายยี่ห้อ)',
        'กำหนดเงื่อนไขการชำระ (จำนวนบิล / วัน)',
        'แจ้งเตือนเมื่อลูกค้าค้างเกินกำหนด (popup รายวัน)',
        'โหมดเลือกหลายราย / ลบพร้อมกัน',
        'แบ่งหน้า 24 รายการ / หน้า',
      ]},
      { category: 'สินค้า / ราคา', items: [
        'จัดการสินค้าและขนาดแพ็ค',
        'ตั้งราคาเฉพาะลูกค้า / ประเภทการจัดส่ง',
        'ประวัติการเปลี่ยนราคา',
      ]},
      { category: 'คืนสินค้า', items: [
        'บันทึกการคืน รองรับหลายรายการสินค้าต่อใบ',
        'ค้นหาจากชื่อลูกค้าหรือเลขใบกำกับต้นทาง (auto-fill)',
        'เชื่อมโยงกับใบกำกับที่หักออก',
      ]},
      { category: 'สต๊อกฝาขวด / ฉลากขวด', items: [
        'บันทึกรับเข้า / จ่ายออกฝาขวดตามสี',
        'หักออกอัตโนมัติเมื่อออกใบกำกับ',
        'ออกแบบและพิมพ์ฉลากขวด',
      ]},
      { category: 'รายงาน', items: [
        'สรุปยอดขายรายเดือน / ปี',
        'รายงานตามลูกค้า / สินค้า',
        'Export รายงาน',
      ]},
      { category: 'ระบบ / ผู้ดูแล (Admin)', items: [
        'จัดการผู้ใช้และสิทธิ์ละเอียด',
        'Auto Backup รายวัน (ดาวน์โหลด JSON อัตโนมัติ)',
        'นำเข้าข้อมูลจาก PDF / Excel / JSON',
        'Archive log อัตโนมัติเมื่อเก่ากว่า 2 ปี',
        'แจ้งเตือนเมื่อ Storage เกิน 80%',
        'Snapshots & Rollback — บันทึกสถานะข้อมูลและย้อนกลับได้',
        'วินิจฉัยระบบ (Troubleshooter) — ตรวจสอบข้อมูลและแก้ไขปัญหาอัตโนมัติ',
        'Fallback แจ้งเตือนเมื่อ CDN โหลดไม่ได้',
      ]},
    ],
  },
];

const Utils = {
  uuid() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2, 9);
  },

  hashPassword(password) {
    let hash = 5381;
    const str = password + 'goldstar_wt_2024_salt';
    for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) + hash) + str.charCodeAt(i);
      hash = hash & 0x7fffffff;
    }
    return 'h' + hash.toString(16).padStart(8, '0');
  },

  // Thai Buddhist Era date formatting
  toBEYear(ceYear) { return ceYear + 543; },

  formatDateTH(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr);
    if (isNaN(d)) return '-';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yy = d.getFullYear() + 543;
    return `${dd}/${mm}/${yy}`;
  },

  formatDateTimeTH(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr);
    if (isNaN(d)) return '-';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yy = d.getFullYear() + 543;
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${dd}/${mm}/${yy} ${hh}:${mi}`;
  },

  THAI_MONTHS_SHORT: ['ม.ค.','ก.พ.','มี.ค.','เม.ย.','พ.ค.','มิ.ย.','ก.ค.','ส.ค.','ก.ย.','ต.ค.','พ.ย.','ธ.ค.'],
  THAI_MONTHS_LONG: ['มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน','กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'],

  formatDateLongTH(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr);
    if (isNaN(d)) return '-';
    return `${d.getDate()} ${this.THAI_MONTHS_LONG[d.getMonth()]} ${d.getFullYear() + 543}`;
  },

  formatNumber(n) {
    if (n === null || n === undefined || n === '') return '0.00';
    return parseFloat(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  },

  formatNumberInt(n) {
    if (n === null || n === undefined || n === '') return '0';
    return parseInt(n).toLocaleString('th-TH');
  },

  // Map product name → unit label
  productUnit(name) {
    if (!name) return '';
    const n = name.trim();
    if (n.startsWith('ฝาขวด PET'))  return 'ฝา/ลัง';
    if (n.startsWith('ขวด'))         return 'ขวด/ห่อ';
    if (n.startsWith('PVC'))         return 'กก./กระสอบ';
    if (n.startsWith('ถุง'))          return 'กก./กระสอบ';
    if (n.startsWith('ฝาถัง 20'))    return 'ฝา';
    if (n.startsWith('ฝาถังใส'))     return 'ฝา';
    if (n.startsWith('ถังน้ำ 20'))   return 'ถัง';
    if (n.startsWith('ฟิล์มม้วน'))  return 'กก.';
    if (n.startsWith('บล๊อก'))       return 'ชิ้น';
    if (n.startsWith('สีสกรีน'))     return 'หน่วย';
    if (n.startsWith('ค่าจัดส่ง'))   return 'หน่วย';
    if (n.startsWith('หักคืน'))      return 'หน่วย';
    return '';
  },

  // Convert number to Thai words (baht)
  numberToThaiWords(amount) {
    if (!amount || amount === 0) return 'ศูนย์บาทถ้วน';
    const ones = ['', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
    const pos = ['', 'สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน', 'ล้าน'];

    function toWords(n) {
      if (n === 0) return '';
      if (n < 0) return 'ลบ' + toWords(-n);
      let result = '';
      const digits = String(Math.floor(n)).split('').map(Number);
      const len = digits.length;
      for (let i = 0; i < len; i++) {
        const d = digits[i];
        const p = len - i - 1;
        if (d === 0) continue;
        if (p === 1 && d === 1) result += pos[p];
        else if (p === 1 && d === 2) result += 'ยี่' + pos[p];
        else result += ones[d] + pos[p];
      }
      return result;
    }

    const baht = Math.floor(amount);
    const satang = Math.round((amount - baht) * 100);
    let result = toWords(baht) + 'บาท';
    if (satang > 0) result += toWords(satang) + 'สตางค์';
    else result += 'ถ้วน';
    return result;
  },

  BANKS: [
    { code: 'KBANK', name: 'กสิกรไทย (KBANK)', color: '#138f2d' },
    { code: 'SCB',   name: 'ไทยพาณิชย์ (SCB)',  color: '#4e2d8c' },
    { code: 'KTB',   name: 'กรุงไทย (KTB)',     color: '#1ba5e1' },
    { code: 'BBL',   name: 'กรุงเทพ (BBL)',      color: '#1e4598' },
    { code: 'BAY',   name: 'กรุงศรีอยุธยา (BAY)', color: '#fec43b' },
    { code: 'TTB',   name: 'ทหารไทยธนชาต (TTB)', color: '#fc4f1f' },
    { code: 'CIMB',  name: 'ซีไอเอ็มบีไทย (CIMB)', color: '#b40000' },
    { code: 'UOB',   name: 'ยูโอบี (UOB)',       color: '#0f3d8c' },
    { code: 'TISCO', name: 'ทิสโก้ (TISCO)',     color: '#12549c' },
    { code: 'KKP',   name: 'เกียรตินาคินภัทร (KKP)', color: '#199b4b' },
    { code: 'LH',    name: 'แลนด์แอนด์เฮ้าส์ (LH)', color: '#0a4e96' },
    { code: 'GHB',   name: 'อาคารสงเคราะห์ (GHB)', color: '#f57b20' },
    { code: 'GSB',   name: 'ออมสิน (GSB)',       color: '#eb198d' },
    { code: 'BAAC',  name: 'เพื่อการเกษตร (BAAC)', color: '#4bac00' },
    { code: 'TMB',   name: 'ทหารไทย (TMB)',      color: '#fc4f1f' },
    { code: 'ICBC',  name: 'ไอซีบีซี (ICBC)',    color: '#c10000' },
    { code: 'SC',    name: 'สแตนดาร์ดชาร์เตอร์ด (SC)', color: '#0e7bc0' },
    { code: 'OTHER', name: 'อื่นๆ',             color: '#666666' }
  ],

  bankOptions(selected) {
    return this.BANKS.map(b =>
      `<option value="${b.code}" ${selected === b.code ? 'selected' : ''}>${b.name}</option>`
    ).join('');
  },

  bankDatalistOptions() {
    return this.BANKS.map(b => `<option value="${b.name}">`).join('');
  },

  getBankName(val) {
    if (!val) return '-';
    const byCode = this.BANKS.find(x => x.code === val);
    if (byCode) return byCode.name;
    const byName = this.BANKS.find(x => x.name === val);
    if (byName) return byName.name;
    return val;
  },

  // Returns a debounced version of fn — only fires after `delay` ms of silence.
  // Use on search/filter inputs to avoid re-rendering on every keystroke.
  debounce(fn, delay = 200) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), delay); };
  },

  // ── "บันทึก & พิมพ์" hand-off (v1.0.265) ────────────────────────────────────
  // The save path cannot print: it navigates to the view page, which prints on
  // arrival. The hand-off therefore has to survive a page load, and getting it
  // wrong has now cost two separate bugs in opposite directions:
  //
  //   1. A bare invoice number in sessionStorage, removed only on a MATCHING view.
  //      An arm that never reached that view (interrupted navigation, Back, another
  //      row clicked) survived the whole session and then fired on a later save-only
  //      edit of the same invoice — a print nobody asked for, plus a printHistory
  //      entry for it.
  //   2. The fix for (1) was a 30 s TTL on the arm, stamped BEFORE a 1.5 s navigation
  //      delay and a full app boot. On a device holding ~1,000 invoices the Tauri HDD
  //      load plus loadView's 4 s cache-settle retry plus renderPreview can exceed
  //      that budget, so the flag was consumed and dropped: saved, view opened, no
  //      dialog, nothing logged. Reported on the desktop app; a near-empty sandbox
  //      build of the SAME code printed fine, which is what gave the timing away.
  //
  // A wall-clock deadline is the wrong instrument for (1) anyway — what actually
  // needs checking is "does this arm belong to THIS navigation", not "is it recent".
  // So the arm carries a one-shot token that is also put in the view URL, and is
  // consumed on the first read. An interrupted navigation never reaches a URL
  // carrying the token, a later visit to the same invoice has no token, and a reload
  // finds the arm already consumed. No clock, so a slow boot cannot lose the print.
  // ── withTimeout (v1.0.268) ──────────────────────────────────────────────────
  // A promise that never SETTLES is worse than one that rejects: the awaiting code just
  // stops — no error, no log, no unhandledrejection, nothing to see from outside.
  //
  // That is what broke "บันทึก & พิมพ์" on the desktop app for five releases.
  // PdfGen._saveToLocalFolder awaited handle.requestPermission() on the saved PDF
  // folder; that call needs a live user gesture, and by then the click is long gone, so
  // in the Tauri WebView the prompt never rendered and the promise never resolved. The
  // invoice saved, then execution simply stopped before the code that arms the print —
  // which is why the trace showed a view with "not armed" and no arm line at all.
  //
  // Resolves to { ok:true, value } | { ok:false, timedOut:true, label } |
  // { ok:false, error, label } — never rejects, so a call site can always carry on.
  withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
      Promise.resolve(promise).then(
        value => ({ ok: true, value }),
        error => ({ ok: false, error, label })),
      new Promise(res => { timer = setTimeout(() => res({ ok: false, timedOut: true, label }), ms); }),
    ]).then(r => { clearTimeout(timer); return r; });
  },

  // Trace the hand-off into wt_errors (Settings → Troubleshoot). UNCONDITIONAL, and
  // deliberately so: v1.0.265 gated the routine lines behind localStorage.__apTrace,
  // which can never be read on the desktop app — DB.init()'s Tauri branch wipes every
  // localStorage key but a short keep-list on each launch, so the flag is gone before
  // any page runs. The result was five releases of silence on a bug whose whole
  // difficulty is that nothing is reported. Three lines per "บันทึก & พิมพ์" at ~10
  // invoices a day leaves the 200-entry ring about six days of coverage, which is the
  // right trade until this is understood. Remove once it is.
  apTrace(msg, extra) {
    try { if (typeof DB !== 'undefined') DB.logError('AUTOPRINT', msg, extra || {}); } catch (e) {}
  },

  // How this page was entered. 'reload' is the answer to a specific suspicion: the view
  // page consumes the arm on load and prints 800 ms later, so a reload in between — and
  // nav.js reloads on a service-worker controllerchange — would leave the arm consumed,
  // the timer dead, and nothing logged.
  navType() {
    try {
      const e = performance.getEntriesByType('navigation')[0];
      if (e && e.type) return e.type;
      if (performance.navigation) {
        return ['navigate', 'reload', 'back_forward', 'reserved'][performance.navigation.type] || '?';
      }
    } catch (e) {}
    return '?';
  },

  armAutoPrint(num) {
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    let stored = false;
    try {
      sessionStorage.setItem('autoPrint', JSON.stringify({ num, token, at: Date.now() }));
      stored = !!sessionStorage.getItem('autoPrint');   // read back: a silent quota
    } catch (e) {}                                      // failure would look identical
    this.apTrace('arm ' + num + ' tok=' + token.slice(-6) + (stored ? '' : ' STORE FAILED'),
      { invoiceNumber: num, stored });
    return 'invoice-create.html?view=' + encodeURIComponent(num) + '&ap=' + token;
  },

  // Consume the arm. ALWAYS removes it, whatever the verdict — a surviving arm is
  // bug (1) above. Returns { fire, why, waitedMs, notable }; `notable` marks the
  // cases that mean something is wrong, as opposed to the ordinary "this view was
  // not reached from บันทึก & พิมพ์".
  takeAutoPrint(num, urlToken) {
    let armed = null;
    try { armed = JSON.parse(sessionStorage.getItem('autoPrint') || 'null'); } catch (e) {}
    try { sessionStorage.removeItem('autoPrint'); } catch (e) {}

    if (!urlToken) {
      return { fire: false, notable: false,
               why: armed ? 'armed, but this navigation carries no token' : 'not armed' };
    }
    // A token in the URL with no arm is a reload or a shared/revisited link, not a fault.
    if (!armed || typeof armed !== 'object' || !armed.token) {
      return { fire: false, notable: false, why: 'no arm to consume (reload or revisit)' };
    }
    if (armed.num !== num) {
      return { fire: false, notable: true,
               why: 'armed for ' + armed.num + ' but viewing ' + num };
    }
    if (armed.token !== urlToken) {
      return { fire: false, notable: true, why: 'token mismatch — stale arm' };
    }
    return { fire: true, notable: false, why: 'ok', waitedMs: Date.now() - (armed.at || 0) };
  },

  // Cross-platform confirm. ⚠️ In the Tauri desktop app window.confirm() is
  // NON-BLOCKING (it does NOT pause JS for the answer), so the old
  // `if (!confirm()) return;` pattern ran the action immediately without waiting.
  // Use `if (!(await Utils.confirm(msg))) return;` instead. On the web it falls
  // back to the native (blocking) confirm.
  confirm(message, title = 'ยืนยัน') {
    try {
      if (window.IS_TAURI && window.__TAURI__ && window.__TAURI__.dialog && window.__TAURI__.dialog.ask) {
        return window.__TAURI__.dialog.ask(message, { title, type: 'warning' });
      }
    } catch (e) {}
    return Promise.resolve(window.confirm(message));
  },

  alert(message, title = 'แจ้งเตือน') {
    try {
      if (window.IS_TAURI && window.__TAURI__ && window.__TAURI__.dialog && typeof window.__TAURI__.dialog.message === 'function') {
        return window.__TAURI__.dialog.message(message, { title, type: 'warning' });
      }
    } catch (e) {}
    window.alert(message);
    return Promise.resolve();
  },

  // Notifications: warning & error stay as an in-context inline bar (more
  // persistent, dismissible); everything else (success/info) shows as a
  // floating toast. Central routing so all call sites follow the rule.
  showAlert(msg, type = 'success', containerId = 'alertBox') {
    const isBar = (type === 'warning' || type === 'danger' || type === 'error');
    if (isBar) {
      const cls = (type === 'error') ? 'danger' : type;
      const el = document.getElementById(containerId);
      if (el) {
        el.innerHTML = `<div class="alert alert-${cls} alert-dismissible fade show mb-0" role="alert">
          ${msg}<button type="button" class="btn-close" data-bs-dismiss="alert"></button></div>`;
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      }
      // No container on this page → fall back to a toast so it isn't lost
    }
    this.showToast(msg, type);
  },

  // ── Floating toast (top-right, auto-dismiss) ───────────────────────────────
  showToast(msg, type = 'success') {
    let host = document.getElementById('_toastHost');
    if (!host) {
      host = document.createElement('div');
      host.id = '_toastHost';
      host.style.cssText = 'position:fixed;top:68px;right:16px;z-index:20000;display:flex;flex-direction:column;gap:8px;max-width:min(92vw,380px)';
      document.body.appendChild(host);
    }
    const colors = { success: '#198754', info: '#0d6efd', warning: '#fd7e14', danger: '#dc3545', error: '#dc3545' };
    const bg = colors[type] || '#198754';
    const t = document.createElement('div');
    t.style.cssText = `background:${bg};color:#fff;padding:10px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25);font-size:14px;line-height:1.4;opacity:0;transform:translateX(20px);transition:opacity .2s,transform .2s;cursor:pointer`;
    t.innerHTML = msg;
    let done = false;
    const remove = () => { if (done) return; done = true; t.style.opacity = '0'; t.style.transform = 'translateX(20px)'; setTimeout(() => t.remove(), 220); };
    t.onclick = remove;
    host.appendChild(t);
    requestAnimationFrame(() => { t.style.opacity = '1'; t.style.transform = 'translateX(0)'; });
    setTimeout(remove, 3500);
  },

  // ── Progress toast (fixed bottom-right, shows label + % bar) ───────────────
  showProgress(label, pct) {
    let el = document.getElementById('_progressToast');
    if (!el) {
      el = document.createElement('div');
      el.id = '_progressToast';
      el.style.cssText = [
        'position:fixed', 'bottom:80px', 'right:16px', 'z-index:9999',
        'min-width:260px', 'max-width:320px',
        'background:#1e2329', 'color:#f0f2f5',
        'border-radius:12px', 'padding:12px 16px',
        'box-shadow:0 4px 20px rgba(0,0,0,.45)',
        'font-size:13px', 'font-family:inherit',
      ].join(';');
      document.body.appendChild(el);
    }
    const p = Math.round(Math.min(100, Math.max(0, pct || 0)));
    const color = p < 100 ? '#0d6efd' : '#198754';
    el.innerHTML =
      `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:7px">` +
        `<span style="opacity:.9">${label}</span>` +
        `<strong style="color:${color};font-size:14px;margin-left:10px">${p}%</strong>` +
      `</div>` +
      `<div style="height:7px;background:#3a3f47;border-radius:4px;overflow:hidden">` +
        `<div style="height:100%;width:${p}%;background:${color};border-radius:4px;` +
             `transition:width .25s ease,background .3s"></div>` +
      `</div>`;
    el.style.display = '';
  },

  hideProgress() {
    const el = document.getElementById('_progressToast');
    if (el) {
      // Flash green at 100%, then fade out
      this.showProgress(el.querySelector('span')?.textContent || 'เสร็จแล้ว', 100);
      setTimeout(() => { if (el) el.style.display = 'none'; }, 600);
    }
  },

  todayInputValue() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  },

  nowInputValue() {
    const d = new Date();
    const date = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const time = `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
    return `${date}T${time}`;
  },

  // ── Buddhist Era (B.E.) helpers ─────────────────────────────────────────────

  /** Today as "DD/MM/YYYY" in B.E. — used as default value for date text inputs. */
  todayBE() {
    const d = new Date();
    return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()+543}`;
  },

  /** Parse a "DD/MM/YYYY" B.E. string → Date object (CE). Returns null if invalid. */
  parseBEDate(str) {
    if (!str) return null;
    const p = String(str).split('/');
    if (p.length !== 3) return null;
    const yearCE = parseInt(p[2]) - 543;
    if (isNaN(yearCE) || yearCE < 1900 || yearCE > 2100) return null;
    const d = new Date(yearCE, parseInt(p[1]) - 1, parseInt(p[0]));
    return isNaN(d.getTime()) ? null : d;
  },

  /** Convert "DD/MM/YYYY" B.E. → "YYYY-MM-DD" CE ISO string (for DB storage / comparisons). */
  parseBEToISO(str) {
    const d = this.parseBEDate(str);
    if (!d) return '';
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  },

  /** Convert CE ISO date string → "DD/MM/YYYY" B.E. (for populating text inputs from stored data). */
  isoToBE(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()+543}`;
  },

  /**
   * Returns an empty-state <tr> for a table, with context-aware messaging.
   *
   * @param {number} colSpan      - Number of columns the cell should span.
   * @param {object} [opts]
   * @param {boolean} [opts.hasDate=false]    - A date-range filter is currently active.
   * @param {boolean} [opts.hasOther=false]   - Some other filter (text/dropdown) is active.
   * @param {string}  [opts.clearFn='clearFilters'] - JS function name to call when user clicks "clear".
   * @param {string}  [opts.noDataMsg='ไม่พบรายการ']  - Message shown when no filter is active.
   */
  emptyTableRow(colSpan, { hasDate = false, hasOther = false, clearFn = 'clearFilters', noDataMsg = 'ไม่พบรายการ' } = {}) {
    let icon, msg, extra = '';
    if (hasDate) {
      icon = 'bi-calendar-x';
      msg  = 'ไม่พบรายการในช่วงวันที่ที่เลือก';
    } else if (hasOther) {
      icon = 'bi-funnel';
      msg  = 'ไม่พบรายการที่ตรงกับตัวกรอง';
    } else {
      icon = 'bi-inbox';
      msg  = noDataMsg;
    }
    if (hasDate || hasOther) {
      extra = `<br><button type="button" class="btn btn-link btn-sm p-0 mt-1" onclick="${clearFn}()">` +
              `<i class="bi bi-x-circle me-1"></i>ล้างตัวกรอง</button>`;
    }
    return `<tr><td colspan="${colSpan}" class="text-center text-muted py-4">` +
           `<i class="bi ${icon} d-block mb-1" style="font-size:1.4rem;opacity:.55"></i>` +
           `${msg}${extra}</td></tr>`;
  },
};

// ── Image compression utility ─────────────────────────────────────────────────
// Downscale and JPEG-compress a File via an off-screen canvas before converting
// to base64.  Returns a Promise that resolves with the compressed data URL.
//
// Parameters:
//   file    — File object from an <input type="file">
//   maxPx   — maximum side length in pixels (default 1200).
//             Landscape or portrait photos are scaled down proportionally so
//             neither dimension exceeds maxPx.  Images already smaller are
//             never upscaled (scale is capped at 1).
//   quality — JPEG quality 0–1 (default 0.82; use 0.55 for thumbnail-only previews)
//
// ── Money rounding (v1.0.252) ───────────────────────────────────────────────
// Line totals and invoice totals are computed in binary floating point, where
// 16 * 156 * 1.35 is 3369.6000000000004 and 8057.14 + 3369.60 is 11426.740000000002.
// Those residues were being STORED as the invoice total, while the payment was recorded
// from the DISPLAYED figure (11426.74) — leaving the invoice a few e-12 short of settled
// forever. 17 fully-paid invoices read as unpaid because of it.
//
// DB._PAID_EPS makes every reader tolerant of that gap; this stops it being written in
// the first place. Round at the point money is COMPUTED, never only when displaying it.
//
// Sign-aware: return lines are stored as negative totals, and Math.round(-0.5) is -0,
// which rounds the wrong way for money. Rounding the magnitude keeps -x the mirror of x.
Utils.round2 = function (n) {
  const v = parseFloat(n);
  if (!isFinite(v)) return 0;
  const r = Math.round((Math.abs(v) + Number.EPSILON) * 100) / 100;
  return v < 0 ? -r : r;
};

// Usage:
//   const b64 = await Utils.compressImage(file);
//   const b64 = await Utils.compressImage(file, 900, 0.70);
// ── JPEG orientation (v1.0.258) ─────────────────────────────────────────────
// A phone held upright usually records the sensor frame LANDSCAPE and sets an EXIF
// Orientation tag saying "rotate this to display". Chrome applies that tag when it
// decodes an <img>; the desktop app's WebView2 does NOT. So the same photo that came
// out portrait on the web came out rotated 90° AND landscape in the .exe — stored
// sideways, not merely mislabelled. Confirmed from the desktop app: the preview in the
// framing dialog showed the invoice lying on its side. 1.333 in the ratio census is
// exactly 4:3 — a phone frame on its side.
//
// So the orientation is applied HERE rather than trusted to the engine. Both halves
// matter: apply it when the decoder did not, and DON'T when it did, or correct photos
// on Chrome would be rotated a second time.
//
// Returns { orientation, rawW, rawH } or null when it is not an orientable JPEG.
// rawW/rawH come from the SOF marker — the true encoded frame, before any rotation —
// which is what lets the caller tell whether the decoder already rotated the image.
Utils._jpegOrientation = function (bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return null;
  let orientation = 1, rawW = 0, rawH = 0, i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xFF) { i++; continue; }          // resync on padding
    const marker = bytes[i + 1];
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
    if (marker === 0xDA || marker === 0xD9) break;      // start of scan / end — done
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (len < 2 || i + 2 + len > bytes.length) break;   // malformed — stop, never guess
    const seg = i + 4;

    // SOF0..SOF15 (skipping DHT/JPG/DAC at C4/C8/CC) carry the encoded frame size.
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      rawH = (bytes[seg + 1] << 8) | bytes[seg + 2];
      rawW = (bytes[seg + 3] << 8) | bytes[seg + 4];
    } else if (marker === 0xE1 && len >= 14 &&
               bytes[seg] === 0x45 && bytes[seg + 1] === 0x78 &&
               bytes[seg + 2] === 0x69 && bytes[seg + 3] === 0x66) {   // "Exif"
      const tiff = seg + 6;
      const le = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      const be = bytes[tiff] === 0x4D && bytes[tiff + 1] === 0x4D;
      if (le || be) {
        const u16 = o => le ? (bytes[o] | (bytes[o + 1] << 8)) : ((bytes[o] << 8) | bytes[o + 1]);
        // Built by addition, not bit-OR: `|` with a shifted high byte goes negative,
        // and `>>>` binds tighter than `|` so a trailing `>>> 0` does not fix it.
        const u32 = o => le
          ? (bytes[o] + bytes[o+1] * 256 + bytes[o+2] * 65536 + bytes[o+3] * 16777216)
          : (bytes[o] * 16777216 + bytes[o+1] * 65536 + bytes[o+2] * 256 + bytes[o+3]);
        const ifd = tiff + u32(tiff + 4);
        if (ifd + 2 <= bytes.length) {
          const n = u16(ifd);
          for (let k = 0; k < n; k++) {
            const ent = ifd + 2 + k * 12;
            if (ent + 12 > bytes.length) break;
            if (u16(ent) === 0x0112) { orientation = u16(ent + 8) || 1; break; }
          }
        }
      }
    }
    i += 2 + len;
  }
  if (!rawW || !rawH) return null;                      // no frame size → cannot decide
  return { orientation, rawW, rawH };
};

// Which orientation must WE apply, given what the decoder handed back? 1 means none.
// Pulled out as its own function so the decision can be tested directly: asserting on
// the source text inside compressImage's onload passed even when the branch had been
// disabled, because the text was still there.
//
// Chrome rotates while decoding, so its width/height come back swapped relative to the
// SOF frame — applying the tag again would turn every correct photo sideways. WebView2
// hands back the raw frame, so the rotation is ours. Mirror-only tags (2/4) never change
// the dimensions, so this test cannot see them and they are always applied.
// v1.0.260 — the stored image keeps the FILE's own width x height, by request.
// v1.0.258/259 applied the EXIF rotation, which turns a 4:3 landscape frame into a 3:4
// portrait one. That is a change of shape, and the user wants what they hand over kept
// as-is. So nothing is rotated on purpose any more.
//
// One thing still has to be undone: some engines (Chrome) apply the tag while decoding,
// which would change the shape behind our back. When the decoded size comes back swapped
// relative to the SOF frame, this returns the rotation that UNDOES it, so the result
// matches the file either way.
//
// Only dimension-changing tags (5-8) are undone. A 180° or a mirror leaves width and
// height alone, so the shape already matches the file and there is nothing to restore.
Utils._INVERSE_ORIENT = { 5: 5, 6: 8, 7: 7, 8: 6 };
Utils._orientationToRestoreInput = function (meta, decodedW, decodedH) {
  if (!meta || !(meta.orientation > 1)) return 1;
  const swaps = meta.orientation >= 5 && meta.orientation <= 8;
  if (!swaps) return 1;
  const decoderRotated = decodedW === meta.rawH && decodedH === meta.rawW;
  return decoderRotated ? (Utils._INVERSE_ORIENT[meta.orientation] || 1) : 1;
};

// Canvas transform for an EXIF orientation. 1 is the identity; 2/4/5/7 are mirrored.
Utils._orientTransform = function (o, w, h) {
  switch (o) {
    case 2: return { w, h, t: [-1, 0, 0, 1, w, 0] };
    case 3: return { w, h, t: [-1, 0, 0, -1, w, h] };
    case 4: return { w, h, t: [1, 0, 0, -1, 0, h] };
    case 5: return { w: h, h: w, t: [0, 1, 1, 0, 0, 0] };
    case 6: return { w: h, h: w, t: [0, 1, -1, 0, h, 0] };
    case 7: return { w: h, h: w, t: [0, -1, -1, 0, h, w] };
    case 8: return { w: h, h: w, t: [0, -1, 1, 0, 0, w] };
    default: return { w, h, t: [1, 0, 0, 1, 0, 0] };   // identity (orientation 1)
  }
};

Utils.compressImage = function(file, maxPx, quality) {
  maxPx   = (maxPx   !== undefined) ? maxPx   : 1200;
  quality = (quality !== undefined) ? quality : 0.82;
  return new Promise(function(resolve, reject) {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('FileReader failed for ' + file.name));
    reader.onload  = function(e) {
      let meta = null;
      // Reading the bytes must never cost us the upload — on any parse trouble we fall
      // back to exactly the old behaviour.
      try {
        const b64 = String(e.target.result || '');
        const comma = b64.indexOf(',');
        if (comma > 0 && /^data:image\/jpe?g/i.test(b64)) {
          const bin = atob(b64.slice(comma + 1));
          const bytes = new Uint8Array(Math.min(bin.length, 256 * 1024));   // header only
          for (let k = 0; k < bytes.length; k++) bytes[k] = bin.charCodeAt(k);
          meta = Utils._jpegOrientation(bytes);
        }
      } catch (err) { meta = null; }

      // `source` is whatever we draw; sw/sh are ITS true pixel dimensions. Keeping the
      // two together is the whole point: v1.0.258 sized the canvas from one thing and
      // drew at the size of another, which cropped an ordinary photo and squeezed a
      // rotated one out of shape.
      const render = (source, sw, sh, orient) => {
        const tr = Utils._orientTransform(orient, sw, sh);
        const scale = Math.min(1, maxPx / tr.w, maxPx / tr.h);
        const canvas = document.createElement('canvas');
        canvas.width  = Math.round(tr.w * scale);
        canvas.height = Math.round(tr.h * scale);
        const ctx = canvas.getContext('2d');
        // ALWAYS set the transform, identity included. Leaving it unset for orientation
        // 1 while still drawing at natural size is exactly how v1.0.258 cropped every
        // photo larger than maxPx.
        const t = tr.t;
        ctx.setTransform(t[0] * scale, t[1] * scale, t[2] * scale, t[3] * scale, t[4] * scale, t[5] * scale);
        ctx.drawImage(source, 0, 0, sw, sh);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        return canvas.toDataURL('image/jpeg', quality);
      };

      // Preferred path: an ImageBitmap decoded with imageOrientation 'none' carries RAW
      // pixels and RAW dimensions, and has no EXIF of its own — so drawImage cannot
      // silently orient it. That removes the guesswork entirely. WebView2 was reporting
      // oriented dimensions on an <img> while drawImage painted the unrotated pixels, so
      // no dimension-based test on an <img> can be trusted.
      const viaBitmap = async () => {
        if (typeof createImageBitmap !== 'function' || !meta) return null;
        let bmp;
        try { bmp = await createImageBitmap(file, { imageOrientation: 'none' }); }
        catch (err) { return null; }
        // 'none' asks for the file's own pixels. Verify it was honoured: if the engine
        // rotated anyway, undo it so the stored shape still matches the file.
        const raw = (bmp.width === meta.rawW && bmp.height === meta.rawH);
        const rotated = (bmp.width === meta.rawH && bmp.height === meta.rawW);
        if (!raw && !rotated) { try { bmp.close(); } catch (e) {} return null; }  // unrecognised — fall back
        const orient = raw ? 1 : Utils._orientationToRestoreInput(meta, bmp.width, bmp.height);
        const out = render(bmp, bmp.width, bmp.height, orient);
        try { bmp.close(); } catch (e) {}
        return out;
      };

      viaBitmap().then(out => {
        if (out) { resolve(out); return; }
        // Fallback: the original <img> path, for engines without createImageBitmap
        // options or for non-JPEGs where there is no EXIF to honour anyway.
        const img = new Image();
        img.onerror = () => reject(new Error('Image decode failed for ' + file.name));
        img.onload  = function () {
          const w = img.width, h = img.height;
          // <img> always auto-orients where the engine does so; restore the file's shape.
          resolve(render(img, w, h, Utils._orientationToRestoreInput(meta, w, h)));
        };
        img.src = e.target.result;
      }).catch(err => reject(err));
    };
    reader.readAsDataURL(file);
  });
};

// ── Desktop close guard (registered on EVERY page, incl. index.html login) ───
// MUST live in utils.js, not nav.js: index.html (login page) does NOT load nav.js,
// so after logging out the login page had NO live close handler. Tauri 1.x keeps
// routing the X-button through JS once onCloseRequested has ever been registered,
// and its wrapper only closes when a live handler runs WITHOUT preventDefault —
// with no handler on index.html the close request hung ("can't close after logout").
// Registering here means every page has a live handler:
//   • logged out / login page (no session) → return without preventDefault → closes
//   • logged in → flush uploads + wait for HDD writes, then aw.close()
// No forced logout and no backup-download save dialog (that dialog stalled the close).
// Force-kill / power-off still can't be intercepted (covered by immediate HDD writes
// + the wt_sync_pending queue that flushes on next launch).
(function () {
  if (!window.IS_TAURI) return;
  var aw = window.__TAURI__ && window.__TAURI__.window && window.__TAURI__.window.appWindow;
  if (!aw || typeof aw.onCloseRequested !== 'function') return;
  var _closing = false;
  aw.onCloseRequested(async function (event) {
    if (_closing) return;                 // already flushed → let Tauri close for real
    var s = null;
    // bare Auth — auth.js declares `const Auth`, not a window property (same
    // gotcha as bare DB/IDB). window.Auth is always undefined, so this close
    // guard used to always see "no session" and let the window close immediately
    // without flushing pending uploads/HDD writes.
    try { s = typeof Auth !== 'undefined' && Auth.session && Auth.session(); } catch (e) {}
    if (!s) return;                       // logged out / login page → close normally

    event.preventDefault();               // hold the close until data is safe
    // bare Utils — this file declares `const Utils`, so window.Utils is undefined
    // even here. bp was therefore ALWAYS null and the close overlay never showed: the
    // flush still ran, but nothing told the user the app was holding the close to save
    // data, in a path that has already cost data once. Three lines below a comment
    // documenting the identical trap for Auth.
    var bp = (typeof Utils !== 'undefined' && Utils.blockingProgress) || null;
    try {
      if (bp) bp.open('กำลังบันทึกข้อมูลก่อนปิดโปรแกรม', [
        { id: 'up',  label: 'อัปโหลดข้อมูลที่ค้างขึ้น server' },
        { id: 'hdd', label: 'เขียนข้อมูลลงดิสก์ให้ครบ' },
      ]);
    } catch (e) {}

    // 1) Flush pending Firestore uploads — time-boxed so a quota-blocked/offline
    //    Firestore can never make the close hang.
    try {
      if (bp) bp.step('up', { state: 'run' });
      if (window.Sync && typeof Sync.flushNow === 'function') {
        await Promise.race([ Sync.flushNow(), new Promise(function (r) { setTimeout(r, 8000); }) ]);
      }
      if (bp) bp.step('up', { state: 'done' });
    } catch (e) { try { if (bp) bp.step('up', { state: 'err' }); } catch (e2) {} }

    // 2) Wait for HDD writes to land (the durable store on desktop).
    try {
      if (bp) bp.step('hdd', { state: 'run' });
      if (typeof DB !== 'undefined' && typeof DB.waitForHddWrites === 'function') await DB.waitForHddWrites(8000);
      if (bp) bp.step('hdd', { state: 'done' });
    } catch (e) { try { if (bp) bp.step('hdd', { state: 'err' }); } catch (e2) {} }

    // 3) Best-effort restore point written straight to the data folder (no save
    //    dialog) — a redundant safety net beside the wt_*.json files.
    try {
      var t = (typeof DB !== 'undefined') && DB._tauri;
      if (t && t.dataDir && window.__TAURI__ && window.__TAURI__.fs && typeof DB.buildBackupPayload === 'function') {
        // v1.0.244: one file PER DAY instead of a single slot. The old single
        // _restore_on_close.json was overwritten by every clean close — on 23 Sep 2026
        // it destroyed a 4 Sep snapshot that was, by then, the only surviving copy of
        // 99 customers and 3,279 pricing rules (it had only survived that long because
        // the app had not closed cleanly in between). A dated name means a good
        // snapshot can no longer be destroyed by the next close.
        // Nothing is ever deleted: the desktop fs allowlist has no removeFile, and
        // adding it would force every device onto a fresh .msi. Old files are the
        // user's to clear (~3.6 MB/day at current data size).
        var d = new Date();
        var stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
                    '-' + String(d.getDate()).padStart(2, '0');
        var p = await window.__TAURI__.path.join(t.dataDir, '_restore_on_close-' + stamp + '.json');
        await window.__TAURI__.fs.writeTextFile(p, JSON.stringify(DB.buildBackupPayload()));
      }
    } catch (e) {}

    _closing = true;
    try { if (bp) bp.close(); } catch (e) {}
    try { aw.close(); } catch (e) {}      // re-fires close-requested; _closing → passes through
  });
})();

// ── Blocking progress overlay ────────────────────────────────────────────────
// Full-screen blocker for HEAVY operations (import/restore, flush-pending,
// multi-pay batch). Shows per-step detail + real numbers + overall %, an
// elapsed-time line, and a "ทำต่อเบื้องหลัง" escape button (closes the overlay
// only — the work continues; the top upload bar still reflects it).
// Usage:
//   Utils.blockingProgress.open('title', [{id,label}, ...]);
//   Utils.blockingProgress.step('id', { state:'run'|'done'|'err', detail, pct });
//   Utils.blockingProgress.close();
Utils.blockingProgress = (function () {
  let el = null, steps = [], t0 = 0, timer = null;
  const icon = (s) =>
    s === 'done' ? '<i class="bi bi-check-circle-fill" style="color:#198754"></i>' :
    s === 'err'  ? '<i class="bi bi-x-circle-fill" style="color:#dc3545"></i>' :
    s === 'run'  ? '<span style="width:15px;height:15px;border:2px solid #0d6efd;border-right-color:transparent;border-radius:50%;display:inline-block;animation:wtbpspin .7s linear infinite;flex-shrink:0"></span>' :
                   '<i class="bi bi-circle" style="color:#adb5bd"></i>';
  function render() {
    if (!el) return;
    el.querySelector('[data-bp-steps]').innerHTML = steps.map(s => `
      <div style="display:flex;align-items:center;gap:10px;padding:5px 0;font-size:14px;${s.state === 'wait' ? 'color:#888' : ''}">
        ${icon(s.state)}
        <span style="flex:1;${s.state === 'run' ? 'font-weight:600' : ''}">${s.label}</span>
        <span style="font-size:12px;font-weight:${s.state === 'run' ? '600' : '400'};color:${s.state === 'run' ? '#0d6efd' : '#888'}">${s.detail || ''}</span>
      </div>
      ${s.state === 'run' && s.pct != null ? `<div style="height:5px;background:#e9ecef;border-radius:3px;margin:0 0 4px 25px"><div style="height:100%;width:${s.pct}%;background:#0d6efd;border-radius:3px"></div></div>` : ''}`
    ).join('');
    let total = 0, done = 0;
    steps.forEach(s => { total++; done += s.state === 'done' ? 1 : (s.state === 'run' && s.pct != null ? s.pct / 100 : 0); });
    const pct = Math.round(done / Math.max(1, total) * 100);
    el.querySelector('[data-bp-pct]').textContent = pct + '%';
    el.querySelector('[data-bp-bar]').style.width = pct + '%';
  }
  return {
    open(title, stepDefs) {
      this.close();
      steps = (stepDefs || []).map(s => ({ ...s, state: 'wait', detail: s.detail || '' }));
      t0 = Date.now();
      if (!document.getElementById('wtBpCss')) {
        const st = document.createElement('style'); st.id = 'wtBpCss';
        st.textContent = '@keyframes wtbpspin{to{transform:rotate(360deg)}}';
        (document.head || document.documentElement).appendChild(st);
      }
      el = document.createElement('div');
      el.id = 'wtBlockingProgress';
      el.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.62);z-index:99999;display:flex;align-items:center;justify-content:center;font-family:Sarabun,sans-serif';
      el.innerHTML = `
        <div style="background:#fff;border-radius:14px;width:92%;max-width:480px;padding:22px 24px;box-shadow:0 12px 40px rgba(0,0,0,.35);color:#212529">
          <div style="display:flex;align-items:center;gap:10px;margin-bottom:2px">
            <span style="width:16px;height:16px;border:2px solid #0d6efd;border-right-color:transparent;border-radius:50%;display:inline-block;animation:wtbpspin .7s linear infinite"></span>
            <span style="font-weight:700" data-bp-title></span>
          </div>
          <div style="font-size:12px;color:#888;margin-bottom:12px">กรุณาอย่าปิดโปรแกรมหรือรีเฟรช จนกว่าจะเสร็จ</div>
          <div style="display:flex;justify-content:space-between;font-size:13px;font-weight:600;margin-bottom:4px"><span>ความคืบหน้ารวม</span><span data-bp-pct>0%</span></div>
          <div style="height:8px;background:#e9ecef;border-radius:4px;overflow:hidden;margin-bottom:12px"><div data-bp-bar style="height:100%;width:0%;background:#0d6efd;transition:width .3s"></div></div>
          <div data-bp-steps></div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;padding-top:8px;border-top:1px solid #eee">
            <span data-bp-time style="font-size:11px;color:#888"></span>
            <button data-bp-bg style="font-size:12px;padding:4px 10px;border:1px solid #ccc;border-radius:6px;background:#fff;color:#555;cursor:pointer">ทำต่อเบื้องหลัง</button>
          </div>
        </div>`;
      el.querySelector('[data-bp-title]').textContent = title;
      el.querySelector('[data-bp-bg]').onclick = () => this.close();
      document.body.appendChild(el);
      const startStr = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      timer = setInterval(() => {
        if (!el) return;
        el.querySelector('[data-bp-time]').textContent =
          'เริ่มเมื่อ ' + startStr + ' · ผ่านไป ' + Math.round((Date.now() - t0) / 1000) + ' วินาที';
      }, 1000);
      render();
    },
    step(id, patch) { const s = steps.find(x => x.id === id); if (!s) return; Object.assign(s, patch); render(); },
    isOpen() { return !!el; },
    close() { if (timer) { clearInterval(timer); timer = null; } if (el) { el.remove(); el = null; } steps = []; },
  };
})();

// Watch Firestore upload progress for the overlay. `ids` maps a synced key to a
// step id, e.g. { wt_invoices:'up_inv', wt_payments:'up_pay' }. Fires
// Sync.flushNow() to force pending debounced writes, then drives each step from
// the sync:writeprogress events emitted per committed batch. `extraDoneIds` are
// steps (e.g. module-synced pricing) marked done when the engine goes idle.
Utils.bpWatchUploads = async function (bp, ids, extraDoneIds, timeoutMs) {
  timeoutMs = timeoutMs || 180000;
  const pending = {};                       // key → true=done, false=in progress, null=unseen
  Object.keys(ids).forEach(k => { pending[k] = null; });
  const onWp = (e) => {
    const d = e.detail || {};
    const sid = ids[d.key]; if (!sid) return;
    const fin = d.done >= d.total;
    pending[d.key] = fin;
    bp.step(sid, { state: fin ? 'done' : 'run',
      detail: fin ? (d.total + ' รายการ') : (d.done + '/' + d.total),
      pct: Math.round(d.done / Math.max(1, d.total) * 100) });
  };
  window.addEventListener('sync:writeprogress', onWp);
  Object.values(ids).forEach(sid => bp.step(sid, { state: 'run', detail: 'กำลังเริ่ม…' }));
  (extraDoneIds || []).forEach(sid => bp.step(sid, { state: 'run' }));
  try { if (window.Sync && typeof Sync.flushNow === 'function') Sync.flushNow(); } catch (e) {}
  const t0 = Date.now();
  for (;;) {
    if (Object.values(pending).every(v => v === true)) break;
    if (Date.now() - t0 > timeoutMs) break;
    // Engine idle after a grace period → keys with no events had nothing to send.
    if (Date.now() - t0 > 4000 && window.Sync && Sync.isUploading && !Sync.isUploading()) {
      Object.keys(pending).forEach(k => { if (pending[k] !== false) pending[k] = true; });
      break;
    }
    await new Promise(r => setTimeout(r, 300));
  }
  window.removeEventListener('sync:writeprogress', onWp);
  Object.entries(ids).forEach(([k, sid]) => { if (pending[k] !== false) bp.step(sid, { state: 'done' }); });
  (extraDoneIds || []).forEach(sid => bp.step(sid, { state: 'done', detail: 'เสร็จ' }));
};
