// slip-ocr.js — Hybrid Transfer Slip OCR (Offline-First Mini-QR + Tesseract.js, Optional Gemini Vision)
//
// Priority 1 (Default, Free & Offline):
//   • Local Thai BOT Mini-QR decoding via bundled ./vendor/jsQR.js (exact sending bank + transRef)
//   • Local Thai+English text OCR via lazy-loaded Tesseract.js (amount, date, time, destination account)
// Priority 2 (Optional AI Fallback / Retry):
//   • Cloudflare Worker POST /orgs/:orgId/ocr-slip → Gemini 2.5 Flash Vision
//   • Admin-only write-only API key config via GET/PUT/DELETE /orgs/:orgId/ocr-config
(function () {
  const PREF_AI_KEY = 'wt_slip_ocr_prefer_ai';
  const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

  // Thai BOT EMVCo Mini-QR 3-digit sending bank codes → Utils.BANKS codes
  const THAI_BANK_CODES = {
    '002': 'BBL',
    '004': 'KBANK',
    '006': 'KTB',
    '011': 'TTB',
    '014': 'SCB',
    '020': 'SC',
    '022': 'CIMB',
    '024': 'UOB',
    '025': 'BAY',
    '030': 'GSB',
    '033': 'GHB',
    '034': 'BAAC',
    '065': 'TTB',
    '067': 'TISCO',
    '069': 'KKP',
    '070': 'ICBC',
    '073': 'LH',
  };

  // Bank name / alias matchers for OCR text
  const BANK_PATTERNS = [
    { code: 'KBANK', re: /(?:กสิกรไทย|กสิกร|kasikorn|kbank|k\s*plus|k\+)/i },
    { code: 'SCB',   re: /(?:ไทยพาณิชย์|siam\s*commercial|\bscb\b|scb\s*easy)/i },
    { code: 'KTB',   re: /(?:กรุงไทย|krungthai|\bktb\b|krungthai\s*next)/i },
    { code: 'BBL',   re: /(?:กรุงเทพ|bangkok\s*bank|\bbbl\b|bualuang)/i },
    { code: 'BAY',   re: /(?:กรุงศรีอยุธยา|กรุงศรี|krungsri|\bbay\b|\bkma\b)/i },
    { code: 'TTB',   re: /(?:ทหารไทยธนชาต|ทีทีบี|ttb\s*touch|\bttb\b|thanachart)/i },
    { code: 'GSB',   re: /(?:ออมสิน|government\s*savings|\bgsb\b|\bmymo\b)/i },
    { code: 'BAAC',  re: /(?:เพื่อการเกษตร|ธ\.?ก\.?ส\.?|\bbaac\b|a-mobile)/i },
    { code: 'UOB',   re: /(?:ยูโอบี|\buob\b|tmrw)/i },
    { code: 'CIMB',  re: /(?:ซีไอเอ็มบี|\bcimb\b)/i },
    { code: 'KKP',   re: /(?:เกียรตินาคิน|ภัทร|\bkkp\b)/i },
    { code: 'TISCO', re: /(?:ทิสโก้|\btisco\b)/i },
    { code: 'LH',    re: /(?:แลนด์\s*แอนด์\s*เฮ้าส์|แลนด์แอนด์เฮ้าส์|\blh\s*bank\b)/i },
    { code: 'GHB',   re: /(?:อาคารสงเคราะห์|ธ\.?อ\.?ส\.?|\bghb\b)/i },
    { code: 'ICBC',  re: /(?:ไอซีบีซี|\bicbc\b)/i },
    { code: 'SC',    re: /(?:สแตนดาร์ดชาร์เตอร์ด|standard\s*chartered)/i },
    { code: 'TMB',   re: /(?:ทหารไทย(?!ธนชาต)|\btmb\b)/i },
  ];

  // Thai & English month lookup (1..12)
  const MONTH_MAP = [
    ['มกราคม', 1], ['ม.ค.', 1], ['ม.ค', 1], ['มค', 1], ['january', 1], ['jan', 1],
    ['กุมภาพันธ์', 2], ['ก.พ.', 2], ['ก.พ', 2], ['กพ', 2], ['february', 2], ['feb', 2],
    ['มีนาคม', 3], ['มี.ค.', 3], ['มี.ค', 3], ['มีค', 3], ['march', 3], ['mar', 3],
    ['เมษายน', 4], ['เม.ย.', 4], ['เม.ย', 4], ['เมย', 4], ['april', 4], ['apr', 4],
    ['พฤษภาคม', 5], ['พ.ค.', 5], ['พ.ค', 5], ['พค', 5], ['may', 5],
    ['มิถุนายน', 6], ['มิ.ย.', 6], ['มิ.ย', 6], ['มิย', 6], ['june', 6], ['jun', 6],
    ['กรกฎาคม', 7], ['ก.ค.', 7], ['ก.ค', 7], ['กค', 7], ['july', 7], ['jul', 7],
    ['สิงหาคม', 8], ['ส.ค.', 8], ['ส.ค', 8], ['สค', 8], ['august', 8], ['aug', 8],
    ['กันยายน', 9], ['ก.ย.', 9], ['ก.ย', 9], ['กย', 9], ['september', 9], ['sep', 9], ['sept', 9],
    ['ตุลาคม', 10], ['ต.ค.', 10], ['ต.ค', 10], ['ตค', 10], ['october', 10], ['oct', 10],
    ['พฤศจิกายน', 11], ['พ.ย.', 11], ['พ.ย', 11], ['พย', 11], ['november', 11], ['nov', 11],
    ['ธันวาคม', 12], ['ธ.ค.', 12], ['ธ.ค', 12], ['ธค', 12], ['december', 12], ['dec', 12],
  ];

  // ── Helper: Worker URL & Auth Token (reuses window.R2 from image-store.js) ──
  function _workerBase() {
    const base = (window.R2 && window.R2.WORKER_URL) || 'https://wt-invoice-files.pure-water-ska.workers.dev';
    const orgId = (window.R2 && typeof window.R2.orgId === 'function')
      ? window.R2.orgId()
      : ((typeof FIREBASE_CONFIG !== 'undefined' && FIREBASE_CONFIG && FIREBASE_CONFIG.orgId) || 'main');
    return { base, orgId };
  }

  async function _authHeaders(extra) {
    let token = '';
    if (window.R2 && typeof window.R2.getAuthToken === 'function') {
      token = await window.R2.getAuthToken();
    }
    if (!token) throw new Error('ยังไม่ได้เข้าสู่ระบบ Firebase Auth');
    return Object.assign({ Authorization: 'Bearer ' + token }, extra || {});
  }

  function _normalizeDigits(s) {
    const thai = '๐๑๒๓๔๕๖๗๘๙';
    return String(s || '').replace(/[๐-๙]/g, ch => String(thai.indexOf(ch)));
  }

  function _pad2(n) {
    return String(n).padStart(2, '0');
  }

  function isoToBE(dateISO) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateISO || '').trim());
    if (!m) return '';
    const ce = parseInt(m[1], 10);
    if (!ce || ce < 1900 || ce > 2200) return '';
    return `${m[3]}/${m[2]}/${ce + 543}`;
  }

  function bankCodeToSelectValue(code) {
    const c = String(code || '').trim().toUpperCase();
    if (!c) return '';
    if (typeof Utils !== 'undefined' && Array.isArray(Utils.BANKS)) {
      const hit = Utils.BANKS.find(b => b.code === c);
      if (hit) return hit.name;
    }
    return c;
  }

  // ── 1. Thai BOT EMVCo Mini-QR TLV Parser ────────────────────────────────────
  function parseTlv(str) {
    const s = String(str || '').trim();
    const out = [];
    let i = 0;
    while (i + 4 <= s.length) {
      const tag = s.slice(i, i + 2);
      const lenStr = s.slice(i + 2, i + 4);
      if (!/^\d{2}$/.test(lenStr)) break;
      const len = parseInt(lenStr, 10);
      const end = i + 4 + len;
      if (end > s.length) break;
      out.push({ tag, val: s.slice(i + 4, end) });
      i = end;
    }
    return out;
  }

  function parseThaiSlipQr(qrText) {
    const raw = String(qrText || '').trim();
    if (!raw || raw.length < 18) return { valid: false };
    const top = parseTlv(raw);
    const t00 = top.find(x => x.tag === '00');
    if (!t00 || !t00.val) return { valid: false };

    const sub = parseTlv(t00.val);
    const subApi  = sub.find(x => x.tag === '00');
    const subBank = sub.find(x => x.tag === '01');
    const subRef  = sub.find(x => x.tag === '02');

    // Standard BOT Mini-QR has subTag 00 = "000001", subTag 01 = 3-digit bank code, subTag 02 = transRef
    if (subBank && /^\d{3}$/.test(subBank.val) && subRef && subRef.val.length >= 6) {
      const bankId = subBank.val;
      const sourceBankCode = THAI_BANK_CODES[bankId] || '';
      return {
        valid: true,
        apiId: subApi ? subApi.val : '',
        bankId,
        sourceBankCode,
        transRef: subRef.val.trim(),
        raw,
      };
    }
    return { valid: false };
  }

  // ── 2. Thai + English Transfer Slip Text Parser ─────────────────────────────
  function _yearToCE(yNum) {
    if (yNum >= 2400 && yNum <= 2700) return yNum - 543;
    if (yNum >= 1990 && yNum <= 2100) return yNum;
    if (yNum >= 60 && yNum <= 99) return (2500 + yNum) - 543; // 2-digit BE (e.g. 69 → 2569 → 2026)
    if (yNum >= 20 && yNum <= 59) return 2000 + yNum;         // 2-digit CE (e.g. 26 → 2026)
    return 0;
  }

  function _validDateISO(ce, month, day) {
    if (!ce || month < 1 || month > 12 || day < 1 || day > 31) return '';
    const d = new Date(Date.UTC(ce, month - 1, day));
    if (d.getUTCFullYear() !== ce || (d.getUTCMonth() + 1) !== month || d.getUTCDate() !== day) return '';
    return `${ce}-${_pad2(month)}-${_pad2(day)}`;
  }

  function _extractDateISO(norm) {
    // Pattern A: DD <Thai/Eng month> YYYY or YY (e.g. "31 ธ.ค. 69", "31 ธ.ค. 2569", "31 Dec 2026")
    const lower = norm.toLowerCase();
    for (const [label, mon] of MONTH_MAP) {
      const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[^\\d])(\\d{1,2})\\s*${esc}\\s*(\\d{2,4})(?!\\d)`, 'i');
      const m = re.exec(lower);
      if (m) {
        const day = parseInt(m[1], 10);
        const ce = _yearToCE(parseInt(m[2], 10));
        const iso = _validDateISO(ce, mon, day);
        if (iso) return iso;
      }
    }
    // Pattern B: DD/MM/YYYY or DD-MM-YYYY (2 or 4 digit year)
    const reNum = /(?:^|[^\d])(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?!\d)/g;
    let m;
    while ((m = reNum.exec(norm))) {
      const day = parseInt(m[1], 10);
      const mon = parseInt(m[2], 10);
      const ce = _yearToCE(parseInt(m[3], 10));
      const iso = _validDateISO(ce, mon, day);
      if (iso) return iso;
    }
    // Pattern C: YYYY-MM-DD
    const reIso = /(?:^|[^\d])(20\d{2})-(\d{2})-(\d{2})(?!\d)/.exec(norm);
    if (reIso) {
      const iso = _validDateISO(parseInt(reIso[1], 10), parseInt(reIso[2], 10), parseInt(reIso[3], 10));
      if (iso) return iso;
    }
    return '';
  }

  function _extractTimeHHMM(norm) {
    // Prefer HH:MM or HH.MM followed by น. / AM / PM / :SS
    const patterns = [
      /(?:^|[^\d])([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\s*(?:น\.?)?/i,
      /(?:^|[^\d])([01]?\d|2[0-3])\.([0-5]\d)\s*น\.?/i,
    ];
    for (const re of patterns) {
      const m = re.exec(norm);
      if (m) {
        return `${_pad2(parseInt(m[1], 10))}:${m[2]}`;
      }
    }
    return '';
  }

  function _parseAmountToken(s) {
    const cleaned = String(s || '').replace(/,/g, '').trim();
    const n = parseFloat(cleaned);
    if (!Number.isFinite(n) || n <= 0 || n > 1e8) return null;
    return Math.round(n * 100) / 100;
  }

  function _extractAmount(lines) {
    const skipLineRe = /(?:ค่าธรรมเนียม|fee|ยอดคงเหลือ|คงเหลือ|balance|เลขที่รายการ|รหัสอ้างอิง|ref\.?|transaction)/i;
    const prefLineRe = /(?:จำนวนเงิน|จำนวน|ยอดโอน|ยอดเงิน|amount|บาท|thb|฿)/i;
    const amtRe = /(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?!\d)/g;

    const preferred = [];
    const fallback = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (skipLineRe.test(line)) continue;
      const isPref = prefLineRe.test(line) || (i > 0 && prefLineRe.test(lines[i - 1]) && !skipLineRe.test(lines[i - 1]));
      let m;
      amtRe.lastIndex = 0;
      while ((m = amtRe.exec(line))) {
        // Ignore if immediately followed by "น." (Thai time like 14.32 น.)
        const after = line.slice(m.index + m[0].length, m.index + m[0].length + 4);
        if (/^\s*น\.?/.test(after)) continue;
        const val = _parseAmountToken(m[0]);
        if (val !== null) {
          if (isPref) preferred.push(val);
          else fallback.push(val);
        }
      }
    }

    if (preferred.length) return preferred[0];
    if (fallback.length) return fallback[0];
    return null;
  }

  function _detectBankInLine(line) {
    for (const bp of BANK_PATTERNS) {
      if (bp.re.test(line)) return bp.code;
    }
    return '';
  }

  function _extractBanksAndDestAccount(lines) {
    const foundBanks = [];
    const maskedAccounts = [];
    const maskRe = /(?:[xX*•●]{2,}[\-\s]*)+[xX*•●\-\s]*(\d{3,6})[\-\s]*[xX*•●\d]*/g;

    let seenToSection = false;
    let destBankCode = '';
    let destAccountDigits = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/(?:ไปยัง|ถึง|ผู้รับ|to\b|เข้าบัญชี)/i.test(line)) {
        seenToSection = true;
      }
      const b = _detectBankInLine(line);
      if (b) {
        foundBanks.push({ code: b, lineIdx: i, afterTo: seenToSection });
        if (seenToSection && !destBankCode) destBankCode = b;
      }
      let m;
      maskRe.lastIndex = 0;
      while ((m = maskRe.exec(line))) {
        const digits = (m[1] || '').replace(/\D/g, '');
        if (digits.length >= 3) {
          maskedAccounts.push({ digits, afterTo: seenToSection });
          if (seenToSection) destAccountDigits = digits;
        }
      }
    }

    const sourceBankCode = foundBanks.length ? foundBanks[0].code : '';
    if (!destBankCode && foundBanks.length >= 2) {
      // Second distinct bank mention is usually receiver bank (or same bank if 2nd mention is lower down)
      destBankCode = foundBanks[foundBanks.length - 1].code;
    }
    if (!destAccountDigits && maskedAccounts.length >= 2) {
      destAccountDigits = maskedAccounts[maskedAccounts.length - 1].digits;
    } else if (!destAccountDigits && maskedAccounts.length === 1) {
      destAccountDigits = maskedAccounts[0].digits;
    }

    return { sourceBankCode, destBankCode, destAccountDigits };
  }

  function _extractTransRef(lines) {
    const refLabelRe = /(?:เลขที่รายการ|รหัสอ้างอิง|เลขที่อ้างอิง|ref(?:\s*no\.?)?|transaction\s*(?:id|ref))/i;
    for (let i = 0; i < lines.length; i++) {
      if (!refLabelRe.test(lines[i])) continue;
      const chunk = lines[i] + ' ' + (lines[i + 1] || '');
      const m = /([A-Za-z0-9]{10,35})/.exec(chunk.replace(refLabelRe, ' '));
      if (m && /\d{4,}/.test(m[1])) return m[1];
    }
    return '';
  }

  function parseThaiSlipText(rawText) {
    const norm = _normalizeDigits(rawText || '').replace(/\r/g, '');
    const lines = norm.split('\n').map(l => l.trim()).filter(Boolean);

    const amount = _extractAmount(lines);
    const dateISO = _extractDateISO(norm);
    const dateBE = isoToBE(dateISO);
    const timeHHMM = _extractTimeHHMM(norm);
    const { sourceBankCode, destBankCode, destAccountDigits } = _extractBanksAndDestAccount(lines);
    const transRef = _extractTransRef(lines);

    return {
      amount,
      dateISO,
      dateBE,
      timeHHMM,
      sourceBankCode,
      destBankCode,
      destAccountName: '',
      destAccountDigits,
      transRef,
    };
  }

  // ── 3. Destination Transfer Account Matcher ─────────────────────────────────
  function _bankMatches(code, acctBank) {
    if (!code || !acctBank) return false;
    const c = String(code).trim().toUpperCase();
    const b = String(acctBank).trim().toUpperCase();
    if (b === c || b.includes(`(${c})`)) return true;
    const fullName = bankCodeToSelectValue(c).toUpperCase();
    if (fullName && b.includes(fullName.split(' ')[0])) return true;
    const detected = _detectBankInLine(acctBank);
    return detected === c;
  }

  function _stripThaiTitles(s) {
    return String(s || '')
      .replace(/(?:นาย|นางสาว|นาง|น\.ส\.|บริษัท|บจก\.?|หจก\.?|จำกัด|ห้างหุ้นส่วนจำกัด|mr\.?|mrs\.?|ms\.?)/gi, ' ')
      .replace(/[^\u0E00-\u0E7Fa-zA-Z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function matchTransferAccount(parsed, savedAccounts) {
    if (!parsed || !Array.isArray(savedAccounts) || !savedAccounts.length) return null;
    const digits = String(parsed.destAccountDigits || '').replace(/\D/g, '');
    const destName = _stripThaiTitles(parsed.destAccountName || '');
    const destBank = String(parsed.destBankCode || '').trim().toUpperCase();

    const scored = savedAccounts.map((a, index) => {
      let score = 0;
      const acctDigits = String(a.accountNo || a.number || '').replace(/\D/g, '');
      if (digits && digits.length >= 3 && acctDigits) {
        if (acctDigits.includes(digits)) score += 100;
        else if (digits.length >= 4 && acctDigits.endsWith(digits.slice(-4))) score += 90;
        else if (acctDigits.endsWith(digits.slice(-3))) score += 60;
      }
      if (destName && a.name) {
        const aName = _stripThaiTitles(a.name);
        if (aName && (aName.includes(destName) || destName.includes(aName))) {
          score += 60;
        } else if (aName) {
          const toks = destName.split(' ').filter(t => t.length >= 3);
          const hits = toks.filter(t => aName.includes(t)).length;
          if (hits >= 1) score += Math.min(55, hits * 30);
        }
      }
      if (destBank && _bankMatches(destBank, a.bank)) {
        score += 25;
      }
      return { index, account: a, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (!best || best.score <= 0) return null;
    // Strong match (digits or name) → accept immediately
    if (best.score >= 50) return best;
    // Bank-only match → accept only if it uniquely identifies one saved account
    if (best.score >= 25) {
      const ties = scored.filter(x => x.score === best.score);
      if (ties.length === 1) return best;
    }
    return null;
  }

  // ── 4. Duplicate Slip Reference Detection ───────────────────────────────────
  function findDuplicateSlipRef(transRef, excludePayId) {
    const ref = String(transRef || '').trim().toLowerCase();
    if (!ref || ref.length < 6) return null;
    if (typeof DB === 'undefined' || typeof DB.getPayments !== 'function') return null;
    const payments = DB.getPayments() || [];
    for (const p of payments) {
      if (!p || p.cancelled) continue;
      if (excludePayId && p.id === excludePayId) continue;
      const pRef = String(p.slipRef || '').trim().toLowerCase();
      if (pRef && pRef === ref) return p;
    }
    return null;
  }

  // ── 5. Browser Image / QR / Tesseract Offline Scanner ───────────────────────
  let _tessLoadPromise = null;
  let _tessWorkerPromise = null;

  function _loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('ไม่สามารถโหลดรูปสลิปได้'));
      img.src = dataUrl;
    });
  }

  function _scanQrFromImage(img) {
    if (typeof window.jsQR !== 'function' || typeof document === 'undefined') {
      return { valid: false };
    }
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return { valid: false };

    // Try full image + key Thai slip Mini-QR regions (bottom-right, bottom-left, bottom-center)
    const regions = [
      { sx: 0, sy: 0, sw: w, sh: h, scale: Math.min(1, 1000 / Math.max(w, h)) },
      { sx: Math.floor(w * 0.40), sy: Math.floor(h * 0.45), sw: Math.ceil(w * 0.60), sh: Math.ceil(h * 0.55), scale: 2 },
      { sx: 0, sy: Math.floor(h * 0.45), sw: Math.ceil(w * 0.60), sh: Math.ceil(h * 0.55), scale: 2 },
      { sx: Math.floor(w * 0.15), sy: Math.floor(h * 0.55), sw: Math.ceil(w * 0.70), sh: Math.ceil(h * 0.45), scale: 2 },
    ];

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { valid: false };

    for (const r of regions) {
      const cw = Math.max(1, Math.min(1400, Math.round(r.sw * r.scale)));
      const ch = Math.max(1, Math.min(1400, Math.round(r.sh * r.scale)));
      canvas.width = cw;
      canvas.height = ch;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(img, r.sx, r.sy, r.sw, r.sh, 0, 0, cw, ch);
      try {
        const imgData = ctx.getImageData(0, 0, cw, ch);
        const qr = window.jsQR(imgData.data, cw, ch, { inversionAttempts: 'attemptBoth' });
        if (qr && qr.data) {
          const parsed = parseThaiSlipQr(qr.data);
          if (parsed.valid) return parsed;
        }
      } catch {}
    }
    return { valid: false };
  }

  function _prepareOcrCanvas(img) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    // Scale to comfortable OCR width (900-1400px) so Thai vowels/marks remain crisp
    let scale = 1;
    if (w < 900) scale = Math.min(2, 1000 / w);
    else if (w > 1600) scale = 1400 / w;
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);

    // Grayscale + mild contrast boost to reduce slip background watermark noise
    try {
      const imgData = ctx.getImageData(0, 0, cw, ch);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        let g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        // Contrast stretch around midpoint 145
        g = (g - 145) * 1.35 + 145;
        if (g < 0) g = 0;
        else if (g > 255) g = 255;
        d[i] = d[i + 1] = d[i + 2] = g;
      }
      ctx.putImageData(imgData, 0, 0);
    } catch {}
    return canvas;
  }

  function _loadTesseractScript() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (_tessLoadPromise) return _tessLoadPromise;
    _tessLoadPromise = new Promise((resolve, reject) => {
      if (typeof document === 'undefined') {
        reject(new Error('Tesseract requires browser DOM'));
        return;
      }
      const s = document.createElement('script');
      s.src = TESSERACT_CDN;
      s.async = true;
      s.onload = () => {
        if (window.Tesseract) resolve(window.Tesseract);
        else { _tessLoadPromise = null; reject(new Error('Tesseract.js โหลดไม่สำเร็จ')); }
      };
      s.onerror = () => {
        _tessLoadPromise = null;
        reject(new Error('ไม่สามารถโหลดตัวอ่านข้อความ (Tesseract.js) — ตรวจสอบอินเทอร์เน็ตในครั้งแรก'));
      };
      document.head.appendChild(s);
    });
    return _tessLoadPromise;
  }

  async function _getTesseractWorker(onStatus) {
    if (_tessWorkerPromise) return _tessWorkerPromise;
    _tessWorkerPromise = (async () => {
      if (onStatus) onStatus('กำลังเตรียมตัวอ่านภาษาไทย (ครั้งแรกอาจใช้ ~5 วินาที)...');
      const T = await _loadTesseractScript();
      const worker = await T.createWorker('tha+eng');
      return worker;
    })().catch(err => {
      _tessWorkerPromise = null;
      throw err;
    });
    return _tessWorkerPromise;
  }

  async function scanOffline(dataUrl, opts = {}) {
    const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
    const accounts = Array.isArray(opts.accounts)
      ? opts.accounts
      : (typeof DB !== 'undefined' && typeof DB.getTransferAccounts === 'function' ? DB.getTransferAccounts() : []);

    if (onStatus) onStatus('กำลังสแกน QR บนสลิป...');
    const img = await _loadImage(dataUrl);
    const qr = _scanQrFromImage(img);

    let rawText = '';
    let ocrOk = false;
    let ocrError = '';
    try {
      const worker = await _getTesseractWorker(onStatus);
      if (onStatus) onStatus('กำลังอ่านยอดเงินและวันที่ (ออฟไลน์)...');
      const canvas = _prepareOcrCanvas(img);
      const res = await worker.recognize(canvas);
      rawText = (res && res.data && res.data.text) ? res.data.text : '';
      ocrOk = true;
    } catch (e) {
      ocrError = e?.message || String(e);
    }

    const parsed = parseThaiSlipText(rawText);
    // QR has 100% accuracy for sending bank & transRef — prioritize over OCR text
    if (qr.valid) {
      if (qr.sourceBankCode) parsed.sourceBankCode = qr.sourceBankCode;
      if (qr.transRef) parsed.transRef = qr.transRef;
    }

    const matchedAccount = matchTransferAccount(parsed, accounts);
    const duplicate = parsed.transRef ? findDuplicateSlipRef(parsed.transRef, opts.excludePayId) : null;

    return {
      ok: !!(qr.valid || ocrOk),
      engine: 'offline',
      qrFound: !!qr.valid,
      ocrOk,
      ocrError,
      data: parsed,
      matchedAccount,
      duplicate,
      rawText,
    };
  }

  // ── 6. Optional Gemini 2.5 Flash Vision OCR (via Cloudflare Worker) ─────────
  async function scanWithGemini(dataUrl, opts = {}) {
    const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
    const accounts = Array.isArray(opts.accounts)
      ? opts.accounts
      : (typeof DB !== 'undefined' && typeof DB.getTransferAccounts === 'function' ? DB.getTransferAccounts() : []);

    // Run instant local QR scan in parallel so transRef / bank code is guaranteed
    let qr = { valid: false };
    try {
      const img = await _loadImage(dataUrl);
      qr = _scanQrFromImage(img);
    } catch {}

    if (onStatus) onStatus('กำลังอ่านสลิปด้วย AI (Gemini)...');
    const { base, orgId } = _workerBase();
    const headers = await _authHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/ocr-slip`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        imageBase64: dataUrl,
        accounts: accounts.map(a => ({
          bank: a.bank || '',
          name: a.name || '',
          number: a.accountNo || a.number || '',
        })),
      }),
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.error || `Gemini OCR HTTP ${res.status}`);
    }

    const d = Object.assign({
      amount: null,
      dateISO: '',
      dateBE: '',
      timeHHMM: '',
      sourceBankCode: '',
      destBankCode: '',
      destAccountName: '',
      destAccountDigits: '',
      transRef: '',
    }, json.data || {});

    if (qr.valid) {
      if (qr.sourceBankCode && !d.sourceBankCode) d.sourceBankCode = qr.sourceBankCode;
      if (qr.transRef) d.transRef = qr.transRef; // QR transRef is exact
    }
    if (d.dateISO && !d.dateBE) d.dateBE = isoToBE(d.dateISO);

    const matchedAccount = matchTransferAccount(d, accounts);
    const duplicate = d.transRef ? findDuplicateSlipRef(d.transRef, opts.excludePayId) : null;

    return {
      ok: true,
      engine: 'gemini',
      model: json.model || 'gemini-2.5-flash',
      qrFound: !!qr.valid,
      ocrOk: true,
      ocrError: '',
      data: d,
      matchedAccount,
      duplicate,
    };
  }

  // ── 7. Admin-Only Write-Only Gemini API Key Config ──────────────────────────
  async function getConfig() {
    const { base, orgId } = _workerBase();
    const headers = await _authHeaders();
    const res = await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/ocr-config`, {
      method: 'GET',
      headers,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  async function saveConfig(apiKey, test = true) {
    const { base, orgId } = _workerBase();
    const headers = await _authHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/ocr-config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ apiKey: String(apiKey || '').trim(), test: test !== false }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  async function deleteConfig() {
    const { base, orgId } = _workerBase();
    const headers = await _authHeaders();
    const res = await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/ocr-config`, {
      method: 'DELETE',
      headers,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  // ── 8. User Preference (Default: Offline-First) ─────────────────────────────
  function shouldPreferAi() {
    try { return localStorage.getItem(PREF_AI_KEY) === '1'; } catch { return false; }
  }

  function setPreferAi(flag) {
    try { localStorage.setItem(PREF_AI_KEY, flag ? '1' : '0'); } catch {}
  }

  window.SlipOCR = {
    THAI_BANK_CODES,
    parseTlv,
    parseThaiSlipQr,
    parseThaiSlipText,
    isoToBE,
    bankCodeToSelectValue,
    matchTransferAccount,
    findDuplicateSlipRef,
    scanOffline,
    scanWithGemini,
    getConfig,
    saveConfig,
    deleteConfig,
    shouldPreferAi,
    setPreferAi,
  };
})();
