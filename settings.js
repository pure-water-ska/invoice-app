const session = Auth.require();
const _canSettings = Auth.isAdmin() || Auth.can('export_backup') || Auth.can('import_backup') || Auth.can('export_zip') || Auth.can('import_zip');
if (!_canSettings) { alert('คุณไม่มีสิทธิ์เข้าถึงหน้านี้'); location.href = 'dashboard.html'; }
DB.init();
Nav.render('settings');

window.addEventListener('DOMContentLoaded', () => {
  loadCompanySettings();
  loadAutoBackup();
  loadAutoRestorePoint();
  renderStorageBar();
  renderStorageCleanup();
  renderLogCounts();
  loadStats();
  loadVersionInfo();
  initNotificationSettings();
  initFolderSettings();
  initZipSections();
  renderLocalFolderCard();
  if (Auth.isAdmin()) renderErrorLog();
  renderFsStatus();
  if (Auth.isAdmin() && window.R2) {
    const ob = document.getElementById('r2OrgBadge');
    if (ob) ob.textContent = 'org: ' + R2.orgId();
    if (window.Sync && Sync.ready) {
      refreshR2Stats();
      if (window.SlipOCR) refreshGeminiOcrConfig();
    }
  }
  if (Auth.isAdmin() && window.PcMirror) renderPcMirrorCard();
  window.addEventListener('sync:error', renderFsStatus);
  window.addEventListener('sync:ready', () => {
    renderFsStatus();
    if (Auth.isAdmin() && window.R2) {
      refreshR2Stats();
      if (window.SlipOCR) refreshGeminiOcrConfig();
    }
    if (Auth.isAdmin() && window.PcMirror) refreshPcMirrorPending();
    loadCompanySettings();   // reload form fields after Firestore data arrives
    loadAutoBackup();        // reload auto-backup toggle
    loadAutoRestorePoint();  // reload auto restore point toggles
    loadStats();             // reload invoice/payment counts
  });

  // ── Admin settings broadcast: re-render form when Firestore pushes a remote change ──
  window.addEventListener('sync:updated', (e) => {
    if (e.detail?.key !== 'wt_settings') return;
    loadCompanySettings();
    loadAutoBackup();
    loadAutoRestorePoint();
    Utils.showAlert('<i class="bi bi-person-check me-1"></i>ผู้ดูแลระบบอัปเดตการตั้งค่าระบบแล้ว', 'info');
  });
  ['companyName','address','phone'].forEach(id =>
    document.getElementById(id).addEventListener('input', updatePreview)
  );
  document.getElementById('showHeader').addEventListener('change', updatePreview);
});

/* ─── Folder Settings ──────────────────────────────────────────────────── */
async function initFolderSettings() {
  if (!window.showDirectoryPicker) {
    document.getElementById('fsApiAlert').classList.remove('d-none');
    document.getElementById('btnPickPdf').disabled    = true;
    document.getElementById('btnPickBackup').disabled = true;
    return;
  }
  const pdfH    = await IDB.get('pdf_dir');
  const backupH = await IDB.get('backup_dir');
  document.getElementById('pdfFolderName').value    = pdfH    ? pdfH.name    : '';
  document.getElementById('backupFolderName').value = backupH ? backupH.name : '';
}

async function pickFolder(type) {
  if (!window.showDirectoryPicker) return;
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await IDB.set(type + '_dir', handle);
    document.getElementById(type + 'FolderName').value = handle.name;
    try { DB.logActivity(session.userId, session.username, 'เลือกโฟลเดอร์', { type, name: handle.name }); } catch {}
    Utils.showAlert(`<i class="bi bi-check-circle me-1"></i>เลือก ${type === 'pdf' ? 'PDF' : 'Backup'} Folder: <strong>${handle.name}</strong> สำเร็จ`);
  } catch(e) {
    if (e.name !== 'AbortError') Utils.showAlert('เลือก Folder ล้มเหลว: ' + e.message, 'danger');
  }
}

async function clearFolder(type) {
  await IDB.set(type + '_dir', null);
  document.getElementById(type + 'FolderName').value = '';
  try { DB.logActivity(session.userId, session.username, 'ล้างโฟลเดอร์', { type }); } catch {}
  Utils.showAlert('ล้าง Folder แล้ว', 'info');
}

async function saveBackupToFolder(content, filename) {
  try {
    const handle = await IDB.get('backup_dir');
    if (!handle) return false;
    const perm = await handle.requestPermission({ mode: 'readwrite' });
    if (perm !== 'granted') return false;
    const fh = await handle.getFileHandle(filename, { create: true });
    const w  = await fh.createWritable();
    await w.write(new Blob([content], { type: 'application/json' }));
    await w.close();
    return true;
  } catch(e) {
    console.warn('Backup folder save:', e);
    return false;
  }
}

/* ─── Local Folder Sync ─────────────────────────────────────────────────── */

async function renderLocalFolderCard() {
  const card = document.getElementById('localFolderSyncCard');
  if (!card) return;

  // No File System Access API support at all
  if (!window.showDirectoryPicker) {
    document.getElementById('lfsNoApiAlert').classList.remove('d-none');
    document.getElementById('lfsBody').style.opacity = '0.4';
    document.getElementById('lfsBody').style.pointerEvents = 'none';
    document.getElementById('lfsBadge').textContent  = 'ไม่รองรับ';
    document.getElementById('lfsBadge').className    = 'badge bg-secondary';
    return;
  }

  const nameEl        = document.getElementById('lfsFolderName');
  const badgeEl       = document.getElementById('lfsBadge');
  const statusEl      = document.getElementById('lfsStatus');
  const btnReconnect  = document.getElementById('btnLfsReconnect');
  const btnWriteAll   = document.getElementById('btnLfsWriteAll');
  const btnRestore    = document.getElementById('btnLfsRestore');
  const btnDisconnect = document.getElementById('btnLfsDisconnect');

  // ── SOURCE OF TRUTH: read the saved handle DIRECTLY from IDB ───────────────
  // Identical approach to the PDF/Backup folder card (initFolderSettings), which
  // never loses its path. This does NOT depend on the LocalFolderSync module
  // being loaded or its async init() having finished, so the folder name never
  // shows as "gone" after a logout→login navigation.
  // Bare IDB — idb.js declares `const IDB`, so window.IDB is always undefined.
  let handle = null;
  try { handle = (typeof IDB !== 'undefined') ? await IDB.get('local_folder_handle') : null; } catch {}

  // Always register listeners so the card flips to "connected" once the module
  // finishes init() / re-grants permission.
  window.addEventListener('localfolder:connected',     renderLocalFolderCard, { once: true });
  window.addEventListener('localfolder:disconnected',  renderLocalFolderCard, { once: true });
  window.addEventListener('localfolder:permissionlost', renderLocalFolderCard, { once: true });

  // No folder ever selected → truly not connected
  if (!handle || !handle.name) {
    nameEl.value = '';
    badgeEl.textContent = 'ไม่ได้เชื่อมต่อ';
    badgeEl.className   = 'badge bg-secondary text-white';
    statusEl.textContent = 'เลือกโฟลเดอร์เพื่อเริ่มซิงค์อัตโนมัติ';
    btnReconnect.classList.add('d-none');
    btnWriteAll.classList.add('d-none');
    btnRestore.classList.add('d-none');
    btnDisconnect.classList.add('d-none');
    return;
  }

  // A folder IS saved — show its name no matter what (like the PDF card).
  nameEl.value = handle.name;

  // Permission/connection state is a secondary layer from the module (if loaded).
  const connected = !!(window.LocalFolderSync && LocalFolderSync.getStatus().connected);

  if (connected) {
    badgeEl.textContent = '✓ เชื่อมต่อแล้ว';
    badgeEl.className   = 'badge bg-success text-white';
    statusEl.textContent = `กำลังซิงค์ไปยัง: ${handle.name}`;
    btnReconnect.classList.add('d-none');
    btnWriteAll.classList.remove('d-none');
  } else {
    badgeEl.textContent = '⚠ ต้องการสิทธิ์';
    badgeEl.className   = 'badge bg-warning text-dark';
    statusEl.innerHTML  = `โฟลเดอร์ <strong>${handle.name}</strong> ต้องการสิทธิ์ใหม่ — กด <em>เชื่อมต่อใหม่</em>`;
    btnReconnect.classList.remove('d-none');
    btnWriteAll.classList.add('d-none');
  }
  btnRestore.classList.remove('d-none');
  btnDisconnect.classList.remove('d-none');
}

async function lfsSelectFolder() {
  if (!window.LocalFolderSync) return;
  try {
    const name = await LocalFolderSync.selectFolder();
    try { DB.logActivity(session.userId, session.username, 'เชื่อมต่อ Local Folder Sync', { name }); } catch {}
    Utils.showAlert(`<i class="bi bi-check-circle me-1"></i>เชื่อมต่อโฟลเดอร์ <strong>${name}</strong> สำเร็จ — กำลังบันทึกข้อมูล…`);
    renderLocalFolderCard();
  } catch (e) {
    if (e.name !== 'AbortError') Utils.showAlert('เลือกโฟลเดอร์ล้มเหลว: ' + e.message, 'danger');
  }
}

async function lfsReconnect() {
  if (!window.LocalFolderSync) return;
  try {
    const ok = await LocalFolderSync.reconnect();
    if (ok) Utils.showAlert('<i class="bi bi-check-circle me-1"></i>เชื่อมต่อโฟลเดอร์ใหม่สำเร็จ — กำลังบันทึกข้อมูล…');
    else    Utils.showAlert('ไม่ได้รับสิทธิ์ — กรุณาลองเลือกโฟลเดอร์ใหม่', 'warning');
    renderLocalFolderCard();
  } catch (e) {
    Utils.showAlert('Reconnect ล้มเหลว: ' + e.message, 'danger');
  }
}

async function lfsWriteAll() {
  if (!window.LocalFolderSync) return;
  const btn = document.getElementById('btnLfsWriteAll');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังบันทึก…';
  try {
    await LocalFolderSync.writeAll();
    Utils.showAlert('<i class="bi bi-check-circle me-1"></i>บันทึกข้อมูลทุก Key ลงโฟลเดอร์สำเร็จ');
  } catch (e) {
    Utils.showAlert('บันทึกล้มเหลว: ' + e.message, 'danger');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

async function lfsRestore() {
  if (!window.LocalFolderSync) return;
  const confirmed = await Utils.confirm(
    'Restore จากโฟลเดอร์?\n\n' +
    'ข้อมูลทุกอย่างในระบบจะถูกแทนที่ด้วยไฟล์จากโฟลเดอร์ที่เลือก\n' +
    'แนะนำให้ Export Backup ก่อน!\n\n' +
    'กด OK เพื่อดำเนินการต่อ'
  );
  if (!confirmed) return;

  const btn = document.getElementById('btnLfsRestore');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลัง Restore…';

  try {
    const data = await LocalFolderSync.restore();
    const keys = Object.keys(data);
    if (keys.length === 0) { Utils.showAlert('ไม่พบไฟล์ .json ในโฟลเดอร์', 'warning'); return; }

    let restored = 0;
    for (const key of keys) {
      // Only restore keys that belong to the DB (ignore unknown keys)
      if (!Object.values(DB.K).includes(key)) continue;
      DB._set(key, data[key]);
      restored++;
    }
    Utils.showAlert(
      `<i class="bi bi-check-circle me-1"></i>Restore สำเร็จ — นำเข้า ${restored} keys จากโฟลเดอร์ กรุณา Reload หน้าเพื่อดูข้อมูลล่าสุด`,
      'success'
    );
    DB.logActivity(session.userId, session.username, 'Restore จาก Local Folder', { keys: restored });
  } catch (e) {
    Utils.showAlert('Restore ล้มเหลว: ' + e.message, 'danger');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

async function lfsDisconnect() {
  if (!window.LocalFolderSync) return;
  if (!await Utils.confirm('ยกเลิกการเชื่อมต่อโฟลเดอร์?\n\nข้อมูลในโฟลเดอร์จะไม่ถูกลบ แค่หยุดซิงค์เท่านั้น')) return;
  await LocalFolderSync.disconnect();
  try { DB.logActivity(session.userId, session.username, 'ยกเลิก Local Folder Sync', {}); } catch {}
  Utils.showAlert('ยกเลิกการเชื่อมต่อโฟลเดอร์แล้ว', 'info');
  renderLocalFolderCard();
}

/* ─── Company Settings ──────────────────────────────────────────────────── */
function loadCompanySettings() {
  const cfg = DB.getSettings();
  document.getElementById('companyName').value  = cfg.companyName || '';
  document.getElementById('address').value      = cfg.address     || '';
  document.getElementById('phone').value        = cfg.phone       || '';
  document.getElementById('taxId').value        = cfg.taxId       || '';
  document.getElementById('showHeader').checked = cfg.showHeader === true; // default false (hidden)
  const stEl = document.getElementById('sessionTimeoutMin');
  if (stEl) stEl.value = (cfg.sessionTimeoutMin !== undefined && cfg.sessionTimeoutMin !== null) ? cfg.sessionTimeoutMin : 30;
  updatePreview();
}

function updatePreview() {
  const phone      = document.getElementById('phone').value;
  const showHeader = document.getElementById('showHeader').checked;
  const headerRow  = document.getElementById('prev_header_row');
  document.getElementById('prev_name').textContent    = document.getElementById('companyName').value;
  document.getElementById('prev_address').textContent = document.getElementById('address').value;
  document.getElementById('prev_phone').textContent   = phone ? 'โทร. ' + phone : '';
  if (headerRow) headerRow.style.display = showHeader ? '' : 'none';
}

function saveCompanySettings() {
  const cfg = DB.getSettings();
  const upd = {
    ...cfg,
    companyName: document.getElementById('companyName').value.trim(),
    address:     document.getElementById('address').value.trim(),
    phone:       document.getElementById('phone').value.trim(),
    taxId:       document.getElementById('taxId').value.trim(),
    showHeader:  document.getElementById('showHeader').checked,
  };
  const _stRaw = parseInt(document.getElementById('sessionTimeoutMin').value, 10);
  const _st = isNaN(_stRaw) ? 30 : Math.max(0, Math.min(1440, _stRaw));
  upd.sessionTimeoutMin = _st;
  DB.saveSettings(upd);
  if (typeof window._restartIdleTimer === 'function') window._restartIdleTimer();
  DB.logActivity(session.userId, session.username, 'แก้ไขตั้งค่าระบบ', { sessionTimeoutMin: _st });
  Utils.showAlert('บันทึกการตั้งค่าสำเร็จ');
  updatePreview();
}

/* ─── Auto Backup ───────────────────────────────────────────────────────── */
function loadAutoBackup() {
  const cfg  = DB.getSettings();
  const ab   = cfg.autoBackup || {};
  document.getElementById('abEnabled').checked       = !!ab.enabled;
  document.getElementById('abInterval').value        = ab.interval || 'weekly';
  document.getElementById('abAutoDownload').checked  = !!ab.autoDownload;
  updateAbUi();

  const statusEl = document.getElementById('abStatus');
  if (ab.lastBackupAt) {
    const due = isBackupDue();
    statusEl.innerHTML = `
      <i class="bi bi-${due ? 'exclamation-circle text-warning' : 'check-circle text-success'} me-1"></i>
      สำรองล่าสุด: <strong>${Utils.formatDateTimeTH(ab.lastBackupAt)}</strong>
      ${due ? '— <span class="text-warning fw-semibold">ถึงเวลาสำรองข้อมูลแล้ว!</span>' : '— อัปเดตล่าสุด'}`;
  } else {
    statusEl.innerHTML = `<i class="bi bi-exclamation-circle text-muted me-1"></i>ยังไม่เคยสำรองข้อมูล`;
  }

  // Check if auto-download should fire
  const ab2 = DB.getSettings().autoBackup || {};
  if (ab2.enabled && ab2.autoDownload && isBackupDue()) {
    exportFull();
  } else {
    renderBackupDueBanner();
  }
}

function updateAbUi() {
  const enabled = document.getElementById('abEnabled').checked;
  document.getElementById('abIntervalWrap').style.opacity    = enabled ? '1' : '0.4';
  document.getElementById('abAutoDownloadWrap').style.opacity = enabled ? '1' : '0.4';
}

function saveAutoBackupConfig() {
  const cfg = DB.getSettings();
  cfg.autoBackup = {
    enabled:      document.getElementById('abEnabled').checked,
    interval:     document.getElementById('abInterval').value,
    autoDownload: document.getElementById('abAutoDownload').checked,
    lastBackupAt: (cfg.autoBackup || {}).lastBackupAt || null
  };
  DB.saveSettings(cfg);
  DB.logActivity(session.userId, session.username, 'แก้ไขตั้งค่า Auto Backup', cfg.autoBackup);
  Utils.showAlert('บันทึกการตั้งค่า Auto Backup สำเร็จ');
  loadAutoBackup();
}

function loadAutoRestorePoint() {
  const arp = (DB.getSettings() || {}).autoRestorePoint || {};
  document.getElementById('arpOnLogout').checked = arp.onLogout !== false;
  document.getElementById('arpOnClose').checked  = arp.onClose  !== false;
}

function saveAutoRestorePointConfig() {
  const cfg = DB.getSettings();
  cfg.autoRestorePoint = {
    onLogout: document.getElementById('arpOnLogout').checked,
    onClose:  document.getElementById('arpOnClose').checked,
  };
  DB.saveSettings(cfg);
  try { DB.logActivity(session.userId, session.username, 'แก้ไขตั้งค่า Auto Restore Point', cfg.autoRestorePoint); } catch {}
  Utils.showAlert('บันทึกการตั้งค่า Auto Restore Point สำเร็จ');
}

function isBackupDue() { return DB.isBackupDue(); }

function markBackupDone() {
  DB.markBackupDone();
  loadAutoBackup();
}

function renderBackupDueBanner() {
  const banner = document.getElementById('backupDueBanner');
  if (!banner || !isBackupDue()) { if (banner) banner.innerHTML = ''; return; }
  const ab = DB.getSettings().autoBackup;
  const intervalLabel = { daily: 'ทุกวัน', weekly: 'ทุกสัปดาห์', monthly: 'ทุกเดือน' }[ab.interval] || '';
  banner.innerHTML = `
    <div class="alert alert-warning alert-dismissible mb-0 rounded-0 d-flex align-items-center gap-3" role="alert">
      <i class="bi bi-exclamation-triangle-fill fs-5 flex-shrink-0"></i>
      <div class="flex-grow-1">
        <strong>ถึงเวลาสำรองข้อมูลแล้ว!</strong>
        ตั้งค่าไว้: <em>${intervalLabel}</em>
        ${ab.lastBackupAt ? ` — สำรองล่าสุด: ${Utils.formatDateTimeTH(ab.lastBackupAt)}` : ' — ยังไม่เคยสำรอง'}
      </div>
      <button class="btn btn-warning btn-sm flex-shrink-0" onclick="exportFull()">
        <i class="bi bi-download me-1"></i>Backup ทันที
      </button>
      <button type="button" class="btn-close" data-bs-dismiss="alert"></button>
    </div>`;
}

/* ─── Storage Bar ───────────────────────────────────────────────────────── */
function renderStorageBar() {
  let used = 0;
  for (const k in localStorage) {
    if (k.startsWith('wt_')) used += (localStorage.getItem(k) || '').length * 2;
  }
  const limit = 5 * 1024 * 1024;
  const pct   = Math.min(100, (used / limit) * 100);
  const colorClass = pct > 80 ? 'bg-danger' : pct > 60 ? 'bg-warning' : 'bg-success';
  document.getElementById('storageBar').innerHTML = `
    <div class="d-flex justify-content-between text-muted small mb-1">
      <span><i class="bi bi-hdd me-1"></i>พื้นที่ localStorage ที่ใช้</span>
      <span>${fmtBytes(used)} / ~5 MB (${pct.toFixed(1)}%)</span>
    </div>
    <div class="progress" style="height:8px">
      <div class="progress-bar ${colorClass}" style="width:${pct.toFixed(1)}%"></div>
    </div>`;
}

function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(2) + ' MB';
}

/* ─── Storage Cleanup ────────────────────────────────────────────────────── */
function _lsKeyBytes(key) {
  return (localStorage.getItem(key) || '').length * 2; // UTF-16 bytes
}

function renderStorageCleanup() {
  const el = document.getElementById('storageCleanupBody');
  if (!el) return;

  const LOG_KEYS   = [DB.K.ACTIVITY, DB.K.LOGINS, DB.K.ERRORS];
  const PRICE_KEY  = DB.K.PRICE_HISTORY;

  let logBytes = 0, priceBytes = 0, businessBytes = 0;
  for (const k in localStorage) {
    if (!k.startsWith('wt_')) continue;
    const b = _lsKeyBytes(k);
    if (LOG_KEYS.includes(k))  logBytes      += b;
    else if (k === PRICE_KEY)  priceBytes    += b;
    else                       businessBytes += b;
  }
  const totalBytes = logBytes + priceBytes + businessBytes;
  const limit      = 5 * 1024 * 1024;
  const pct        = Math.min(100, (totalBytes / limit) * 100);
  const barColor   = pct > 80 ? 'bg-danger' : pct > 60 ? 'bg-warning' : 'bg-success';

  const fsReady    = !!(window.Sync && Sync.ready && Sync._db);
  const priceCount = DB.getPriceHistory().length;
  const logCount   = DB.getActivity().length + DB.getLogins().length + DB.getErrors().length;

  el.innerHTML = `
    <div class="d-flex justify-content-between text-muted small mb-1">
      <span><i class="bi bi-hdd me-1"></i>พื้นที่ใช้ทั้งหมด</span>
      <span>${fmtBytes(totalBytes)} / ~5 MB (${pct.toFixed(1)}%)</span>
    </div>
    <div class="progress mb-3" style="height:8px">
      <div class="progress-bar ${barColor}" style="width:${pct.toFixed(1)}%"></div>
    </div>
    <div class="row g-2 mb-3">
      <div class="col-4">
        <div class="border rounded p-2 text-center">
          <div class="small text-muted mb-1">ข้อมูลธุรกิจ</div>
          <div class="fw-semibold small">${fmtBytes(businessBytes)}</div>
        </div>
      </div>
      <div class="col-4">
        <div class="border rounded p-2 text-center">
          <div class="small text-muted mb-1">ประวัติราคา</div>
          <div class="fw-semibold small">${fmtBytes(priceBytes)}</div>
        </div>
      </div>
      <div class="col-4">
        <div class="border rounded p-2 text-center">
          <div class="small text-muted mb-1">ล็อกกิจกรรม</div>
          <div class="fw-semibold small ${logBytes > 512 * 1024 ? 'text-danger' : ''}">${fmtBytes(logBytes)}</div>
        </div>
      </div>
    </div>

    <div class="border rounded mb-3 overflow-hidden">
      <div class="d-flex align-items-start gap-3 p-3 border-bottom">
        <input type="checkbox" id="scLogs" class="form-check-input flex-shrink-0" style="margin-top:3px"
          ${logCount > 0 ? 'checked' : ''} ${logCount === 0 ? 'disabled' : ''} onchange="updateCleanupPreview()">
        <div>
          <label for="scLogs" class="fw-semibold small mb-1 d-block" style="cursor:pointer">
            ล็อกกิจกรรม
            <span class="badge bg-danger bg-opacity-10 text-danger ms-1 fw-normal">ปลอดภัยล้างได้</span>
          </label>
          <div class="text-muted" style="font-size:12px">
            wt_activity · wt_logins · wt_errors — ไม่ซิงก์กับ Firestore ·
            ${logCount.toLocaleString('th-TH')} รายการ · ${fmtBytes(logBytes)}
          </div>
        </div>
      </div>
      <div class="d-flex align-items-start gap-3 p-3 border-bottom">
        <input type="checkbox" id="scPrice" class="form-check-input flex-shrink-0" style="margin-top:3px"
          ${priceCount > 500 ? 'checked' : ''} ${priceCount === 0 ? 'disabled' : ''} onchange="updateCleanupPreview()">
        <div>
          <label for="scPrice" class="fw-semibold small mb-1 d-block" style="cursor:pointer">
            ประวัติราคา — เก็บล่าสุด
            <input type="number" id="scPriceKeep" value="500" min="50" max="9999"
              class="form-control form-control-sm d-inline-block mx-1"
              style="width:68px;padding:1px 6px;font-size:12px"
              oninput="updateCleanupPreview()">
            รายการ
            <span class="badge bg-success bg-opacity-10 text-success ms-1 fw-normal">ตัดทิ้งบางส่วน</span>
          </label>
          <div class="text-muted" style="font-size:12px">
            wt_price_history · ${priceCount.toLocaleString('th-TH')} รายการ · ${fmtBytes(priceBytes)}
          </div>
        </div>
      </div>
      <div class="d-flex align-items-start gap-3 p-3 ${!fsReady ? 'opacity-50' : ''}">
        <input type="checkbox" class="form-check-input flex-shrink-0" style="margin-top:3px" disabled>
        <div>
          <label class="fw-semibold small mb-1 d-block">
            ข้อมูลธุรกิจ (ใบกำกับ, ลูกค้า, สินค้า …)
            <span class="badge bg-secondary bg-opacity-25 text-secondary ms-1 fw-normal">
              ${fsReady ? 'ยังไม่รองรับ' : 'ต้องการ Firestore'}
            </span>
          </label>
          <div class="text-muted" style="font-size:12px">
            ${fsReady
              ? 'Firestore พร้อมแล้ว — ฟีเจอร์นี้ยังไม่รองรับในเวอร์ชันนี้'
              : 'เปิด Firestore Sync ก่อนจึงจะล้างข้อมูลธุรกิจได้'}
          </div>
        </div>
      </div>
    </div>

    <div id="scPreviewAlert" class="d-none mb-3"></div>
    <div class="d-flex gap-2 justify-content-end">
      <button class="btn btn-outline-secondary btn-sm" onclick="renderStorageCleanup()">
        <i class="bi bi-arrow-clockwise me-1"></i>รีเฟรช
      </button>
      <button class="btn btn-warning btn-sm" id="btnRunCleanup" onclick="runStorageCleanup()" disabled>
        <i class="bi bi-trash me-1"></i>ล้างข้อมูลที่เลือก
      </button>
    </div>
  `;

  updateCleanupPreview();
}

function updateCleanupPreview() {
  const logsChecked  = document.getElementById('scLogs')?.checked  ?? false;
  const priceChecked = document.getElementById('scPrice')?.checked ?? false;
  const keepN        = parseInt(document.getElementById('scPriceKeep')?.value || '500', 10);

  let willFree = 0;
  if (logsChecked) {
    [DB.K.ACTIVITY, DB.K.LOGINS, DB.K.ERRORS].forEach(k => willFree += _lsKeyBytes(k));
  }
  if (priceChecked) {
    const priceCount = DB.getPriceHistory().length;
    if (priceCount > keepN) {
      const cur = _lsKeyBytes(DB.K.PRICE_HISTORY);
      willFree += Math.round(cur * (priceCount - keepN) / priceCount);
    }
  }

  const alertEl = document.getElementById('scPreviewAlert');
  const btnEl   = document.getElementById('btnRunCleanup');
  if (!alertEl) return;

  if (willFree === 0) {
    alertEl.className = 'alert alert-secondary small py-2 mb-3';
    alertEl.classList.remove('d-none');
    alertEl.innerHTML = '<i class="bi bi-info-circle me-1"></i>ไม่มีรายการที่เลือก หรือข้อมูลว่างอยู่แล้ว';
    if (btnEl) btnEl.disabled = true;
  } else {
    let totalBytes = 0;
    for (const k in localStorage) {
      if (k.startsWith('wt_')) totalBytes += _lsKeyBytes(k);
    }
    const afterPct = Math.min(100, ((totalBytes - willFree) / (5 * 1024 * 1024)) * 100);
    alertEl.className = 'alert alert-warning small py-2 mb-3';
    alertEl.classList.remove('d-none');
    alertEl.innerHTML = `<i class="bi bi-trash me-1"></i>จะล้างประมาณ <strong>${fmtBytes(willFree)}</strong>
      — คาดว่า localStorage จะเหลือ ~${afterPct.toFixed(0)}% หลังล้าง`;
    if (btnEl) btnEl.disabled = false;
  }
}

async function runStorageCleanup() {
  const logsChecked  = document.getElementById('scLogs')?.checked  ?? false;
  const priceChecked = document.getElementById('scPrice')?.checked ?? false;
  if (!logsChecked && !priceChecked) {
    Utils.showAlert('ไม่มีรายการที่เลือก', 'warning'); return;
  }

  const lines = [];
  if (logsChecked)  lines.push('• ล็อกกิจกรรมทั้งหมด (activity, logins, errors)');
  if (priceChecked) {
    const keepN = parseInt(document.getElementById('scPriceKeep')?.value || '500', 10);
    lines.push(`• ประวัติราคา (เก็บล่าสุด ${keepN.toLocaleString('th-TH')} รายการ)`);
  }
  if (!await Utils.confirm(`จะล้างข้อมูลต่อไปนี้:\n\n${lines.join('\n')}\n\nยืนยันหรือไม่?`)) return;

  let freed = 0;

  if (logsChecked) {
    const before = _lsKeyBytes(DB.K.ACTIVITY) + _lsKeyBytes(DB.K.LOGINS) + _lsKeyBytes(DB.K.ERRORS);
    DB._set(DB.K.ACTIVITY, []);
    DB._set(DB.K.LOGINS,   []);
    DB.clearErrors();
    freed += before;
  }

  if (priceChecked) {
    const keepN   = parseInt(document.getElementById('scPriceKeep')?.value || '500', 10);
    const before  = _lsKeyBytes(DB.K.PRICE_HISTORY);
    const history = DB.getPriceHistory();
    if (history.length > keepN) {
      DB.savePriceHistory(history.slice(0, keepN)); // newest first (unshift order)
      freed += Math.max(0, before - _lsKeyBytes(DB.K.PRICE_HISTORY));
    }
  }

  DB.logActivity(session.userId, session.username, 'ล้าง localStorage', { freed: fmtBytes(freed) });

  Utils.showAlert(
    `<i class="bi bi-check-circle me-1"></i>ล้างสำเร็จ — เพิ่มพื้นที่ว่าง ~${fmtBytes(freed)}`,
    'success'
  );
  renderStorageBar();
  renderLogCounts();
  renderStorageCleanup();
}

/* ─── Log Counts ────────────────────────────────────────────────────────── */
function renderLogCounts() {
  const acts = DB.getActivity();
  const arch = DB.getActivityArchive ? DB.getActivityArchive() : [];
  const logs = DB.getLogins();
  const archTxt = arch.length ? ` (archive: ${arch.length.toLocaleString('th-TH')})` : '';
  document.getElementById('activityLogCount').textContent = `${acts.length.toLocaleString('th-TH')} รายการ${archTxt}`;
  document.getElementById('loginLogCount').textContent    = `${logs.length.toLocaleString('th-TH')} รายการ`;
}

/* ─── Archive Logs ──────────────────────────────────────────────────────── */
async function archiveLogs() {
  const arch = DB.getActivityArchive ? DB.getActivityArchive() : [];
  if (!await Utils.confirm(`ย้าย Activity Log ที่เก่ากว่า 6 เดือนไปยัง Archive?\n(Archive ปัจจุบัน: ${arch.length} รายการ)`)) return;
  const result = DB.archiveOldLogs(6);
  if (result.archived === 0) {
    Utils.showAlert('ไม่มี Log ที่เก่ากว่า 6 เดือน', 'info'); return;
  }
  Utils.showAlert(`<i class="bi bi-archive me-1"></i>Archive สำเร็จ — ย้าย <strong>${result.archived}</strong> รายการ, เหลือ <strong>${result.remaining}</strong> รายการใน Log ปัจจุบัน`);
  renderLogCounts();
  renderStorageBar();
}

/* ─── Helpers ───────────────────────────────────────────────────────────── */
function dateStamp() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function toCSV(headers, rows) {
  const BOM    = '﻿'; // UTF-8 BOM — Excel จะอ่าน Thai ได้ถูกต้อง
  const escape = v => {
    const s = String(v ?? '').replace(/"/g, '""');
    return (s.includes(',') || s.includes('"') || s.includes('\n')) ? `"${s}"` : s;
  };
  return BOM + [headers, ...rows].map(r => r.map(escape).join(',')).join('\n');
}

/* ─── Manual Backup Exports ─────────────────────────────────────────────── */
function buildBackupPayload(opts = {}) {
  // opts: { includeLogs, includeData, includeConfig }
  // NOTE: this local builder shadows DB.buildBackupPayload() — keep their key
  // sets in sync. (The 2.1 keys were added to DB's version but this one was
  // missed, so Settings exports stayed at 2.0 without returns/cap/price
  // history/transfer accounts/counter.)
  const { includeLogs = true, includeData = true, includeConfig = true } = opts;
  const d = {
    exportDate:    new Date().toISOString(),
    exportVersion: '2.1'
  };
  if (includeConfig) {
    d.settings         = DB.getSettings();
    d.payMethods       = DB.getPayMethods();
    d.pricing          = DB.getPricing();
    d.transferAccounts = DB.getTransferAccounts();
    d.invCounter       = DB._getObj(DB.K.COUNTER, {});
  }
  if (includeData) {
    d.users      = DB.getUsers().map(u => ({ ...u, password: '[HASHED]' }));
    d.customers  = DB.getCustomers();
    d.products   = DB.getProducts();
    d.invoices   = DB.getInvoices();
    d.payments   = DB.getPayments();
    d.versions   = DB.getVersions();
    d.returns       = DB.getReturns();
    d.capColors     = DB.getCapColors();
    d.capReceipts   = DB.getCapReceipts();
    d.capDeductions = DB.getCapDeductions();
    d.priceHistory  = DB.getPriceHistory();
  }
  if (includeLogs) {
    d.activity   = DB.getActivity();
    d.logins     = DB.getLogins();
    d.errors     = DB.getErrors ? DB.getErrors() : [];
    d.writeStats = DB._getObj ? DB._getObj('wt_write_stats', {}) : {};
    d.readStats  = DB._getObj ? DB._getObj('wt_read_stats', {}) : {};
    d.appVersion = (typeof APP_VERSION !== 'undefined' && APP_VERSION && APP_VERSION.version) ? APP_VERSION.version : '';
  }
  return d;
}

async function exportFull() {
  const data = buildBackupPayload({ includeLogs: true, includeData: true, includeConfig: true });
  const json = JSON.stringify(data, null, 2);
  const fn   = `backup_full_${dateStamp()}.json`;
  downloadFile(json, fn, 'application/json');
  const toDir = await saveBackupToFolder(json, fn);
  markBackupDone();
  DB.logActivity(session.userId, session.username, 'Export ข้อมูล (Full Backup)', {});
  Utils.showAlert(`<i class="bi bi-check-circle me-1"></i>Full Backup สำเร็จ${toDir ? ' — บันทึกไปยัง Backup Folder ด้วย' : ''}`);
  renderStorageBar();
}

async function exportDataOnly() {
  const data = buildBackupPayload({ includeLogs: false, includeData: true, includeConfig: true });
  const json = JSON.stringify(data, null, 2);
  const fn   = `backup_data_${dateStamp()}.json`;
  downloadFile(json, fn, 'application/json');
  const toDir = await saveBackupToFolder(json, fn);
  markBackupDone();
  DB.logActivity(session.userId, session.username, 'Export ข้อมูล (Data Only)', {});
  Utils.showAlert(`Export ข้อมูล (ไม่รวม Log) สำเร็จ${toDir ? ' — บันทึกไปยัง Backup Folder ด้วย' : ''}`);
}

async function exportLogsOnly() {
  const data = buildBackupPayload({ includeLogs: true, includeData: false, includeConfig: false });
  const json = JSON.stringify(data, null, 2);
  const fn   = `logs_${dateStamp()}.json`;
  downloadFile(json, fn, 'application/json');
  await saveBackupToFolder(json, fn);
  DB.logActivity(session.userId, session.username, 'Export Logs', {});
  Utils.showAlert('Export Logs สำเร็จ');
}

async function exportConfigOnly() {
  const data = buildBackupPayload({ includeLogs: false, includeData: false, includeConfig: true });
  const json = JSON.stringify(data, null, 2);
  const fn   = `config_${dateStamp()}.json`;
  downloadFile(json, fn, 'application/json');
  await saveBackupToFolder(json, fn);
  DB.logActivity(session.userId, session.username, 'Export Config', {});
  Utils.showAlert('Export Config สำเร็จ');
}

/* ─── Export Logs (CSV / JSON) ──────────────────────────────────────────── */
function exportActivityLog(fmt) {
  const logs = DB.getActivity();
  if (fmt === 'json') {
    downloadFile(JSON.stringify(logs, null, 2), `activity_log_${dateStamp()}.json`, 'application/json');
  } else {
    const headers = ['วันที่-เวลา', 'ชื่อผู้ใช้', 'การกระทำ', 'รายละเอียด'];
    const rows    = logs.map(l => [
      Utils.formatDateTimeTH(l.timestamp),
      l.username,
      l.action,
      JSON.stringify(l.details || {})
    ]);
    downloadFile(toCSV(headers, rows), `activity_log_${dateStamp()}.csv`, 'text/csv;charset=utf-8');
  }
  DB.logActivity(session.userId, session.username, 'Export Activity Log', { format: fmt });
  Utils.showAlert(`Export Activity Log (${fmt.toUpperCase()}) สำเร็จ`);
}

function exportLoginLog(fmt) {
  const logs = DB.getLogins();
  if (fmt === 'json') {
    downloadFile(JSON.stringify(logs, null, 2), `login_log_${dateStamp()}.json`, 'application/json');
  } else {
    const headers = ['วันที่-เวลา', 'ชื่อผู้ใช้', 'สถานะ'];
    const rows    = logs.map(l => [
      Utils.formatDateTimeTH(l.timestamp),
      l.username,
      l.success ? 'สำเร็จ' : 'ล้มเหลว'
    ]);
    downloadFile(toCSV(headers, rows), `login_log_${dateStamp()}.csv`, 'text/csv;charset=utf-8');
  }
  DB.logActivity(session.userId, session.username, 'Export Login Log', { format: fmt });
  Utils.showAlert(`Export Login Log (${fmt.toUpperCase()}) สำเร็จ`);
}

/* ─── Import / Restore ──────────────────────────────────────────────────── */
async function importData(input, mode) {
  const file = input.files[0];
  if (!file) return;
  const modeLabel = mode === 'overwrite' ? 'เขียนทับข้อมูลทั้งหมด ⚠️' : 'เพิ่มข้อมูลใหม่ (Merge)';
  if (!await Utils.confirm(`Import ไฟล์: "${file.name}"\nโหมด: ${modeLabel}\n\nดำเนินการต่อหรือไม่?`)) {
    input.value = ''; return;
  }
  if (mode === 'overwrite' && !await Utils.confirm('⚠️ ยืนยันอีกครั้ง — ข้อมูลเดิมทั้งหมดจะถูกแทนที่!')) {
    input.value = ''; return;
  }

  // Disable buttons to prevent double-trigger during processing
  const btns = document.querySelectorAll('#jsonImportSection button');
  btns.forEach(b => { b.disabled = true; });

  try {
    // ── Blocking overlay: user can do nothing until the import fully lands ──
    const bp = Utils.blockingProgress;
    bp.open('กำลังนำเข้าและอัปโหลดข้อมูล', [
      { id: 'read',     label: 'อ่านไฟล์สำรอง' },
      { id: 'apply',    label: 'นำเข้าลงเครื่อง' },
      { id: 'hdd',      label: 'บันทึกลงดิสก์ (HDD)' },
      { id: 'up_inv',   label: 'อัปโหลดใบกำกับขึ้น Firestore' },
      { id: 'up_pay',   label: 'อัปโหลดการชำระเงิน' },
      { id: 'up_other', label: 'อัปโหลดราคา/เอกสารข้อมูล' },
    ]);
    bp.step('read', { state: 'run' });

    // ── Read & parse JSON ────────────────────────────────────────────────────
    Utils.showProgress('อ่านไฟล์...', 5);
    await new Promise(r => setTimeout(r, 0));

    let data;
    try { data = JSON.parse(await file.text()); } catch(pe) {
      throw new Error('ไฟล์ JSON ไม่ถูกต้อง (parse error): ' + pe.message);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error('ไฟล์ไม่ใช่ JSON object ที่ถูกต้อง');
    const knownKeys = ['customers','invoices','products','payments','versions','settings','users'];
    if (!knownKeys.some(k => data[k])) throw new Error('ไฟล์ไม่มีข้อมูลที่รู้จัก (ไม่พบ customers/invoices/products ฯลฯ)');
    if (mode === 'overwrite') {
      const totalRec = (data.customers?.length||0)+(data.invoices?.length||0)+(data.products?.length||0)+(data.payments?.length||0);
      if (totalRec === 0) throw new Error('ไฟล์มีข้อมูลว่างเปล่า ไม่สามารถ Overwrite ได้');
    }
    bp.step('read',  { state: 'done', detail: 'เสร็จ' });
    bp.step('apply', { state: 'run' });

    // ── Snapshot counts BEFORE import ────────────────────────────────────────
    const before = {
      customers: DB.getCustomers().length,
      products:  DB.getProducts().length,
      invoices:  DB.getInvoices().length,
      payments:  DB.getPayments().length,
    };

    // ── Settings & config ────────────────────────────────────────────────────
    Utils.showProgress('นำเข้าการตั้งค่า...', 10);
    await new Promise(r => setTimeout(r, 0));
    if (data.settings)   DB.saveSettings({ ...DB.getSettings(), ...data.settings });
    if (data.payMethods) DB.savePayMethods(data.payMethods);
    if (data.pricing)    DB.savePricing(data.pricing);
    // v2.1 backup keys (previously missing from backups entirely)
    if (Array.isArray(data.transferAccounts) && data.transferAccounts.length) {
      // Transfer accounts have no id — merge by name|bank
      const curAcc = DB.getTransferAccounts();
      const seenAcc = new Set(curAcc.map(a => (a.name || '') + '|' + (a.bank || '')));
      const addAcc = data.transferAccounts.filter(a => !seenAcc.has((a.name || '') + '|' + (a.bank || '')));
      if (typeof mode !== 'undefined' && mode === 'overwrite') DB.saveTransferAccounts(data.transferAccounts);
      else if (addAcc.length)   DB.saveTransferAccounts([...curAcc, ...addAcc]);
    }
    if (data.invCounter && typeof data.invCounter === 'object') {
      // Counter must NEVER go backwards (duplicate invoice numbers) — take the
      // per-key max regardless of mode.
      const curCnt = DB._getObj(DB.K.COUNTER, {});
      const mergedCnt = { ...data.invCounter };
      for (const k of Object.keys(curCnt)) mergedCnt[k] = Math.max(curCnt[k] || 0, mergedCnt[k] || 0);
      DB._set(DB.K.COUNTER, mergedCnt);
    }

    // ── Bulk-merge helper — O(n) not O(n²) ───────────────────────────────────
    // Reads existing array once, filters new IDs in one pass, writes once.
    // The old approach called addOne() per item: N reads + N LZString compresses + N writes.
    // This approach: 1 read + 1 compress + 1 write regardless of how many items.
    const importCol = async (arr, getAll, saveAll, labelTH, pct) => {
      if (!arr || arr.length === 0) return 0;
      Utils.showProgress(`นำเข้า ${labelTH}... (${arr.length} รายการ)`, pct);
      await new Promise(r => setTimeout(r, 0)); // yield so the progress bar renders
      if (mode === 'overwrite') { saveAll(arr); return arr.length; }
      const existing = getAll();
      const ids = new Set(existing.filter(x => x.id).map(x => x.id));
      const newItems = arr.filter(item => item.id && !ids.has(item.id));
      if (newItems.length > 0) saveAll([...existing, ...newItems]); // 1 write
      return newItems.length;
    };

    const c = {
      customers: await importCol(data.customers, () => DB.getCustomers(), DB.saveCustomers.bind(DB), 'ลูกค้า',    20),
      products:  await importCol(data.products,  () => DB.getProducts(),  DB.saveProducts.bind(DB),  'สินค้า',    35),
      invoices:  await importCol(data.invoices,  () => DB.getInvoices(),  DB.saveInvoices.bind(DB),  'ใบกำกับ',  55),
      payments:  await importCol(data.payments,  () => DB.getPayments(),  DB.savePayments.bind(DB),  'การชำระ',  75),
      versions:  await importCol(data.versions,  () => DB.getVersions(),  DB.saveVersions.bind(DB),  'เวอร์ชัน', 80),
      // v2.1 backup keys
      returns:       await importCol(data.returns,       () => DB.getReturns(),       DB.saveReturns.bind(DB),       'คืนสินค้า',   83),
      capColors:     await importCol(data.capColors,     () => DB.getCapColors(),     DB.saveCapColors.bind(DB),     'สีฝา',        85),
      capReceipts:   await importCol(data.capReceipts,   () => DB.getCapReceipts(),   DB.saveCapReceipts.bind(DB),   'รับฝาเข้า',   87),
      capDeductions: await importCol(data.capDeductions, () => DB.getCapDeductions(), DB.saveCapDeductions.bind(DB), 'ตัดฝาออก',    89),
      priceHistory:  await importCol(data.priceHistory,  () => DB.getPriceHistory(),  DB.savePriceHistory.bind(DB),  'ประวัติราคา', 92),
    };

    bp.step('apply', { state: 'done',
      detail: `ลูกค้า ${c.customers} · ใบกำกับ ${c.invoices} · ชำระ ${c.payments} · ราคา ${(data.pricing || []).length}` });

    // ── Integrity check ──────────────────────────────────────────────────────
    Utils.showProgress('ตรวจสอบข้อมูล...', 97);
    await new Promise(r => setTimeout(r, 0));
    const after = {
      customers: DB.getCustomers().length,
      products:  DB.getProducts().length,
      invoices:  DB.getInvoices().length,
      payments:  DB.getPayments().length,
    };
    const losses = [];
    if (after.customers < before.customers) losses.push(`ลูกค้า ${before.customers}→${after.customers}`);
    if (after.products  < before.products)  losses.push(`สินค้า ${before.products}→${after.products}`);
    if (after.invoices  < before.invoices)  losses.push(`ใบกำกับ ${before.invoices}→${after.invoices}`);
    if (after.payments  < before.payments)  losses.push(`ชำระ ${before.payments}→${after.payments}`);

    // ── Wait for the Tauri HDD writes to actually land before claiming success ──
    // Imports write cache-first with ASYNC disk writes; closing the app or
    // restarting the computer right after "สำเร็จ" used to lose everything still
    // in the write queue. No-op on web.
    Utils.showProgress('กำลังบันทึกลงดิสก์...', 99);
    bp.step('hdd', { state: 'run' });
    const _onHdd = (e) => {
      const d = e.detail || {};
      if (!d.initial) { bp.step('hdd', { detail: 'เสร็จ' }); return; }
      bp.step('hdd', { detail: `${d.initial - d.remaining}/${d.initial} ไฟล์`,
        pct: Math.round((d.initial - d.remaining) / d.initial * 100) });
    };
    window.addEventListener('db:hddprogress', _onHdd);
    const hddOk = await DB.waitForHddWrites(20000);
    window.removeEventListener('db:hddprogress', _onHdd);
    bp.step('hdd', { state: hddOk ? 'done' : 'err', detail: hddOk ? 'เสร็จ' : 'ยังไม่เสร็จ — อย่าเพิ่งปิดแอป' });

    // ── Force the Firestore upload now and show real per-batch progress ──────
    await Utils.bpWatchUploads(bp,
      { wt_invoices: 'up_inv', wt_payments: 'up_pay' },
      ['up_other']);

    Utils.hideProgress();
    bp.close();
    DB.logActivity(session.userId, session.username, 'Import ข้อมูล', { file: file.name, mode, before, after });
    const modeText = mode === 'overwrite' ? 'Overwrite' : 'Merge';
    Utils.showAlert(
      `<i class="bi bi-check-circle me-1"></i>Import สำเร็จ [${modeText}] — ` +
      `ลูกค้า: ${c.customers}, สินค้า: ${c.products}, ` +
      `ใบกำกับ: ${c.invoices}, ชำระ: ${c.payments}, ฉลาก: ${c.versions}`
    );
    if (!hddOk) {
      setTimeout(() => Utils.showAlert(
        '<i class="bi bi-exclamation-triangle-fill me-1"></i><strong>การบันทึกลงดิสก์ยังไม่เสร็จ</strong> — อย่าเพิ่งปิดแอป/ปิดเครื่อง รอสักครู่แล้วลองรีเฟรชดูข้อมูล', 'warning'
      ), 200);
    }
    if (losses.length) {
      setTimeout(() => Utils.showAlert(
        `<i class="bi bi-exclamation-triangle-fill me-1"></i><strong>ตรวจพบข้อมูลลดลงหลัง Import</strong> — ${losses.join(', ')} — กรุณาตรวจสอบ`, 'warning'
      ), 200);
    }
    loadCompanySettings();
    loadStats();
    renderStorageBar();
    renderLogCounts();
  } catch (err) {
    Utils.hideProgress();
    try { Utils.blockingProgress.close(); } catch (e) {}
    Utils.showAlert('<i class="bi bi-x-circle me-1"></i>ไม่สามารถ Import ได้: ' + err.message, 'danger');
  } finally {
    btns.forEach(b => { b.disabled = false; });
    input.value = '';
  }
}

/* ─── Backup / Import Card Visibility ───────────────────────────────────── */
async function initZipSections() {
  const isAdmin       = Auth.isAdmin();
  const canExpBackup  = isAdmin || Auth.can('export_backup');
  const canImpBackup  = isAdmin || Auth.can('import_backup');
  const canExpZip     = Auth.can('export_zip');
  const canImpZip     = Auth.can('import_zip');

  // Hide admin-only elements for non-admin users
  if (!isAdmin) {
    document.querySelectorAll('.admin-only').forEach(el => el.style.display = 'none');
  }

  // Stale folded-balance cleanup — writes payment records, so gate on payment_edit
  if (isAdmin || Auth.can('payment_edit')) {
    const _sb = document.getElementById('staleBalCard');
    if (_sb) _sb.style.display = '';
  }

  // Invoice-number server lookup — can pull/delete invoice docs, so gate on invoice_edit
  if (isAdmin || Auth.can('invoice_edit')) {
    const _il = document.getElementById('invLookupCard');
    if (_il) _il.style.display = '';
  }

  // ── Unified Backup card ──────────────────────────────────────────────────
  if (canExpBackup || canExpZip) {
    document.getElementById('backupCard').style.display = '';
    if (isAdmin) {
      document.getElementById('adminExportTiles').style.display = '';
    } else if (canExpBackup) {
      document.getElementById('simpleExportSection').style.display = '';
    }
    if (canExpZip) {
      document.getElementById('zipExportSection').style.display = '';
      const h  = await IDB.get('pdf_dir');
      const el = document.getElementById('zipPdfFolderInfo');
      el.innerHTML = h
        ? `<i class="bi bi-folder2-open me-1 text-warning"></i>PDF Folder: <strong>${h.name}</strong>`
        : '<i class="bi bi-exclamation-triangle me-1 text-danger"></i>ยังไม่ได้ตั้ง PDF Folder — จะ Export เฉพาะข้อมูล ไม่รวม PDF';
    }
    if (isAdmin) {
      document.getElementById('firestoreExportSection').style.display = '';
    }
  }

  // ── Unified Import card ──────────────────────────────────────────────────
  if (canImpBackup || canImpZip) {
    document.getElementById('importCard').style.display = '';
    if (canImpBackup) {
      document.getElementById('jsonImportSection').style.display = '';
    }
    if (canImpZip) {
      document.getElementById('zipImportSection').style.display = '';
      // Hide the HR divider when no JSON section sits above the ZIP section
      if (!canImpBackup) {
        document.getElementById('zipImportHr').style.display = 'none';
      }
    }
  }
}

/* ─── Firestore Sync ─────────────────────────────────────────────────────── */
function renderFsStatus() {
  const icon = document.getElementById('fsStatusIcon');
  const text = document.getElementById('fsStatusText');
  const msg  = document.getElementById('fsSyncMsg');
  if (!icon || !text) return;

  // ── No config ────────────────────────────────────────────────────────────
  // firebase-config.js is loaded asynchronously by nav.js; FIREBASE_CONFIG may
  // not be defined yet at DOMContentLoaded. Retry until it appears (max ~5 s).
  const hasConfig = typeof FIREBASE_CONFIG !== 'undefined' &&
                    FIREBASE_CONFIG.apiKey &&
                    !FIREBASE_CONFIG.apiKey.startsWith('AIzaSy...');
  if (!hasConfig) {
    if (typeof FIREBASE_CONFIG === 'undefined') {
      // Still loading — wait 400 ms and try again
      setTimeout(renderFsStatus, 400);
      return;
    }
    // Config IS defined but has placeholder key → genuinely not configured
    icon.textContent = '❌';
    text.textContent = 'ไม่ได้ตั้งค่า Firebase';
    if (msg) {
      msg.className = 'alert alert-danger small py-2 mb-3';
      msg.classList.remove('d-none');
      msg.innerHTML = `<strong>Firebase ไม่ได้ตั้งค่า</strong><br>
        ตั้ง environment variables ใน GitHub Secrets แล้ว redeploy:<br>
        <code>FIREBASE_TEAM_PASSWORD</code>`;
    }
    return;
  }

  // ── Check for stored error ────────────────────────────────────────────────
  const errRaw = localStorage.getItem('wt_sync_last_error');
  let lastErr = null;
  try { lastErr = errRaw ? JSON.parse(errRaw) : null; } catch {}

  // Network/offline errors are not config bugs — clear them and show offline status
  const isNetworkErr = lastErr && (
    (lastErr.msg || '').toLowerCase().includes('network') ||
    (lastErr.msg || '').toLowerCase().includes('timeout') ||
    (lastErr.msg || '').includes('auth/network-request-failed')
  );
  if (isNetworkErr) {
    localStorage.removeItem('wt_sync_last_error');
    lastErr = null;
  }

  if (!window.Sync?.ready && lastErr) {
    icon.textContent = '❌';
    text.textContent = 'เชื่อมต่อล้มเหลว';
    if (msg) {
      msg.className = 'alert alert-danger small py-2 mb-3';
      msg.classList.remove('d-none');
      msg.innerHTML = `<strong>Firebase error:</strong> <code>${lastErr.msg}</code><br><br>
        <strong>สาเหตุที่พบบ่อย:</strong><br>
        • <code>auth/user-not-found</code> หรือ <code>auth/wrong-password</code> →
          ยังไม่ได้สร้าง user ใน Firebase Authentication Console<br>
        • <code>auth/operation-not-allowed</code> →
          Email/Password auth ยังไม่ได้เปิดใน Firebase Console<br>
        • <code>permission-denied</code> →
          Firestore Security Rules ไม่อนุญาต<br>
        • <code>auth/invalid-credential</code> →
          รหัสผ่านบัญชีทีม (GitHub Secret <code>FIREBASE_TEAM_PASSWORD</code>) ไม่ตรงกับบัญชี team ใน Firebase Auth
          — ถ้าเป็นบัญชี Firebase รายผู้ใช้ ระบบจะสลับไปใช้บัญชีทีมเองอัตโนมัติ และบันทึกไว้ใน Troubleshoot (<code>SYNC-AUTH-FALLBACK</code>)<br><br>
        <button class="btn btn-sm btn-outline-danger" onclick="fsRetry()">
          <i class="bi bi-arrow-clockwise me-1"></i>ลองเชื่อมต่อใหม่
        </button>`;
    }
    // Keep polling — sync may still connect and we need to update the card
    setTimeout(renderFsStatus, 3000);
    return;
  }

  if (!window.Sync?.ready) {
    icon.textContent = '⏳';
    text.textContent = 'กำลังเชื่อมต่อ Firestore...';
    setTimeout(renderFsStatus, 2000);
    return;
  }

  // ── Connected ─────────────────────────────────────────────────────────────
  localStorage.removeItem('wt_sync_last_error'); // clear old errors on success
  const last = localStorage.getItem('wt_sync_lastAt');
  const lastStr = last ? new Date(last).toLocaleString('th-TH') : 'ยังไม่เคย';
  const snapCount = parseInt(localStorage.getItem('wt_sync_snap_count') || '0');
  icon.textContent = '✅';
  text.textContent = `เชื่อมต่อแล้ว (org: ${FIREBASE_CONFIG.orgId}) · ซิงค์ล่าสุด: ${lastStr} · อัปเดตสด: ${snapCount} ครั้ง`;
  if (msg) { msg.className = 'alert d-none small py-2 mb-3'; }
}

async function fsRetry() {
  localStorage.removeItem('wt_sync_last_error');
  renderFsStatus();
  if (window.Sync) {
    Sync.ready = false;
    try { await Sync.init(); } catch {}
  }
  renderFsStatus();
}

function _fsProgressHtml(done, total, current, pushed, failed) {
  const pct  = total ? Math.round((done / total) * 100) : 0;
  const name = current ? current.replace('wt_', '') : '';
  return `
    <div class="mb-1 fw-semibold"><i class="bi bi-cloud-upload me-1"></i>กำลัง Push ไป Firestore...</div>
    <div class="progress mb-1" style="height:14px">
      <div class="progress-bar progress-bar-striped progress-bar-animated bg-warning"
           style="width:${pct}%;color:#333;font-size:11px;line-height:14px">${pct}%</div>
    </div>
    <div class="d-flex justify-content-between small text-muted">
      <span>${done} / ${total} รายการ${name ? ` · กำลัง: <code>${name}</code>` : ''}</span>
      <span>✓ ${pushed}${failed ? ` · ✗ ${failed}` : ''}</span>
    </div>`;
}

async function fsPushAll() {
  const btn = document.getElementById('btnFsPush');
  const el  = document.getElementById('fsSyncMsg');
  if (!window.Sync?.ready) {
    el.className = 'alert alert-warning small py-2 mb-3';
    el.classList.remove('d-none');
    el.innerHTML = '<i class="bi bi-exclamation-triangle me-1"></i>Firestore ยังไม่ได้เชื่อมต่อ';
    return;
  }
  if (!await Utils.confirm('อัปโหลดข้อมูลทั้งหมดจากเครื่องนี้ไป Firestore?\nจะเขียนทับข้อมูลบน Firestore ด้วยข้อมูลจากเครื่องนี้')) return;
  const btnSync = document.getElementById('btnFsSync');
  btn.disabled = true; if (btnSync) btnSync.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลัง Push...';
  el.className = 'alert alert-info small py-2 mb-3';
  el.classList.remove('d-none');
  el.innerHTML = _fsProgressHtml(0, 1, null, 0, 0);
  try {
    const result = await Sync.pushAll(({ done, total, current, pushed, failed }) => {
      el.innerHTML = _fsProgressHtml(done, total, current, pushed, failed);
    });
    el.className = 'alert alert-success small py-2 mb-3';
    el.innerHTML = `<i class="bi bi-check-circle me-1"></i>Push สำเร็จ — อัปโหลด <strong>${result.pushed} key</strong> ไป Firestore` +
      (result.failed ? ` <span class="text-danger">(ล้มเหลว ${result.failed})</span>` : '') +
      '<br><small class="text-muted">อุปกรณ์อื่นจะซิงค์โดยอัตโนมัติภายใน 1-2 วินาที</small>';
    renderFsStatus();
  } catch (e) {
    el.className = 'alert alert-danger small py-2 mb-3';
    el.innerHTML = '<i class="bi bi-x-circle me-1"></i>Push ล้มเหลว: ' + esc(e.message);
  }
  btn.disabled = false; if (btnSync) btnSync.disabled = false;
  btn.innerHTML = '<i class="bi bi-cloud-upload me-1"></i>Push All → Firestore';
}

async function fsSyncNow() {
  const btn = document.getElementById('btnFsSync');
  const el  = document.getElementById('fsSyncMsg');
  if (!window.Sync?.ready) {
    el.className = 'alert alert-warning small py-2 mb-3';
    el.classList.remove('d-none');
    el.innerHTML = '<i class="bi bi-exclamation-triangle me-1"></i>Firestore ยังไม่ได้เชื่อมต่อ';
    return;
  }
  const btnPush = document.getElementById('btnFsPush');
  btn.disabled = true; if (btnPush) btnPush.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลัง Sync...';
  el.className = 'alert alert-info small py-2 mb-3';
  el.classList.remove('d-none');
  el.innerHTML = '<i class="bi bi-arrow-repeat me-1"></i>กำลังดึงข้อมูลจาก Firestore...';
  try {
    await Sync._pullAll();
    el.innerHTML = '<i class="bi bi-arrow-repeat me-1"></i>ดึงข้อมูลแล้ว — กำลัง Push ข้อมูลขึ้น...';
    const result = await Sync.pushAll(({ done, total, current, pushed, failed }) => {
      el.innerHTML = _fsProgressHtml(done, total, current, pushed, failed);
    });
    el.className = 'alert alert-success small py-2 mb-3';
    el.innerHTML = `<i class="bi bi-check-circle me-1"></i>Sync สำเร็จ — Push ${result.pushed} key` +
      (result.failed ? ` <span class="text-danger">(ล้มเหลว ${result.failed})</span>` : '') +
      '<br><small class="text-muted">ข้อมูลตรงกันกับ Firestore แล้ว</small>';
    renderFsStatus();
  } catch (e) {
    el.className = 'alert alert-danger small py-2 mb-3';
    el.innerHTML = '<i class="bi bi-x-circle me-1"></i>Sync ล้มเหลว: ' + esc(e.message);
  }
  btn.disabled = false; if (btnPush) btnPush.disabled = false;
  btn.innerHTML = '<i class="bi bi-arrow-repeat me-1"></i>Sync Now';
}

function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

/* ─── Cloudflare R2 Storage Card (Phase 3) ──────────────────────────────── */
const _R2_KIND_LABELS = {
  image:       '🧾 สลิป/ใบเซ็น',
  pdf_page:    '🖼 หน้า PDF',
  pdf:         '📄 ไฟล์ PDF',
  label:       '🏷 ฉลากขวด',
  return:      '↩ คืนสินค้า',
  cap_receipt: '🧴 รับฝาขวด',
  backup:      '💾 สำรอง',
};

async function refreshR2Stats() {
  const stEl    = document.getElementById('r2StatusText');
  const cntEl   = document.getElementById('r2FileCount');
  const szEl    = document.getElementById('r2TotalSize');
  const pctEl   = document.getElementById('r2QuotaPct');
  const pillsEl = document.getElementById('r2KindPills');
  const orgEl   = document.getElementById('r2OrgBadge');
  const msgEl   = document.getElementById('r2Msg');
  const btn     = document.getElementById('btnR2Refresh');
  if (!stEl || !window.R2) return;

  if (orgEl) orgEl.textContent = 'org: ' + R2.orgId();
  if (btn) btn.disabled = true;
  if (msgEl) msgEl.classList.add('d-none');

  try {
    const s = await R2.stats();
    const fmt = (window.Images && Images._fmtBytes) ? Images._fmtBytes : (n => Math.round((n || 0) / 1024) + ' KB');
    const freeBytes = 10 * 1024 * 1024 * 1024;
    const pct = ((s.totalBytes || 0) / freeBytes * 100);
    stEl.innerHTML = '<span class="text-success">✅ เชื่อมต่อแล้ว</span>';
    if (cntEl) cntEl.textContent = Utils.formatNumber(s.totalCount || 0) + ' ไฟล์';
    if (szEl)  szEl.textContent  = fmt(s.totalBytes || 0);
    if (pctEl) pctEl.textContent = `ใช้ไป ${pct < 0.1 && s.totalBytes > 0 ? '<0.1' : pct.toFixed(1)}% ของ 10 GB ฟรี`;
    if (pillsEl) {
      const entries = Object.entries(s.byKind || {});
      pillsEl.innerHTML = entries.length
        ? entries.map(([k, v]) =>
            `<span class="badge bg-light text-dark border fw-normal">${_R2_KIND_LABELS[k] || esc(k)}: <strong>${v.count}</strong> (${fmt(v.bytes)})</span>`
          ).join('')
        : '<span class="text-muted small">ยังไม่มีไฟล์ใน R2 (org: ' + esc(s.orgId || R2.orgId()) + ')</span>';
    }
  } catch (e) {
    stEl.innerHTML = '<span class="text-warning">⚠ ยังไม่พร้อม</span>';
    if (msgEl) {
      msgEl.className = 'alert alert-warning small py-2 mb-2';
      msgEl.classList.remove('d-none');
      msgEl.textContent = 'ดึงสถิติ R2 ไม่สำเร็จ: ' + (e.message || e);
    }
  }
  if (btn) btn.disabled = false;
}


/* ─── PC Auto-Mirror Card (Phase 4) ─────────────────────────────────────── */
function renderPcMirrorCard() {
  if (!window.PcMirror) return;
  const cfg = PcMirror.getConfig();
  const pathEl  = document.getElementById('pcMirrorPath');
  const cntEl   = document.getElementById('pcMirrorCount');
  const lastEl  = document.getElementById('pcMirrorLastAt');
  const autoEl  = document.getElementById('pcMirrorAutoDaily');
  if (pathEl) pathEl.textContent = cfg.folderPath || 'ยังไม่ได้เลือกโฟลเดอร์';
  if (cntEl)  cntEl.textContent  = Utils.formatNumber(cfg.mirroredCount || 0) + ' ไฟล์';
  if (lastEl) lastEl.textContent = cfg.lastSyncAt ? Utils.formatDateTimeTH(cfg.lastSyncAt) : 'ยังไม่เคยซิงค์';
  if (autoEl) autoEl.checked     = !!cfg.autoDaily;
}

async function pickPcMirrorFolder() {
  if (!window.PcMirror) return;
  const st = document.getElementById('pcMirrorStatus');
  try {
    const cfg = await PcMirror.selectFolder();
    if (!cfg) return;
    renderPcMirrorCard();
    if (st) {
      st.className = 'alert alert-success small py-2 mb-3';
      st.classList.remove('d-none');
      st.textContent = 'เลือกโฟลเดอร์แล้ว: ' + cfg.folderPath;
    }
    refreshPcMirrorPending();
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (st) {
      st.className = 'alert alert-danger small py-2 mb-3';
      st.classList.remove('d-none');
      st.textContent = 'เลือกโฟลเดอร์ไม่สำเร็จ: ' + (e.message || e);
    }
  }
}

function togglePcMirrorAuto(el) {
  if (!window.PcMirror) return;
  PcMirror.setAutoDaily(!!el.checked);
}

async function refreshPcMirrorPending(showStatus = false) {
  const penEl = document.getElementById('pcMirrorPending');
  const btn   = document.getElementById('btnPcMirrorCheck');
  const st    = document.getElementById('pcMirrorStatus');
  if (!penEl || !window.PcMirror) return;
  const origBtnHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังตรวจ...';
  }
  if (showStatus && st) {
    st.className = 'alert alert-info small py-2 mb-3';
    st.classList.remove('d-none');
    st.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังตรวจรายการไฟล์ใหม่จาก Cloudflare D1...';
  }
  try {
    const r = await PcMirror.checkPending();
    penEl.textContent = Utils.formatNumber(r.pending) + (r.hasMore ? '+ ไฟล์' : ' ไฟล์');
    penEl.className = 'fs-5 fw-bold ' + (r.pending > 0 ? 'text-warning' : 'text-success');
    if (showStatus && st) {
      const timeStr = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
      const orgLabel = r.orgId ? ` (org: ${esc(r.orgId)})` : '';
      if (r.pending > 0) {
        st.className = 'alert alert-warning small py-2 mb-3';
        st.innerHTML = `<i class="bi bi-cloud-arrow-down me-1"></i>ตรวจเมื่อ ${timeStr} น.${orgLabel} — พบ <strong>${Utils.formatNumber(r.pending)}${r.hasMore ? '+' : ''} ไฟล์ใหม่</strong> พร้อมซิงค์ลงเครื่อง`;
      } else {
        st.className = 'alert alert-success small py-2 mb-3';
        st.innerHTML = `<i class="bi bi-check-circle me-1"></i>ตรวจเมื่อ ${timeStr} น.${orgLabel} — ไม่มีไฟล์ใหม่ค้างอยู่ ข้อมูลในเครื่องเป็นปัจจุบันแล้ว`;
      }
      st.classList.remove('d-none');
    }
  } catch (e) {
    penEl.textContent = '—';
    penEl.className = 'fs-5 fw-bold text-danger';
    if (showStatus && st) {
      st.className = 'alert alert-danger small py-2 mb-3';
      st.classList.remove('d-none');
      st.innerHTML = `<i class="bi bi-exclamation-triangle me-1"></i>ตรวจไฟล์ใหม่ไม่สำเร็จ: ${esc((e && e.message) || String(e))}`;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origBtnHtml || '<i class="bi bi-arrow-clockwise me-1"></i>ตรวจไฟล์ใหม่';
    }
  }
}

async function runPcMirrorNow() {
  if (!window.PcMirror) return;
  const btn   = document.getElementById('btnPcMirrorSync');
  const st    = document.getElementById('pcMirrorStatus');
  const pWrap = document.getElementById('pcMirrorProgressWrap');
  const pBar  = document.getElementById('pcMirrorProgressBar');
  const pTxt  = document.getElementById('pcMirrorProgressText');
  const pPct  = document.getElementById('pcMirrorProgressPct');

  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังซิงค์...'; }
  if (st) st.classList.add('d-none');
  if (pWrap) pWrap.classList.remove('d-none');

  try {
    const res = await PcMirror.runSync({
      requestPerm: true,
      onProgress({ done, total, current }) {
        const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 100;
        if (pBar) pBar.style.width = pct + '%';
        if (pTxt) pTxt.textContent = `กำลังบันทึก: ${current}`;
        if (pPct) pPct.textContent = `${done}/${total}`;
      },
    });
    renderPcMirrorCard();
    refreshPcMirrorPending();
    if (st) {
      st.className = 'alert alert-success small py-2 mb-3';
      st.classList.remove('d-none');
      st.innerHTML = `<i class="bi bi-check-circle me-1"></i>ซิงค์สำเร็จ — ดาวน์โหลด <strong>${res.downloaded} ไฟล์ใหม่</strong>` +
        (res.backupFile ? ` + บันทึกข้อมูล <code>data/${esc(res.backupFile)}</code>` : '') + ' ลงเครื่องแล้ว';
    }
    Utils.showAlert(`PC Mirror สำเร็จ (${res.downloaded} ไฟล์ใหม่)`, 'success');
  } catch (e) {
    if (st) {
      st.className = 'alert alert-danger small py-2 mb-3';
      st.classList.remove('d-none');
      st.textContent = 'PC Mirror ไม่สำเร็จ: ' + (e.message || e);
    }
  }
  if (pWrap) pWrap.classList.add('d-none');
  if (btn) { btn.disabled = false; btn.innerHTML = '<i class="bi bi-download me-1"></i>ซิงค์ลงเครื่องตอนนี้'; }
}

/* ─── Resumable Firebase → Cloudflare R2 Migration (Phase 4) ────────────── */
let _r2MigPlan = null;
let _r2MigRunning = false;
let _r2MigPauseReq = false;

function _r2MigFmt(n) {
  return Number(n || 0).toLocaleString('th-TH');
}

function _r2MigSyncButtons(running) {
  const scanBtn  = document.getElementById('btnR2MigScan');
  const runBtn   = document.getElementById('btnR2MigRun');
  const allBtn   = document.getElementById('btnR2MigAll');
  const pauseBtn = document.getElementById('btnR2MigPause');
  const rem = _r2MigPlan
    ? (_r2MigPlan.fsImages.length + _r2MigPlan.fsPdfPages.length + _r2MigPlan.inlineItems.length)
    : 0;
  if (scanBtn) scanBtn.disabled = !!running;
  if (runBtn) {
    runBtn.disabled = !!running || rem === 0;
    runBtn.innerHTML = '<i class="bi bi-cloud-upload me-1"></i>ย้าย 20 รายการ';
  }
  if (allBtn) {
    allBtn.disabled = !!running || rem === 0;
    allBtn.classList.toggle('d-none', !!running);
    allBtn.innerHTML = rem > 0
      ? `<i class="bi bi-cloud-arrow-up me-1"></i>ย้ายทั้งหมด (${_r2MigFmt(rem)})`
      : '<i class="bi bi-cloud-arrow-up me-1"></i>ย้ายทั้งหมด';
  }
  if (pauseBtn) {
    pauseBtn.classList.toggle('d-none', !running);
    pauseBtn.disabled = false;
    pauseBtn.innerHTML = '<i class="bi bi-pause-fill me-1"></i>หยุดพัก';
  }
}

function pauseR2Migration() {
  if (!_r2MigRunning) return;
  _r2MigPauseReq = true;
  const pauseBtn = document.getElementById('btnR2MigPause');
  if (pauseBtn) {
    pauseBtn.disabled = true;
    pauseBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังหยุดพัก...';
  }
}

async function runR2MigrationAll() {
  if (_r2MigRunning) return;
  if (!_r2MigPlan) { await scanR2Migration(); if (!_r2MigPlan) return; }
  const totalAvail = _r2MigPlan.fsImages.length + _r2MigPlan.fsPdfPages.length + _r2MigPlan.inlineItems.length;
  if (totalAvail === 0) return;
  return runR2MigrationBatch(totalAvail);
}

async function scanR2Migration() {
  if (_r2MigRunning) return;
  const btn = document.getElementById('btnR2MigScan');
  const sumEl = document.getElementById('r2MigSummary');
  const stEl  = document.getElementById('r2MigStatus');
  if (!window.Sync?.ready || !window.R2 || !window.Images) {
    Utils.showAlert('กรุณารอให้ Firebase Sync เชื่อมต่อก่อนสแกน', 'warning');
    return;
  }

  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังสแกน...'; }
  if (stEl) stEl.classList.add('d-none');
  if (sumEl) sumEl.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังสแกน Firestore <code>images/</code>, <code>pdf_pages/</code> และรูป inline...';

  try {
    const base = Sync._orgRef();
    const [imgSnap, pdfSnap] = await Promise.all([
      base.collection('images').get(),
      base.collection('pdf_pages').get(),
    ]);

    const fsImages = [];
    imgSnap.forEach(doc => {
      const d = doc.data() || {};
      if (d.data && !d.r2Key && Images.isInline(d.data)) {
        fsImages.push({ id: doc.id, data: d.data, kind: d.kind || 'image' });
      }
    });

    const fsPdfPages = [];
    pdfSnap.forEach(doc => {
      const d = doc.data() || {};
      if (d.image && !d.r2PageId && Images.isInline(d.image)) {
        fsPdfPages.push({ invNum: doc.id, image: d.image });
      }
    });

    // Inline base64 photos still inside invoices / payments / versions / returns / cap_receipts
    const inlineItems = [];
    if (typeof DB.getInvoices === 'function') {
      (DB.getInvoices() || []).forEach(inv => {
        if (inv && Images.isInline(inv.signedImage)) {
          inlineItems.push({ source: 'invoice', id: inv.id, field: 'signedImage', kind: 'image', invoiceNumber: inv.invoiceNumber || '' });
        }
      });
    }
    if (typeof DB.getPayments === 'function') {
      (DB.getPayments() || []).forEach(p => {
        if (!p) return;
        const invNum = p.invoiceNumber || '';
        for (const field of ['transferImage', 'chequeImage', 'signedImage']) {
          if (Images.isInline(p[field])) {
            inlineItems.push({ source: 'payment', id: p.id, field, kind: 'image', invoiceNumber: invNum });
          }
        }
        if (Array.isArray(p.imageHistory)) {
          p.imageHistory.forEach((h, idx) => {
            if (h && Images.isInline(h.image)) {
              inlineItems.push({ source: 'payment_hist', id: p.id, idx, kind: 'image', invoiceNumber: invNum });
            }
          });
        }
      });
    }
    (DB.getVersions() || []).forEach(v => {
      if (v && Images.isInline(v.image)) inlineItems.push({ source: 'version', id: v.id, kind: 'label' });
    });
    (DB.getReturns() || []).forEach(r => {
      if (r && Array.isArray(r.images)) {
        r.images.forEach((src, idx) => {
          if (Images.isInline(src)) inlineItems.push({ source: 'return', id: r.id, idx, kind: 'return', invoiceNumber: r.sourceInvoice || '' });
        });
      }
    });
    (DB.getCapReceipts() || []).forEach(c => {
      if (c && Images.isInline(c.receiptImage)) inlineItems.push({ source: 'cap_receipt', id: c.id, kind: 'cap_receipt' });
    });

    _r2MigPlan = { fsImages, fsPdfPages, inlineItems };
    const total = fsImages.length + fsPdfPages.length + inlineItems.length;

    if (total === 0) {
      sumEl.className = 'alert alert-success small py-2 mb-3';
      sumEl.innerHTML = '<i class="bi bi-check-circle me-1"></i><strong>เรียบร้อย!</strong> ไม่พบรูปภาพหรือหน้า PDF เก่าที่ค้างใน Firestore — ทุกไฟล์อยู่บน Cloudflare R2 แล้ว';
    } else {
      sumEl.className = 'alert alert-warning small py-2 mb-3';
      sumEl.innerHTML =
        `<i class="bi bi-info-circle me-1"></i>พบทั้งหมด <strong>${_r2MigFmt(total)} รายการ</strong> ที่รอย้ายขึ้น Cloudflare R2:<br>` +
        `<span class="badge bg-light text-dark border mt-1 me-1">images/: ${_r2MigFmt(fsImages.length)}</span>` +
        `<span class="badge bg-light text-dark border mt-1 me-1">pdf_pages/: ${_r2MigFmt(fsPdfPages.length)}</span>` +
        `<span class="badge bg-light text-dark border mt-1">รูป inline (ใบกำกับ/ชำระ/ฉลาก/คืน/ฝา): ${_r2MigFmt(inlineItems.length)}</span>`;
    }
  } catch (e) {
    sumEl.className = 'alert alert-danger small py-2 mb-3';
    sumEl.textContent = 'สแกนไม่สำเร็จ: ' + (e.message || e);
  }
  if (btn) { btn.disabled = false; btn.innerHTML = '<i class="bi bi-search me-1"></i>สแกนรายการเก่า'; }
  _r2MigSyncButtons(false);
}

async function runR2MigrationBatch(batchSize = 20, opts = {}) {
  if (_r2MigRunning) return;
  if (!_r2MigPlan) { await scanR2Migration(); if (!_r2MigPlan) return; }
  const totalAvail = _r2MigPlan.fsImages.length + _r2MigPlan.fsPdfPages.length + _r2MigPlan.inlineItems.length;
  if (totalAvail === 0) return;

  const target = Math.min(batchSize, totalAvail);
  if (!await Utils.confirm(`ยืนยันย้าย ${_r2MigFmt(target)} รายการขึ้น Cloudflare R2?\n(อัปโหลดพร้อมกัน 4 ไฟล์ไปยัง R2 ก่อน แล้วจึงย่อเหลือภาพตัวอย่างใน Firestore · กด "หยุดพัก" ได้ตลอด และหยุดทันทีหากเกิด error)`)) return;

  const pWrap  = document.getElementById('r2MigProgressWrap');
  const pBar   = document.getElementById('r2MigProgressBar');
  const pTxt   = document.getElementById('r2MigProgressText');
  const pCnt   = document.getElementById('r2MigProgressCount');
  const pEta   = document.getElementById('r2MigProgressEta');
  const stEl   = document.getElementById('r2MigStatus');

  _r2MigRunning = true;
  _r2MigPauseReq = false;
  _r2MigSyncButtons(true);
  if (pWrap) pWrap.classList.remove('d-none');
  if (stEl) stEl.classList.add('d-none');

  const base = Sync._orgRef();
  const startedAt = Date.now();
  const concurrency = Math.max(1, Math.min(6, opts.concurrency || 4));
  let migrated = 0;
  let stopErr = null;

  // Keep nav.js idle-logout timer awake while a large migration is running
  const keepAwake = () => {
    try {
      if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof Event === 'function') {
        document.dispatchEvent(new Event('mousemove'));
      }
    } catch {}
  };

  const updateProg = (label) => {
    const pct = target > 0 ? Math.min(100, Math.round((migrated / target) * 100)) : 100;
    if (pBar) pBar.style.width = pct + '%';
    if (pTxt) pTxt.textContent = label;
    if (pCnt) pCnt.textContent = `${_r2MigFmt(migrated)} / ${_r2MigFmt(target)} (${pct}%)`;
    if (pEta) {
      if (migrated >= 3 && migrated < target) {
        const elapsed = Date.now() - startedAt;
        const msPerItem = elapsed / migrated;
        const minsLeft = Math.max(1, Math.ceil(((target - migrated) * msPerItem) / 60000));
        pEta.textContent = `· เหลืออีก ~${minsLeft} นาที`;
      } else {
        pEta.textContent = '';
      }
    }
  };

  // Run independent Firestore doc migrations in a bounded parallel pool.
  // Each item is removed from `arr` ONLY after BOTH R2 upload and Firestore shrink
  // succeed; any error stops launching new work and leaves failed/unstarted items intact.
  const runPool = async (arr, workerFn, labelFn) => {
    const budget = target - migrated;
    if (budget <= 0 || !arr.length || stopErr || _r2MigPauseReq) return;
    const work = arr.slice(0, budget);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, work.length) }, async () => {
      while (!stopErr && !_r2MigPauseReq) {
        const idx = cursor++;
        if (idx >= work.length) break;
        const item = work[idx];
        updateProg(labelFn(item));
        try {
          await workerFn(item);
          const pos = arr.indexOf(item);
          if (pos >= 0) arr.splice(pos, 1);
          migrated++;
          keepAwake();
          updateProg(labelFn(item));
        } catch (e) {
          if (!stopErr) stopErr = e;
          break;
        }
      }
    });
    await Promise.all(workers);
  };

  try {
    // 1. Firestore images/{id} → R2 + shrink Firestore to { thumb, r2Key } (4× parallel)
    await runPool(
      _r2MigPlan.fsImages,
      async (item) => {
        const r2Res = await R2.uploadDataUrl(item.id, item.data, { kind: item.kind, filename: `${item.id}.jpg` });
        const thumb = await Images.makeThumbnail(item.data, 360, 0.72);
        await base.collection('images').doc(item.id).set({
          thumb,
          r2Key: r2Res.r2Key,
          kind: item.kind,
          mime: r2Res.mime || 'image/jpeg',
          size: r2Res.size || 0,
          sha256: r2Res.sha256 || '',
          _ts: Date.now(),
          _by: Sync._deviceId || '',
          _migratedToR2: true,
        });
        if (Sync.countWrite) Sync.countWrite('images:migrate-r2', 1);
      },
      (item) => `กำลังย้าย images/${item.id} → R2 (4× พร้อมกัน)...`
    );

    // 2. Firestore pdf_pages/{invNum} → R2 + shrink Firestore image to thumbnail (4× parallel)
    await runPool(
      _r2MigPlan.fsPdfPages,
      async (item) => {
        const safeNum = String(item.invNum).replace(/[^A-Za-z0-9._-]/g, '_');
        const r2PageId = 'pdfpage_' + safeNum;
        const r2Res = await R2.uploadDataUrl(r2PageId, item.image, {
          kind: 'pdf_page',
          invoiceNumber: item.invNum,
          filename: `${safeNum}_page.jpg`,
        });
        const thumb = await Images.makeThumbnail(item.image, 480, 0.74);
        await base.collection('pdf_pages').doc(item.invNum).set({
          image: thumb,
          r2PageId,
          r2PageKey: r2Res.r2Key,
          pageSize: r2Res.size || 0,
          invoiceNumber: item.invNum,
          _migratedToR2: true,
        }, { merge: true });
        if (Sync.countWrite) Sync.countWrite('pdf_pages:migrate-r2', 1);
      },
      (item) => `กำลังย้าย pdf_pages/${item.invNum} → R2 (4× พร้อมกัน)...`
    );

    // 3. Inline base64 in invoices / payments / versions / returns / cap_receipts (sequential — shared arrays)
    while (!stopErr && !_r2MigPauseReq && migrated < target && _r2MigPlan.inlineItems.length > 0) {
      const item = _r2MigPlan.inlineItems[0];
      updateProg(`กำลังย้าย ${item.source} (${item.id}) → R2...`);
      if (item.source === 'invoice' && typeof DB.getInvoices === 'function') {
        const inv = (DB.getInvoices() || []).find(x => x.id === item.id);
        if (inv && Images.isInline(inv[item.field])) {
          const ref = await Images.store(inv[item.field], {
            kind: 'image',
            invoiceNumber: item.invoiceNumber || inv.invoiceNumber || '',
            requireRemote: true,
            filename: `signed_${inv.invoiceNumber || inv.id}.jpg`,
          });
          DB.updateInvoice(inv.id, { [item.field]: ref });
        }
      } else if (item.source === 'payment' && typeof DB.getPayments === 'function') {
        const p = (DB.getPayments() || []).find(x => x.id === item.id);
        if (p && Images.isInline(p[item.field])) {
          const prefix = item.field === 'transferImage' ? 'transfer' : (item.field === 'chequeImage' ? 'cheque' : 'signed');
          const ref = await Images.store(p[item.field], {
            kind: 'image',
            invoiceNumber: item.invoiceNumber || p.invoiceNumber || '',
            requireRemote: true,
            filename: `${prefix}_${p.invoiceNumber || p.id}.jpg`,
          });
          DB.updatePayment(p.id, { [item.field]: ref });
        }
      } else if (item.source === 'payment_hist' && typeof DB.getPayments === 'function') {
        const p = (DB.getPayments() || []).find(x => x.id === item.id);
        if (p && Array.isArray(p.imageHistory) && p.imageHistory[item.idx] && Images.isInline(p.imageHistory[item.idx].image)) {
          const h = p.imageHistory[item.idx];
          const ref = await Images.store(h.image, {
            kind: 'image',
            invoiceNumber: item.invoiceNumber || p.invoiceNumber || '',
            requireRemote: true,
            filename: `hist_${h.type || 'img'}_${p.invoiceNumber || p.id}_${item.idx + 1}.jpg`,
          });
          const nextHist = p.imageHistory.map((x, idx) => idx === item.idx ? { ...x, image: ref } : x);
          DB.updatePayment(p.id, { imageHistory: nextHist });
        }
      } else if (item.source === 'version') {
        const v = (DB.getVersions() || []).find(x => x.id === item.id);
        if (v && Images.isInline(v.image)) {
          const ref = await Images.store(v.image, { kind: 'label', requireRemote: true, filename: `label_${v.id}.jpg` });
          DB.updateVersion(v.id, { image: ref });
        }
      } else if (item.source === 'return') {
        const r = (DB.getReturns() || []).find(x => x.id === item.id);
        if (r && Array.isArray(r.images) && Images.isInline(r.images[item.idx])) {
          const ref = await Images.store(r.images[item.idx], { kind: 'return', invoiceNumber: item.invoiceNumber, requireRemote: true, filename: `return_${r.id}_${item.idx + 1}.jpg` });
          const nextImgs = [...r.images];
          nextImgs[item.idx] = ref;
          DB.updateReturn(r.id, { images: nextImgs });
        }
      } else if (item.source === 'cap_receipt') {
        const arr = DB.getCapReceipts() || [];
        const c = arr.find(x => x.id === item.id);
        if (c && Images.isInline(c.receiptImage)) {
          const ref = await Images.store(c.receiptImage, { kind: 'cap_receipt', requireRemote: true, filename: `cap_${c.id}.jpg` });
          c.receiptImage = ref;
          DB.saveCapReceipts(arr);
        }
      }
      _r2MigPlan.inlineItems.shift();
      migrated++;
      keepAwake();
    }
  } catch (e) {
    if (!stopErr) stopErr = e;
  } finally {
    _r2MigRunning = false;
  }

  const paused = _r2MigPauseReq && !stopErr;
  _r2MigPauseReq = false;

  const remaining = _r2MigPlan.fsImages.length + _r2MigPlan.fsPdfPages.length + _r2MigPlan.inlineItems.length;
  const sumEl = document.getElementById('r2MigSummary');
  if (sumEl) {
    if (remaining === 0 && !stopErr) {
      sumEl.className = 'alert alert-success small py-2 mb-3';
      sumEl.innerHTML = '<i class="bi bi-check-circle me-1"></i><strong>ย้ายครบทั้งหมดแล้ว!</strong> แนะนำกด <strong>PC Mirror</strong> 1 ครั้งเพื่อดึงไฟล์ทั้งหมดลงคอมพิวเตอร์ด้วย';
    } else {
      sumEl.className = 'alert alert-warning small py-2 mb-3';
      sumEl.innerHTML = `เหลือรอย้ายอีก <strong>${_r2MigFmt(remaining)} รายการ</strong> (images: ${_r2MigFmt(_r2MigPlan.fsImages.length)} · pdf_pages: ${_r2MigFmt(_r2MigPlan.fsPdfPages.length)} · inline: ${_r2MigFmt(_r2MigPlan.inlineItems.length)})`;
    }
  }

  if (stEl) {
    stEl.classList.remove('d-none');
    if (stopErr) {
      stEl.className = 'alert alert-danger small py-2 mb-3';
      stEl.innerHTML = `<i class="bi bi-exclamation-triangle me-1"></i>ย้ายได้ <strong>${_r2MigFmt(migrated)} รายการ</strong> แล้วหยุดที่ error: ${esc(stopErr.message || stopErr)} — ไม่ต้องสแกนใหม่ กด <strong>ย้ายทั้งหมด</strong> เพื่อทำต่อได้ทันที`;
    } else if (paused) {
      stEl.className = 'alert alert-warning small py-2 mb-3';
      stEl.innerHTML = `<i class="bi bi-pause-circle me-1"></i>หยุดพักที่ <strong>${_r2MigFmt(migrated)} รายการ</strong> (เหลืออีก ${_r2MigFmt(remaining)} รายการ) — ไม่ต้องสแกนใหม่ กด <strong>ย้ายทั้งหมด</strong> เพื่อทำต่อได้ทันที`;
    } else {
      stEl.className = 'alert alert-success small py-2 mb-3';
      stEl.innerHTML = `<i class="bi bi-check-circle me-1"></i>ย้ายสำเร็จ <strong>${_r2MigFmt(migrated)} รายการ</strong>${remaining > 0 ? ` — เหลืออีก ${_r2MigFmt(remaining)} รายการ กดทำต่อได้ทันที` : ' — ครบทุกรายการแล้ว!'}`;
    }
  }

  if (pWrap) pWrap.classList.add('d-none');
  if (pEta) pEta.textContent = '';
  _r2MigSyncButtons(false);
  refreshR2Stats();
  if (migrated > 0) DB.logActivity(session.userId, session.username, 'ย้ายรูปเก่าขึ้น R2', { migrated, remaining, paused });
}

async function testR2Connection() {
  const msgEl = document.getElementById('r2Msg');
  const btn   = document.getElementById('btnR2Test');
  if (!msgEl || !window.R2) return;
  if (btn) btn.disabled = true;
  msgEl.className = 'alert alert-info small py-2 mb-2';
  msgEl.classList.remove('d-none');
  msgEl.textContent = 'กำลังทดสอบเชื่อมต่อ Cloudflare Worker...';
  const h = await R2.health();
  if (h.ok) {
    msgEl.className = 'alert alert-success small py-2 mb-2';
    msgEl.textContent = `✅ Worker ปกติ (HTTP ${h.status} · ${h.ms} ms · org: ${R2.orgId()})`;
    refreshR2Stats();
  } else {
    msgEl.className = 'alert alert-danger small py-2 mb-2';
    msgEl.textContent = `❌ เชื่อมต่อ Worker ไม่สำเร็จ: ${h.error || ('HTTP ' + h.status)}`;
  }
  if (btn) btn.disabled = false;
}

/* ─── Gemini Vision Slip OCR Key Config (Admin-Only, Write-Only in D1) ──── */
async function refreshGeminiOcrConfig() {
  const badge = document.getElementById('geminiKeyStatus');
  const delBtn = document.getElementById('btnGeminiDelete');
  const msgEl = document.getElementById('geminiKeyMsg');
  if (!badge || !window.SlipOCR) return;
  try {
    const cfg = await window.SlipOCR.getConfig();
    if (cfg.configured) {
      const srcTxt = cfg.source === 'env' ? 'Env Secret' : 'D1';
      badge.className = 'badge bg-success';
      badge.textContent = `✅ ตั้งค่าแล้ว (•••${cfg.tail || '****'} · ${srcTxt})`;
      if (delBtn) delBtn.disabled = cfg.source !== 'd1';
    } else {
      badge.className = 'badge bg-secondary';
      badge.textContent = 'ยังไม่ได้ตั้งค่า (ใช้เฉพาะออฟไลน์)';
      if (delBtn) delBtn.disabled = true;
    }
  } catch (e) {
    badge.className = 'badge bg-warning text-dark';
    badge.textContent = '⚠ ตรวจสอบไม่สำเร็จ';
    if (msgEl) {
      msgEl.className = 'alert alert-warning small py-2 mb-2';
      msgEl.classList.remove('d-none');
      msgEl.textContent = 'ไม่สามารถดึงสถานะ Gemini API Key: ' + (e.message || e);
    }
  }
}

async function saveGeminiOcrKey() {
  if (!Auth.isAdmin() || !window.SlipOCR) return;
  const inp = document.getElementById('geminiApiKeyInput');
  const btn = document.getElementById('btnGeminiSave');
  const msgEl = document.getElementById('geminiKeyMsg');
  const key = (inp ? inp.value : '').trim();
  if (!key || key.length < 10) {
    if (msgEl) {
      msgEl.className = 'alert alert-warning small py-2 mb-2';
      msgEl.classList.remove('d-none');
      msgEl.textContent = 'กรุณากรอก Gemini API Key ให้ครบถ้วน';
    }
    return;
  }
  if (btn) btn.disabled = true;
  if (msgEl) {
    msgEl.className = 'alert alert-info small py-2 mb-2';
    msgEl.classList.remove('d-none');
    msgEl.textContent = 'กำลังทดสอบและบันทึก Gemini API Key บน Cloudflare D1...';
  }
  try {
    const res = await window.SlipOCR.saveConfig(key, true);
    if (inp) inp.value = '';
    if (msgEl) {
      msgEl.className = 'alert alert-success small py-2 mb-2';
      msgEl.textContent = `✅ บันทึกและทดสอบผ่านแล้ว (ลงท้าย •••${res.tail || '****'}) — พร้อมใช้งานปุ่ม AI อ่านสลิป`;
    }
    DB.logActivity(session.userId, session.username, 'ตั้งค่า Gemini OCR Key', { tail: res.tail || '' });
    await refreshGeminiOcrConfig();
  } catch (e) {
    if (msgEl) {
      msgEl.className = 'alert alert-danger small py-2 mb-2';
      msgEl.textContent = '❌ ' + (e.message || e);
    }
  }
  if (btn) btn.disabled = false;
}

async function deleteGeminiOcrKey() {
  if (!Auth.isAdmin() || !window.SlipOCR) return;
  if (!confirm('ยืนยันลบ Gemini API Key ออกจาก Cloudflare D1?\n(ระบบอ่านสลิปออฟไลน์ยังคงใช้งานได้ตามปกติ)')) return;
  const btn = document.getElementById('btnGeminiDelete');
  const msgEl = document.getElementById('geminiKeyMsg');
  if (btn) btn.disabled = true;
  try {
    await window.SlipOCR.deleteConfig();
    if (msgEl) {
      msgEl.className = 'alert alert-secondary small py-2 mb-2';
      msgEl.classList.remove('d-none');
      msgEl.textContent = 'ลบ Gemini API Key เรียบร้อยแล้ว (กลับไปใช้โหมดออฟไลน์อย่างเดียว)';
    }
    DB.logActivity(session.userId, session.username, 'ลบ Gemini OCR Key', {});
    await refreshGeminiOcrConfig();
  } catch (e) {
    if (msgEl) {
      msgEl.className = 'alert alert-danger small py-2 mb-2';
      msgEl.classList.remove('d-none');
      msgEl.textContent = '❌ ลบไม่สำเร็จ: ' + (e.message || e);
    }
  }
  if (btn) btn.disabled = false;
}


/* ─── Archive Old Invoices ──────────────────────────────────────────────── */
function previewArchive() {
  const months = 3;
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - months);
  const cutoffIso = cutoff.toISOString();

  const all = DB.getInvoices();
  let count = 0;
  for (const inv of all) {
    const dateStr = inv.createdAt || inv.date || '';
    if (!dateStr || dateStr >= cutoffIso) continue;
    const paid  = DB.getInvoicePaidAmount(inv.invoiceNumber, inv.customerId);
    const total = parseFloat(inv.totalAmount || inv.total || 0);
    if (total > 0 && paid >= total - 0.005) count++;
  }

  const el = document.getElementById('archivePreview');
  const btn = document.getElementById('btnRunArchive');
  el.classList.remove('d-none', 'alert-info', 'alert-warning');

  if (count === 0) {
    el.classList.add('alert-info');
    el.innerHTML = '<i class="bi bi-check-circle me-1 text-success"></i>ไม่มีใบกำกับที่ตรงเงื่อนไข (ยังไม่มีอะไรต้อง Archive)';
    btn.disabled = true;
  } else {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const fn  = `archive_invoices_${now.getFullYear() + 543}${pad(now.getMonth() + 1)}${pad(now.getDate())}.json`;
    el.classList.add('alert-warning');
    el.innerHTML = `<i class="bi bi-download me-1"></i>พบ <strong>${count} ใบ</strong> ที่ชำระครบและอายุเกิน ${months} เดือน — ระบบจะดาวน์โหลดไฟล์ <code>${fn}</code> เก็บไว้ในเครื่องก่อนลบ`;
    btn.disabled = false;
  }
}

async function runArchive() {
  const btn = document.getElementById('btnRunArchive');
  const el  = document.getElementById('archivePreview');
  if (!await Utils.confirm('ยืนยันการ Archive ใบกำกับ?\nระบบจะดาวน์โหลดไฟล์ .json เก็บไว้ในเครื่องก่อน แล้วจึงลบใบกำกับที่ชำระครบและอายุเกิน 3 เดือนออก')) return;

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลัง Archive...';

  try {
    const result = await DB.archiveOldInvoices(3);
    el.classList.remove('alert-warning', 'alert-info', 'd-none');
    el.classList.add('alert-success');
    el.innerHTML = `<i class="bi bi-check-circle me-1"></i>Archive สำเร็จ — ส่งออกแล้ว <strong>${result.archived} ใบ</strong>, เหลือในเครื่อง <strong>${result.remaining} ใบ</strong>` +
      (result.filename ? ` · <code>${esc(result.filename)}</code>` : '');
    Utils.showAlert(`Archive สำเร็จ ${result.archived} ใบ`, 'success');
    renderStorageBar();
    loadStats();
  } catch (e) {
    el.classList.remove('d-none', 'alert-warning');
    el.classList.add('alert-danger');
    el.innerHTML = '<i class="bi bi-exclamation-triangle me-1"></i>เกิดข้อผิดพลาด: ' + esc(e.message);
    Utils.showAlert('Archive ล้มเหลว: ' + e.message, 'danger');
  }

  btn.disabled = true;
  btn.innerHTML = '<i class="bi bi-download me-1"></i>ดาวน์โหลด JSON &amp; Archive ตอนนี้';
}

/* ─── ZIP Export / Import ───────────────────────────────────────────────── */
async function exportZip() {
  if (!Auth.can('export_zip')) { Utils.showAlert('ไม่มีสิทธิ์ Export ZIP', 'danger'); return; }
  if (typeof JSZip === 'undefined') { Utils.showAlert('โหลด JSZip ไม่สำเร็จ กรุณาตรวจสอบการเชื่อมต่ออินเทอร์เน็ต', 'danger'); return; }

  const zip = new JSZip();
  const data = buildBackupPayload({ includeLogs: true, includeData: true, includeConfig: true });
  zip.file('backup.json', JSON.stringify(data, null, 2));

  let pdfCount = 0;
  const dirHandle = await IDB.get('pdf_dir');
  if (dirHandle) {
    try {
      const perm = await dirHandle.requestPermission({ mode: 'read' });
      if (perm === 'granted') {
        // Count PDFs first so we can show progress
        const pdfEntries = [];
        for await (const [name, handle] of dirHandle.entries()) {
          if (handle.kind === 'file' && name.toLowerCase().endsWith('.pdf')) pdfEntries.push([name, handle]);
        }
        const pdfFolder = zip.folder('pdfs');
        for (let i = 0; i < pdfEntries.length; i++) {
          const [name, handle] = pdfEntries[i];
          Utils.showProgress(`เก็บ PDF (${i + 1}/${pdfEntries.length})`, ((i + 1) / pdfEntries.length) * 50);
          const file = await handle.getFile();
          pdfFolder.file(name, await file.arrayBuffer());
          pdfCount++;
        }
      }
    } catch(e) { console.warn('exportZip PDF:', e); }
  }

  Utils.showProgress('สร้างไฟล์ ZIP…', pdfCount > 0 ? 50 : 0);
  const blob = await zip.generateAsync(
    { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } },
    (meta) => Utils.showProgress('สร้างไฟล์ ZIP…', pdfCount > 0 ? 50 + meta.percent * 0.5 : meta.percent)
  );
  Utils.hideProgress();
  const fn = `backup_zip_${dateStamp()}.zip`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fn;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);

  markBackupDone();
  DB.logActivity(session.userId, session.username, 'Export ZIP', { pdfs: pdfCount });
  Utils.showAlert(`<i class="bi bi-check-circle me-1"></i>Export ZIP สำเร็จ — ข้อมูล + PDF ${pdfCount} ไฟล์ → <strong>${fn}</strong>`);
  renderStorageBar();
}

/* ─── Full Firestore Pull (bypasses the local 6-month invoice/payment archive
   window and the images/pdf_pages collections, which never live in local cache
   at all) ────────────────────────────────────────────────────────────────── */

// Recursively convert Firestore Timestamp fields to ISO strings so JSON.stringify
// produces readable dates instead of opaque {seconds, nanoseconds} objects.
function _fsPlain(val) {
  if (val == null) return val;
  if (typeof val?.toDate === 'function') { try { return val.toDate().toISOString(); } catch { return val; } }
  if (Array.isArray(val)) return val.map(_fsPlain);
  if (typeof val === 'object') {
    const out = {};
    for (const k in val) out[k] = _fsPlain(val[k]);
    return out;
  }
  return val;
}

async function exportFullFirestore() {
  if (!Auth.isAdmin()) { Utils.showAlert('เฉพาะแอดมินเท่านั้นที่ใช้เครื่องมือนี้ได้', 'danger'); return; }
  if (typeof JSZip === 'undefined') { Utils.showAlert('โหลด JSZip ไม่สำเร็จ กรุณาตรวจสอบการเชื่อมต่ออินเทอร์เน็ต', 'danger'); return; }
  if (!window.Sync || !Sync.ready) { Utils.showAlert('ยังไม่ได้เชื่อมต่อ Firestore — ไม่สามารถดึงข้อมูลได้', 'warning'); return; }

  if (!await Utils.confirm(
    'การดำเนินการนี้จะอ่านข้อมูลจริงจาก Firestore ทุกคอลเลกชัน (ใบกำกับ/การชำระเงินทั้งหมด ไม่จำกัด 6 เดือน ' +
    'รวมถึงรูปภาพสลิป/ใบเซ็นชื่อ/หน้า PDF ทุกไฟล์) ซึ่งอาจเป็นหลักพันรายการและนับรวมโควตา Firestore รายวัน ' +
    'อาจใช้เวลาหลายนาทีถ้ามีรูปภาพจำนวนมาก\n\nดำเนินการต่อหรือไม่?',
    'ยืนยัน Export ทุกอย่างจาก Firestore'
  )) return;

  const base = Sync._orgRef();
  const zip  = new JSZip();
  const counts = {};

  try {
    // ── Per-record COLLECTIONS ──────────────────────────────────────────────
    const collectionSources = [
      { name: 'invoices',  col: 'invoices',    file: 'invoices.json' },
      { name: 'payments',  col: 'payments',     file: 'payments.json' },
      { name: 'customers', col: 'customers_v2', file: 'customers.json' },
      { name: 'products',  col: 'products_v2',  file: 'products.json' },
      { name: 'users',     col: 'users_v2',     file: 'users.json' },
      { name: 'images',    col: 'images',       file: 'images.json' },
      { name: 'pdf_pages', col: 'pdf_pages',    file: 'pdf_pages.json' },
    ];
    for (let i = 0; i < collectionSources.length; i++) {
      const { name, col, file } = collectionSources[i];
      Utils.showProgress(`กำลังดึง ${name}…`, (i / (collectionSources.length + 2)) * 100);
      const snap = await base.collection(col).get();
      let records = snap.docs.map(d => ({ id: d.id, ..._fsPlain(d.data()) }));
      if (name === 'users') records = records.map(u => ({ ...u, password: u.password ? '[HASHED]' : u.password }));
      zip.file(file, JSON.stringify(records, null, 2));
      counts[name] = records.length;
    }

    // ── Grouped pricing (pricing_byproduct/{productId} → flatten .rules map) ─
    Utils.showProgress('กำลังดึง pricing…', (collectionSources.length / (collectionSources.length + 2)) * 100);
    const pricingSnap = await base.collection('pricing_byproduct').get();
    const pricingRules = [];
    pricingSnap.forEach(d => {
      const rules = _fsPlain(d.data()).rules || {};
      for (const ruleId in rules) pricingRules.push(rules[ruleId]);
    });
    zip.file('pricing.json', JSON.stringify(pricingRules, null, 2));
    counts.pricing = pricingRules.length;

    // ── Single-document DOCUMENTS (settings, returns, versions, cap_*, etc.) ─
    // Read straight from Firestore (not local cache) for a true server snapshot —
    // cheap (one read per doc) since these are whole-array/object documents, not
    // per-record collections. Excludes NO_SYNC keys (activity/login/error logs),
    // which never leave the device and don't exist on Firestore at all.
    Utils.showProgress('กำลังดึงข้อมูลตั้งค่า…', ((collectionSources.length + 1) / (collectionSources.length + 2)) * 100);
    const documents = {};
    for (const [lsKey, docName] of Object.entries(Sync.DOCUMENTS)) {
      if (Sync.NO_SYNC.has(lsKey)) continue;
      const doc = await base.collection('data').doc(docName).get();
      documents[docName] = doc.exists ? _fsPlain(doc.data().d) : null;
    }
    zip.file('documents.json', JSON.stringify(documents, null, 2));

    // ── Manifest ─────────────────────────────────────────────────────────────
    zip.file('manifest.json', JSON.stringify({
      exportDate: new Date().toISOString(),
      exportType: 'full-firestore-pull',
      counts,
      documentKeys: Object.keys(documents),
      note: 'users[].password is redacted. Records referencing "img:<id>" resolve against images.json by id.',
    }, null, 2));

    Utils.showProgress('กำลังบีบอัดไฟล์ ZIP…', 90);
    const blob = await zip.generateAsync(
      { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } },
      (meta) => Utils.showProgress('กำลังบีบอัดไฟล์ ZIP…', 90 + meta.percent * 0.1)
    );
    Utils.hideProgress();

    const fn = `firestore_full_${dateStamp()}.zip`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fn;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 3000);

    DB.logActivity(session.userId, session.username, 'Export ทุกอย่างจาก Firestore', counts);
    const summary = Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(' · ');
    Utils.showAlert(`<i class="bi bi-check-circle me-1"></i>Export จาก Firestore สำเร็จ (${summary}) → <strong>${fn}</strong>`);
  } catch (e) {
    Utils.hideProgress();
    console.error('exportFullFirestore:', e);
    Utils.showAlert('Export ล้มเหลว: ' + (e.message || e), 'danger');
  }
}

async function importZip(input, mode) {
  if (!Auth.can('import_zip')) { Utils.showAlert('ไม่มีสิทธิ์ Import ZIP', 'danger'); return; }
  const file = input.files[0];
  if (!file) return;
  const modeLabel = mode === 'overwrite' ? 'เขียนทับข้อมูลทั้งหมด ⚠️' : 'เพิ่มข้อมูลใหม่ (Merge)';
  if (!await Utils.confirm(`Import ZIP: "${file.name}"\nโหมด: ${modeLabel}\n\nดำเนินการต่อหรือไม่?`)) { input.value = ''; return; }
  if (mode === 'overwrite' && !await Utils.confirm('⚠️ ยืนยันอีกครั้ง — ข้อมูลเดิมทั้งหมดจะถูกแทนที่!')) { input.value = ''; return; }

  try {
    Utils.showProgress('อ่านไฟล์ ZIP…', 5);
    const zip = await JSZip.loadAsync(await file.arrayBuffer(), {
      onUpdate: (meta) => Utils.showProgress('อ่านไฟล์ ZIP…', 5 + meta.percent * 0.3),
    });

    // ── Import JSON data ──
    const jsonEntry = zip.file('backup.json');
    if (!jsonEntry) throw new Error('ไม่พบไฟล์ backup.json ใน ZIP');
    const data = JSON.parse(await jsonEntry.async('string'));

    if (data.settings)   DB.saveSettings({ ...DB.getSettings(), ...data.settings });
    if (data.payMethods) DB.savePayMethods(data.payMethods);
    if (data.pricing)    DB.savePricing(data.pricing);
    // v2.1 backup keys (previously missing from backups entirely)
    if (Array.isArray(data.transferAccounts) && data.transferAccounts.length) {
      // Transfer accounts have no id — merge by name|bank
      const curAcc = DB.getTransferAccounts();
      const seenAcc = new Set(curAcc.map(a => (a.name || '') + '|' + (a.bank || '')));
      const addAcc = data.transferAccounts.filter(a => !seenAcc.has((a.name || '') + '|' + (a.bank || '')));
      if (typeof mode !== 'undefined' && mode === 'overwrite') DB.saveTransferAccounts(data.transferAccounts);
      else if (addAcc.length)   DB.saveTransferAccounts([...curAcc, ...addAcc]);
    }
    if (data.invCounter && typeof data.invCounter === 'object') {
      // Counter must NEVER go backwards (duplicate invoice numbers) — take the
      // per-key max regardless of mode.
      const curCnt = DB._getObj(DB.K.COUNTER, {});
      const mergedCnt = { ...data.invCounter };
      for (const k of Object.keys(curCnt)) mergedCnt[k] = Math.max(curCnt[k] || 0, mergedCnt[k] || 0);
      DB._set(DB.K.COUNTER, mergedCnt);
    }

    // Bulk-merge: read once, filter, write once (same O(n) approach as importData)
    const importCol = (arr, getAll, saveAll, labelTH) => {
      if (!arr || arr.length === 0) return 0;
      if (mode === 'overwrite') { saveAll(arr); return arr.length; }
      const existing = getAll();
      const ids = new Set(existing.filter(x => x.id).map(x => x.id));
      const newItems = arr.filter(item => item.id && !ids.has(item.id));
      if (newItems.length > 0) saveAll([...existing, ...newItems]);
      return newItems.length;
    };
    Utils.showProgress('นำเข้าข้อมูล...', 35);
    const c = {
      customers: importCol(data.customers, () => DB.getCustomers(), DB.saveCustomers.bind(DB), 'ลูกค้า'),
      products:  importCol(data.products,  () => DB.getProducts(),  DB.saveProducts.bind(DB),  'สินค้า'),
      invoices:  importCol(data.invoices,  () => DB.getInvoices(),  DB.saveInvoices.bind(DB),  'ใบกำกับ'),
      payments:  importCol(data.payments,  () => DB.getPayments(),  DB.savePayments.bind(DB),  'การชำระ'),
      versions:  importCol(data.versions,  () => DB.getVersions(),  DB.saveVersions.bind(DB),  'เวอร์ชัน'),
      // v2.1 backup keys
      returns:       importCol(data.returns,       () => DB.getReturns(),       DB.saveReturns.bind(DB),       'คืนสินค้า'),
      capColors:     importCol(data.capColors,     () => DB.getCapColors(),     DB.saveCapColors.bind(DB),     'สีฝา'),
      capReceipts:   importCol(data.capReceipts,   () => DB.getCapReceipts(),   DB.saveCapReceipts.bind(DB),   'รับฝาเข้า'),
      capDeductions: importCol(data.capDeductions, () => DB.getCapDeductions(), DB.saveCapDeductions.bind(DB), 'ตัดฝาออก'),
      priceHistory:  importCol(data.priceHistory,  () => DB.getPriceHistory(),  DB.savePriceHistory.bind(DB),  'ประวัติราคา'),
    };

    // ── Import PDF files ──
    let pdfCount = 0, pdfSkipped = 0;
    const dirHandle = await IDB.get('pdf_dir');
    const pdfFolder = zip.folder('pdfs');
    if (pdfFolder && dirHandle) {
      try {
        const perm = await dirHandle.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
          // Collect PDF entries first for progress tracking
          const pdfEntries = [];
          pdfFolder.forEach((relPath, entry) => {
            if (!entry.dir && relPath.toLowerCase().endsWith('.pdf')) pdfEntries.push([relPath, entry]);
          });
          const pdfTotal = pdfEntries.length;
          for (let i = 0; i < pdfTotal; i++) {
            const [relPath, entry] = pdfEntries[i];
            Utils.showProgress(`นำเข้า PDF (${i + 1}/${pdfTotal})`, 35 + ((i + 1) / pdfTotal) * 60);
            try {
              const ab = await entry.async('arraybuffer');
              const fh = await dirHandle.getFileHandle(relPath, { create: true });
              const w  = await fh.createWritable();
              await w.write(ab); await w.close();
              pdfCount++;
            } catch { pdfSkipped++; }
          }
        }
      } catch(e) { console.warn('importZip PDF:', e); }
    } else if (pdfFolder && !dirHandle) {
      pdfFolder.forEach((p, e) => { if (!e.dir) pdfSkipped++; });
    }
    // Blocking overlay: HDD write + Firestore upload with real progress
    const bp = Utils.blockingProgress;
    bp.open('กำลังบันทึกและอัปโหลดข้อมูล (ZIP)', [
      { id: 'hdd',      label: 'บันทึกลงดิสก์ (HDD)' },
      { id: 'up_inv',   label: 'อัปโหลดใบกำกับขึ้น Firestore' },
      { id: 'up_pay',   label: 'อัปโหลดการชำระเงิน' },
      { id: 'up_other', label: 'อัปโหลดราคา/เอกสารข้อมูล' },
    ]);
    bp.step('hdd', { state: 'run' });
    const _onHddZ = (e) => {
      const d = e.detail || {};
      if (!d.initial) { bp.step('hdd', { detail: 'เสร็จ' }); return; }
      bp.step('hdd', { detail: `${d.initial - d.remaining}/${d.initial} ไฟล์`,
        pct: Math.round((d.initial - d.remaining) / d.initial * 100) });
    };
    window.addEventListener('db:hddprogress', _onHddZ);
    const hddOk = await DB.waitForHddWrites(20000);
    window.removeEventListener('db:hddprogress', _onHddZ);
    bp.step('hdd', { state: hddOk ? 'done' : 'err', detail: hddOk ? 'เสร็จ' : 'ยังไม่เสร็จ — อย่าเพิ่งปิดแอป' });
    await Utils.bpWatchUploads(bp, { wt_invoices: 'up_inv', wt_payments: 'up_pay' }, ['up_other']);
    Utils.hideProgress();
    bp.close();

    DB.logActivity(session.userId, session.username, 'Import ZIP', { file: file.name, mode, pdfs: pdfCount });
    const modeText = mode === 'overwrite' ? 'Overwrite' : 'Merge';
    const pdfMsg = pdfCount > 0 ? `, PDF: ${pdfCount} ไฟล์` : (pdfSkipped > 0 ? ` (PDF ${pdfSkipped} ไฟล์ข้าม — ยังไม่ได้ตั้ง PDF Folder)` : '');
    Utils.showAlert(
      `<i class="bi bi-check-circle me-1"></i>Import ZIP สำเร็จ [${modeText}] — ` +
      `ลูกค้า: ${c.customers}, สินค้า: ${c.products}, ใบกำกับ: ${c.invoices}, ชำระ: ${c.payments}${pdfMsg}`
    );
    if (!hddOk) {
      setTimeout(() => Utils.showAlert(
        '<i class="bi bi-exclamation-triangle-fill me-1"></i><strong>การบันทึกลงดิสก์ยังไม่เสร็จ</strong> — อย่าเพิ่งปิดแอป/ปิดเครื่อง', 'warning'
      ), 200);
    }
    loadCompanySettings(); loadStats(); renderStorageBar(); renderLogCounts();
  } catch(err) {
    try { Utils.blockingProgress.close(); } catch (e) {}
    Utils.showAlert('ไฟล์ไม่ถูกต้อง: ' + err.message, 'danger');
  }
  input.value = '';
}

/* ─── Danger Zone ───────────────────────────────────────────────────────── */
async function clearAllData() {
  if (!await Utils.confirm('⚠️ ล้างข้อมูลทั้งหมด?\nการกระทำนี้ไม่สามารถกู้คืนได้!')) return;
  if (!await Utils.confirm('ยืนยันอีกครั้ง — ลบข้อมูลทุกอย่างจริงหรือไม่?')) return;

  // Disable button to prevent double-click or navigation during async ops
  const btn = document.querySelector('[onclick="clearAllData()"]');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังล้าง...'; }

  const cfg = DB.getSettings();
  const dataKeys = Object.values(DB.K).filter(k => k !== DB.K.SETTINGS && k !== DB.K.COUNTER);

  // Stop all Firestore real-time listeners — prevents them from pushing data back
  // after we clear Firestore (listeners would otherwise fire and "undo" the clear)
  if (window.Sync && Array.isArray(Sync._unsubscribers)) {
    Sync._unsubscribers.forEach(fn => { try { fn(); } catch {} });
    Sync._unsubscribers = [];
  }

  // Clear Firestore data BEFORE clearing localStorage.
  // This is critical: Sync._pullAll() runs on every page load and would re-download
  // everything from Firestore if we only cleared localStorage.
  if (window.Sync && Sync.ready && Sync._db) {
    try {
      Utils.showAlert('กำลังล้างข้อมูลใน Firestore... โปรดรอ', 'info');
      const base = Sync._orgRef();

      // Clear document keys (customers, products, versions, etc.) → set to empty array
      const docClears = Object.entries(Sync.DOCUMENTS)
        .filter(([lsKey]) => dataKeys.includes(lsKey))
        .map(([, docName]) =>
          base.collection('data').doc(docName)
            .set({ d: [], ts: firebase.firestore.FieldValue.serverTimestamp(), by: 'clear' })
            .catch(() => {})
        );

      // Delete every record in collection keys (invoices, payments)
      const colClears = Object.entries(Sync.COLLECTIONS)
        .map(async ([, colName]) => {
          const snap = await base.collection(colName).get({ source: 'server' }).catch(() => null);
          if (!snap || snap.empty) return;
          let batch = Sync._db.batch(), ops = 0;
          for (const d of snap.docs) {
            batch.delete(d.ref);
            if (++ops >= 490) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:bulk', ops); batch = Sync._db.batch(); ops = 0; }
          }
          if (ops > 0) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:bulk', ops); }
        });

      await Promise.all([...docClears, ...colClears]);
    } catch (e) {
      console.warn('[clearAllData] Firestore clear error:', e);
    }

    // Clear the offline sync queue so stale writes don't replay on next load
    localStorage.removeItem(Sync._pendingLsKey);
  }

  // Clear all data keys from localStorage
  Object.values(DB.K).forEach(k => localStorage.removeItem(k));

  DB.saveSettings(cfg);
  DB.init();

  if (btn) { btn.disabled = false; btn.innerHTML = '<i class="bi bi-trash me-1"></i>ล้างทั้งหมด'; }
  Utils.showAlert('ล้างข้อมูลทั้งหมดแล้ว (ยกเว้นตั้งค่าบริษัทและ admin)', 'warning');
  loadStats();
  renderStorageBar();
  renderLogCounts();
}

/* ─── Error Log ─────────────────────────────────────────────────────────── */
function renderErrorLog() {
  const errors = DB.getErrors();
  const badge  = document.getElementById('errorLogBadge');
  if (badge) badge.textContent = errors.length || '';

  const container = document.getElementById('errorLogContainer');
  if (!container) return;

  if (!errors.length) {
    container.innerHTML = '<div class="text-muted small text-center py-4"><i class="bi bi-check-circle text-success me-1"></i>ไม่มี Error</div>';
    return;
  }

  const typeColor = { 'JS Error': 'danger', 'Unhandled Promise': 'warning', 'Manual': 'secondary' };

  container.innerHTML = `
    <div class="table-responsive" style="max-height:320px;overflow-y:auto">
      <table class="table table-sm table-hover mb-0" style="font-size:12px">
        <thead class="table-dark sticky-top">
          <tr>
            <th style="width:140px">วันที่-เวลา</th>
            <th style="width:130px">ประเภท</th>
            <th style="width:80px">หน้า</th>
            <th style="width:80px">ผู้ใช้</th>
            <th>ข้อความ</th>
            <th style="width:32px"></th>
          </tr>
        </thead>
        <tbody>
          ${errors.map((e, i) => `
            <tr>
              <td class="text-muted">${Utils.formatDateTimeTH(e.timestamp)}</td>
              <td><span class="badge bg-${typeColor[e.type]||'secondary'}">${e.type}</span></td>
              <td class="text-muted">${e.page||'-'}</td>
              <td class="text-muted">${e.user||'-'}</td>
              <td class="text-truncate" style="max-width:300px" title="${(e.message||'').replace(/"/g,'&quot;')}">${e.message||'-'}</td>
              <td>
                ${e.detail && Object.keys(e.detail).length
                  ? `<button class="btn btn-link btn-sm p-0" onclick="toggleErrorDetail('ed${i}')" title="รายละเอียด"><i class="bi bi-chevron-down"></i></button>`
                  : ''}
              </td>
            </tr>
            ${e.detail && Object.keys(e.detail).length ? `
            <tr id="ed${i}" style="display:none">
              <td colspan="6" class="bg-light">
                <pre class="mb-0 small text-muted" style="white-space:pre-wrap;font-size:11px">${JSON.stringify(e.detail, null, 2)}</pre>
              </td>
            </tr>` : ''}
          `).join('')}
        </tbody>
      </table>
    </div>`;
}

function toggleErrorDetail(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.display = el.style.display === 'none' ? '' : 'none';
}

function exportErrorLog() {
  const errors = DB.getErrors();
  if (!errors.length) { Utils.showAlert('ไม่มีข้อมูล Error Log', 'warning'); return; }
  const d    = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
  const blob = new Blob([JSON.stringify(errors, null, 2)], { type: 'application/json' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url; a.download = `error_log_${stamp}.json`;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  Utils.showAlert('Export Error Log สำเร็จ');
}

async function clearErrorLog() {
  if (!await Utils.confirm(`ล้าง Error Log ทั้งหมด ${DB.getErrors().length} รายการ?`)) return;
  DB.clearErrors();
  DB.logActivity(session.userId, session.username, 'ล้าง Error Log', {});
  renderErrorLog();
  Utils.showAlert('ล้าง Error Log แล้ว', 'warning');
}

/* ─── HDD self-test (desktop) ───────────────────────────────────────────────
   Answers on-screen (no log-hunting): is DB._tauri.dataDir set? does a write+read
   roundtrip work? do the actual HDD files hold the data, or only the in-memory
   cache (→ lost on restart)? Built to diagnose "data gone after app restart". */
function _hddPaint(lines) {
  const out = document.getElementById('healthCheckResult');
  out.innerHTML = '';
  const pre = document.createElement('pre');
  pre.className = 'small mb-0 p-3';
  pre.style.whiteSpace = 'pre-wrap';
  pre.textContent = lines.join('\n');
  out.appendChild(pre);
  const wrap = document.createElement('div');
  wrap.className = 'px-3 pb-3';
  const btn = document.createElement('button');
  btn.className = 'btn btn-sm btn-outline-secondary';
  btn.innerHTML = '<i class="bi bi-clipboard me-1"></i>คัดลอก';
  btn.onclick = () => { try { navigator.clipboard.writeText(pre.textContent); btn.innerHTML = '<i class="bi bi-check me-1"></i>คัดลอกแล้ว'; } catch (e) {} };
  wrap.appendChild(btn);
  out.appendChild(wrap);
}
// ── ตรวจการเขียน (v1.0.270) ─────────────────────────────────────────────────
// Where the daily Firestore write quota goes, counted on the client.
//
// On 26 Nov 2026 the 20,000/day Spark write quota ran out and the invoice-number
// reservation failed with resource-exhausted, so two invoices went out on numbers that
// were checked free but never reserved. Reads were unaffected, which is why only the
// write path broke.
//
// Reading the code could not find the cause: modelled normal use costs TENS of writes a
// day. Pricing batches 3,279 rules into ~32 product docs; delta sync seeds its
// fingerprints from the whole local array so it does not re-push; the per-record modules
// diff before writing. Every candidate came out cheap. And the Firebase console reports
// only a daily aggregate — no breakdown by collection, and it does not attribute
// onSnapshot traffic at all. So the count has to come from the client, which is what
// Sync.countWrite now does at every commit site.
//
// This is a REPORT, not a probe: it performs no writes of its own (that would be
// self-defeating), and the counter key is local-only and in Sync.NO_SYNC.
function runWriteStatsCheck() {
  const ver = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
  const L = ['=== ตรวจโควต้า Firestore (Writes & Reads) · v' + ver + ' ==='];
  L.push('โควต้าฟรี (Spark): เขียนได้ 20,000 ครั้ง/วัน · อ่านได้ 50,000 ครั้ง/วัน · รีเซ็ตเที่ยงคืนเวลาแปซิฟิก');
  try {
    if (window.Sync && typeof Sync._quotaResetAt === 'function') {
      const at = Sync._quotaResetAt(Date.now());
      if (at) L.push('รีเซ็ตรอบถัดไป: ' + new Date(at).toLocaleString('th-TH'));
    }
  } catch (e) {}
  L.push('');

  // Flush any buffered write & read counts on this page before reading.
  try { if (window.Sync && typeof Sync._flushWstatsNow === 'function') Sync._flushWstatsNow(); } catch (e) {}
  try { if (window.Sync && typeof Sync._flushRstatsNow === 'function') Sync._flushRstatsNow(); } catch (e) {}

  let all = null;
  let allReads = null;
  // See Sync._loadWstats: DB._getArray does not exist, so this always threw into the
  // catch and the report always claimed there was no data.
  try { all = (typeof DB !== 'undefined') ? DB._getObj('wt_write_stats', null) : null; } catch (e) {}
  try { allReads = (typeof DB !== 'undefined') ? DB._getObj('wt_read_stats', null) : null; } catch (e) {}
  const hasW = all && !Array.isArray(all) && Object.keys(all).length > 0;
  const hasR = allReads && !Array.isArray(allReads) && Object.keys(allReads).length > 0;
  if (!hasW && !hasR) {
    L.push('ยังไม่มีข้อมูล — การนับเริ่มที่ v1.0.270 (Reads เริ่มที่ v1.0.288)');
    L.push('ใช้งานตามปกติ 1 วันแล้วกดปุ่มนี้อีกครั้ง จะเห็นว่าโควต้าหมดไปกับอะไร');
    _hddPaint(L); return;
  }

  const wMap = hasW ? all : {};
  const rMap = hasR ? allReads : {};
  const days = Array.from(new Set([...Object.keys(wMap), ...Object.keys(rMap)])).sort().reverse();
  for (const day of days) {
    const d = wMap[day] || {};
    const total = d._total || 0;
    const pct = Math.round(total / 20000 * 100);
    const rd = rMap[day] || {};
    const rTotal = rd._total || 0;
    const rPct = Math.round(rTotal / 50000 * 100);
    L.push(day + ' — Writes ' + total.toLocaleString() + ' ครั้ง (' + pct + '% ของโควต้า)' +
      (total >= 20000 ? '  ⚠️ เต็มโควต้า' : '') +
      ' · Reads ~' + rTotal.toLocaleString() + ' ครั้ง (' + rPct + '%)');
    // Biggest first: the point is to name the one path that dominates.
    Object.keys(d).filter(k => k !== '_total').sort((a, b) => d[b] - d[a]).forEach(k => {
      L.push('    W ' + String(d[k]).padStart(7) + '  ' + k);
    });
    Object.keys(rd).filter(k => k !== '_total').sort((a, b) => rd[b] - rd[a]).forEach(k => {
      L.push('    R ' + String(rd[k]).padStart(7) + '  ' + k);
    });
    L.push('');
  }

  // A per-day total far above what the day's work can explain is the signal worth acting
  // on; the label beside it says which path to look at.
  const todayKey = (window.Sync && typeof Sync._wstatsToday === 'function')
    ? Sync._wstatsToday()
    : new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const latestDay = days[0];
  const latest = wMap[latestDay] || {};
  const biggest = Object.keys(latest).filter(k => k !== '_total')
    .sort((a, b) => latest[b] - latest[a])[0];
  L.push('สรุป:');
  if (latestDay !== todayKey) {
    if (biggest) {
      L.push('  ยังไม่มีการเขียนวันนี้ (' + todayKey + ') · ล่าสุดที่มีการเขียนคือ ' + latestDay +
        ' — ตัวที่กินมากสุดคือ "' + biggest + '" (' + latest[biggest].toLocaleString() + ' ครั้ง)');
    } else {
      L.push('  ยังไม่มีการเขียนวันนี้ (' + todayKey + ')');
    }
  } else if (!biggest) {
    L.push('  ยังไม่มีการเขียนวันนี้');
  } else if ((latest._total || 0) >= 20000) {
    L.push('  ⚠️ โควต้าวันนี้เต็ม — ตัวที่กินมากสุดคือ "' + biggest + '" (' + latest[biggest].toLocaleString() + ')');
  } else {
    L.push('  ตัวที่กินมากสุดวันนี้: "' + biggest + '" (' + latest[biggest].toLocaleString() + ' ครั้ง)');
  }
  L.push('  หมายเหตุ: นับจากเครื่องนี้เท่านั้น — เครื่องอื่นใช้โควต้าเดียวกันแต่ไม่ถูกนับที่นี่ (ดูรวมทุกเครื่องได้ที่ ประวัติ → โควต้าทุกเครื่อง)');
  _hddPaint(L);
}

// ── ตรวจจองเลขที่ (v1.0.269) ────────────────────────────────────────────────
// An ACTIVE round-trip test of the atomic invoice-number reservation, in the style of
// ตรวจ HDD — which is what finally surfaced the fs scope bug after eight passive
// symptom-fixes had missed it.
//
// Why it exists: the user hit "เลขที่ … ตรวจแล้วว่าว่าง แต่ไม่ได้ถูกจอง" on 251169-005 and
// 251169-006. A number checked free but never reserved is the shape that duplicated four
// numbers once already — another device can legitimately be handed the same one. The log
// said only "atomic returned null", which was true of five different causes needing five
// different fixes. Per memory, the atomic path has never been VERIFIED against live
// Firestore at all, so "it has never once worked" is a live possibility.
//
// It writes to inv_counters/__probe — deliberately the same collection, so the rules path
// under test is the real one, but a key no invoice ever reads. No real counter moves and
// no invoice number is consumed.
async function runInvNumCheck() {
  const ver = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
  const L = ['=== ตรวจการจองเลขที่ · v' + ver + ' ==='];
  const paint = () => _hddPaint(L);
  paint();

  if (!window.Sync) { L.push('❌ Sync ไม่ได้โหลด'); paint(); return; }
  L.push('Sync.ready: ' + (Sync.ready ? '✅ true' : '❌ false — จองไม่ได้ทุกกรณี'));
  L.push('org: orgs/' + (Sync._orgId || '?'));
  L.push('runTransaction: ' + (Sync._db && typeof Sync._db.runTransaction === 'function'
    ? '✅ มี' : '❌ ไม่มี — แปลว่าไม่เคยจองสำเร็จเลยบนเครื่องนี้'));
  paint();
  if (!Sync.ready || !Sync._db) { L.push(''); L.push('สรุป: sync ยังไม่พร้อม — ลองใหม่เมื่อเชื่อมต่อแล้ว'); paint(); return; }

  // 1) The server floor read. Uses { source: 'server' }, so it fails when the server is
  //    unreachable even though a cached read would still answer — the asymmetry that
  //    makes "checked but not reserved" possible.
  const prefix = DB._invNumParts(new Date().toISOString().slice(0, 10)).prefix;
  L.push('');
  L.push('[1] อ่านเลขสูงสุดจาก server (prefix ' + prefix + ')...');
  paint();
  const floor = await Sync._serverMaxRunForPrefix(prefix);
  L.push(floor === null
    ? '    ❌ ล้มเหลว: ' + (Sync._lastFloorWhy || 'ไม่ทราบสาเหตุ')
    : '    ✅ สูงสุด = ' + floor);
  paint();

  // 2) The transaction itself, against the probe key.
  L.push('');
  L.push('[2] ทดลองเขียน transaction ที่ inv_counters/__probe ...');
  paint();
  let txWhy = '', txOk = false;
  try {
    const got = await Sync._db.runTransaction(async (tx) => {
      const ref = Sync._orgRef().collection('inv_counters').doc('__probe');
      const snap = await tx.get(ref);
      const cur = (snap.exists && Number(snap.data().run)) || 0;
      tx.set(ref, { run: cur + 1, at: new Date().toISOString(), by: Sync._deviceId || '', probe: true }, { merge: true });
      return cur + 1;
    });
    txOk = true;
    L.push('    ✅ สำเร็จ — เขียนได้ (run=' + got + ')');
  } catch (e) {
    txWhy = ((e && e.code) || 'failed') + (e && e.message ? ': ' + String(e.message).slice(0, 140) : '');
    L.push('    ❌ ล้มเหลว: ' + txWhy);
  }
  paint();

  L.push('');
  L.push('สรุป:');
  if (txOk && floor !== null) {
    L.push('  ✅ การจองเลขที่ทำงานได้ตามปกติ — ถ้ายังเจอ "จองไม่สำเร็จ" ให้กดปุ่มนี้ตอนที่เพิ่งเจอ');
  } else if (!txOk && /permission-denied/.test(txWhy)) {
    L.push('  ❌ Firestore rules ไม่อนุญาตให้เขียน inv_counters');
    L.push('     → แปลว่าการจองเลขที่ไม่เคยทำงานเลย ต้องแก้ rules ที่ Firebase Console');
  } else if (!txOk && /unavailable|failed-precondition|deadline/.test(txWhy)) {
    L.push('  ⚠️ ติดต่อ server ไม่ได้ — transaction ใช้ cache ไม่ได้ ต้องออนไลน์จริง');
    L.push('     → แต่การ "ตรวจว่าเลขว่าง" อ่านจาก cache ได้ จึงผ่านทั้งที่จองไม่ได้');
  } else if (!txOk) {
    L.push('  ❌ จองไม่สำเร็จ: ' + txWhy);
  } else {
    L.push('  ⚠️ เขียนได้ แต่อ่านเลขสูงสุดจาก server ไม่ได้: ' + (Sync._lastFloorWhy || '?'));
    L.push('     → จะ fallback ไปใช้เลขที่ไม่ได้จอง');
  }
  paint();
}

async function runHddCheck() {
  const ver = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
  const L = ['=== ตรวจ HDD (เดสก์ท็อป) · v' + ver + ' ==='];
  if (!window.IS_TAURI) { L.push('ℹ️ ใช้ได้เฉพาะแอปเดสก์ท็อป — บนเว็บไม่ได้ใช้ HDD'); _hddPaint(L); return; }
  const t = DB._tauri;
  L.push('dataDir: ' + (t && t.dataDir ? t.dataDir : '❌ NULL — HDD เขียนไม่ได้! (ข้อมูลจะหายตอนปิดแอป)'));
  L.push('cache invoices: ' + (Array.isArray(DB._cache['wt_invoices']) ? DB._cache['wt_invoices'].length : 'none'));
  L.push('cache payments: ' + (Array.isArray(DB._cache['wt_payments']) ? DB._cache['wt_payments'].length : 'none'));
  _hddPaint(L);
  if (!t || !t.dataDir) {
    L.push('');
    L.push('สรุป: dataDir ว่าง → ทุกการเขียน HDD ถูกข้าม → กู้ได้แค่ใน cache แล้วหายตอนรีสตาร์ท');
    _hddPaint(L); return;
  }
  const { join } = window.__TAURI__.path;
  const { writeTextFile, readTextFile } = window.__TAURI__.fs;
  // 1) write + read roundtrip
  try {
    const tp = await join(t.dataDir, '_hddtest.json');
    const token = 'tok-' + ver + '-' + (DB._cache['wt_invoices']?.length ?? 0);
    await writeTextFile(tp, JSON.stringify({ token }));
    const back = JSON.parse((await readTextFile(tp)) || '{}');
    L.push('ทดสอบเขียน+อ่าน HDD: ' + (back.token === token ? '✅ OK' : '❌ อ่านกลับไม่ตรง'));
  } catch (e) {
    L.push('ทดสอบเขียน+อ่าน HDD: ❌ FAILED — ' + (e && (e.message || e)));
  }
  _hddPaint(L);
  // 2) actual on-disk record counts vs cache
  for (const key of ['wt_invoices', 'wt_payments']) {
    try {
      const p = await join(t.dataDir, key + '.json');
      const arr = JSON.parse((await readTextFile(p)) || '[]');
      const n = Array.isArray(arr) ? arr.length : -1;
      const cacheN = Array.isArray(DB._cache[key]) ? DB._cache[key].length : -1;
      const flag = (n === cacheN) ? '' : '  ⚠️ ไม่ตรงกับ cache (' + cacheN + ')';
      L.push('ไฟล์ HDD ' + key + '.json: ' + n + ' รายการ' + flag);
    } catch (e) {
      L.push('ไฟล์ HDD ' + key + '.json: ❌ อ่านไม่ได้/ไม่มีไฟล์ — ' + (e && (e.message || e)));
    }
  }
  L.push('');
  L.push('อ่านผล: ถ้า dataDir มีค่า + ทดสอบ OK + ไฟล์ HDD = cache → ดิสก์ปกติ');
  L.push('ถ้าไฟล์ HDD = 0 แต่ cache = 960 → การเขียนลงดิสก์ไม่เกิด (นี่คือบั๊ก)');
  _hddPaint(L);
}

/* ─── RAM / memory report ───────────────────────────────────────────────────
   On-screen, read-only: shows JS heap usage, the size of every DB._cache key, and
   the total bytes of embedded base64 images — so any RAM optimisation targets the
   real culprit (usually images embedded in records) instead of guessing. */
function _fmtBytes(b) {
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(0) + ' KB';
  return b + ' B';
}
function _scanImages(obj, acc, depth) {
  if (depth > 5 || obj == null) return;
  if (typeof obj === 'string') { if (obj.length > 100 && obj.lastIndexOf('data:', 0) === 0) { acc.bytes += obj.length; acc.n++; } return; }
  if (Array.isArray(obj)) { for (let i = 0; i < obj.length; i++) _scanImages(obj[i], acc, depth + 1); return; }
  if (typeof obj === 'object') { for (const k in obj) _scanImages(obj[k], acc, depth + 1); }
}
function runRamCheck() {
  const ver = (typeof APP_VERSION !== 'undefined' && APP_VERSION.version) ? APP_VERSION.version : '?';
  const L = ['=== ตรวจ RAM / หน่วยความจำ · v' + ver + ' ==='];
  try {
    const pm = (typeof performance !== 'undefined') && performance.memory;
    if (pm) L.push('JS heap (โปรแกรมใช้จริง): ' + _fmtBytes(pm.usedJSHeapSize) + ' / ' + _fmtBytes(pm.totalJSHeapSize) + ' · เพดาน ' + _fmtBytes(pm.jsHeapSizeLimit));
    else L.push('JS heap: (WebView ไม่รายงานค่านี้) — ดูจาก cache ด้านล่างแทน');
  } catch (e) {}
  L.push('หมายเหตุ: WebView2 เองกินพื้นฐาน ~150–300MB (ลดไม่ได้) — ส่วนที่จัดการได้คือ cache ด้านล่าง');
  L.push('');
  const cache = (typeof DB !== 'undefined' && DB._cache) ? DB._cache : {};
  const rows = [];
  let total = 0, imgBytes = 0, imgN = 0;
  for (const k of Object.keys(cache)) {
    let bytes = 0;
    try { bytes = JSON.stringify(cache[k]).length * 2; } catch (e) {}   // JS strings are UTF-16 → ×2 ≈ RAM
    total += bytes;
    const acc = { bytes: 0, n: 0 };
    try { _scanImages(cache[k], acc, 0); } catch (e) {}
    imgBytes += acc.bytes * 2; imgN += acc.n;
    rows.push({ k, bytes, img: acc.bytes * 2, imgN: acc.n, n: Array.isArray(cache[k]) ? cache[k].length : 1 });
  }
  rows.sort((a, b) => b.bytes - a.bytes);
  L.push('cache รวมในหน่วยความจำ: ' + _fmtBytes(total) + ' (' + rows.length + ' keys)');
  L.push('รูป base64 ฝังใน cache: ' + _fmtBytes(imgBytes) + ' · ' + imgN + ' รูป' + (total > 0 && imgBytes > total * 0.4 ? '   ⚠️ ตัวกิน RAM หลัก' : ''));
  L.push('');
  L.push('เรียงตามขนาด (Top 12):');
  for (const r of rows.slice(0, 12)) {
    L.push('  ' + r.k + ' = ' + _fmtBytes(r.bytes) + (r.n > 1 ? ' · ' + r.n + ' รายการ' : '') + (r.img ? ' · รูป ' + _fmtBytes(r.img) + ' ×' + r.imgN : ''));
  }
  L.push('');
  L.push('แปลผล: ถ้า "รูป base64" สูง → ย้ายรูปออกจาก record คือวิธีลด RAM ที่ได้ผลสุด');
  L.push('ถ้า key ใดใหญ่ผิดปกติ → พิจารณา lazy-load เฉพาะ key นั้น');
  _hddPaint(L);
}

/* ─── Phase 2: migrate existing embedded base64 images into the image-store ───
   Moves base64 out of payment/invoice records (which load into DB._cache = RAM) and
   into IDB.images + Firestore images/{id}, replacing the field with a small "img:<id>"
   reference. SAFE: stores each image with requireRemote (only strips the original
   base64 once the image is confirmed on the server) — so a quota/offline failure
   keeps the base64 and the run can be retried. Idempotent: already-migrated (ref)
   images are skipped. Write-heavy, ~0 reads. */
function _migPaint(lines, busy) {
  const out = document.getElementById('migrateImgOut');
  if (!out) return;
  out.classList.remove('d-none');
  out.innerHTML = (busy ? '<span class="spinner-border spinner-border-sm me-1"></span>' : '') +
    '<pre class="small mb-0 mt-1" style="white-space:pre-wrap">' +
    lines.map(s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;')).join('\n') + '</pre>';
}
async function migrateImagesToStore() {
  if (!window.Images) { _migPaint(['❌ image-store ยังไม่พร้อม (รีเฟรชหน้า)']); return; }
  if (typeof Sync === 'undefined' || !Sync.ready) { _migPaint(['❌ ต้องรอ Firestore พร้อม (badge sync เขียว) ก่อน — รูปต้องขึ้น server เพื่อให้เห็นข้ามเครื่อง']); return; }
  if (!await Utils.confirm('ย้ายรูปเก่าทั้งหมดออกจากหน่วยความจำ?\n\nรูปจะถูกอัปโหลดขึ้น server แล้วเก็บแยก (โหลดตอนเปิดดู) — ใช้ write quota ~400 ครั้ง, อ่านแทบไม่ใช้\nหยุดกลางคันได้ กดซ้ำเพื่อทำต่อ', 'ย้ายรูปเก่า (ลด RAM)')) return;

  const btn = document.getElementById('migrateImgBtn');
  if (btn) btn.disabled = true;
  let migrated = 0, failed = 0, recsChanged = 0;
  let stopped = false;
  const t0 = Date.now();

  // Build the work list first (count) so progress has a denominator.
  const payments = DB.getPayments();
  const invoices = DB.getInvoices();
  const countInline = (v) => (window.Images && Images.isInline(v)) ? 1 : 0;
  let totalImgs = 0;
  payments.forEach(p => {
    totalImgs += countInline(p.transferImage) + countInline(p.chequeImage) + countInline(p.signedImage);
    if (Array.isArray(p.imageHistory)) p.imageHistory.forEach(h => totalImgs += countInline(h && h.image));
  });
  invoices.forEach(inv => { totalImgs += countInline(inv.signedImage); });

  if (totalImgs === 0) { _migPaint(['✅ ไม่มีรูปเก่าที่ต้องย้ายแล้ว — ทุกอย่างเป็น ref หมดแล้ว']); if (btn) btn.disabled = false; return; }

  const paint = () => _migPaint([
    'กำลังย้ายรูปเก่าออกจากหน่วยความจำ…',
    `ย้ายแล้ว ${migrated}/${totalImgs} รูป · เรกคอร์ดแก้ ${recsChanged}` + (failed ? ` · ล้มเหลว ${failed}` : ''),
    'อย่าปิดหน้านี้จนกว่าจะเสร็จ',
  ], true);
  paint();

  // Move one base64 → ref. Returns the ref, or null on failure (keeps base64).
  const move = async (b64) => {
    try {
      const ref = await Images.store(b64, { requireRemote: true });
      if (Images.isRef(ref)) { migrated++; return ref; }
    } catch (e) { /* quota/offline */ }
    failed++; stopped = true; return null;   // stop on first hard failure (likely quota)
  };

  // ── Payments ──
  for (const p of payments) {
    if (stopped) break;
    const patch = {};
    for (const f of ['transferImage', 'chequeImage', 'signedImage']) {
      if (stopped) break;
      if (Images.isInline(p[f])) { const r = await move(p[f]); if (r) patch[f] = r; }
    }
    if (!stopped && Array.isArray(p.imageHistory)) {
      let histChanged = false;
      const hist = p.imageHistory.slice();
      for (let i = 0; i < hist.length; i++) {
        if (stopped) break;
        if (hist[i] && Images.isInline(hist[i].image)) {
          const r = await move(hist[i].image);
          if (r) { hist[i] = { ...hist[i], image: r }; histChanged = true; }
        }
      }
      if (histChanged) patch.imageHistory = hist;
    }
    if (Object.keys(patch).length) { DB.updatePayment(p.id, patch); recsChanged++; paint(); await new Promise(r => setTimeout(r, 0)); }
  }

  // ── Invoices (signedImage) ──
  for (const inv of invoices) {
    if (stopped) break;
    if (Images.isInline(inv.signedImage)) {
      const r = await move(inv.signedImage);
      if (r) { DB.updateInvoice(inv.id, { signedImage: r }); recsChanged++; paint(); await new Promise(rr => setTimeout(rr, 0)); }
    }
  }

  try { if (typeof DB.waitForHddWrites === 'function') await DB.waitForHddWrites(20000); } catch (e) {}
  const secs = Math.round((Date.now() - t0) / 1000);
  if (stopped) {
    _migPaint([
      `⏸ หยุดที่ ${migrated}/${totalImgs} รูป (เรกคอร์ดแก้ ${recsChanged}) ใน ${secs} วิ`,
      'น่าจะเพราะ write quota หมด/เน็ตหลุด — รูปที่เหลือยังเป็น base64 ครบ (ไม่หาย)',
      'กด "เริ่มย้ายรูปเก่า" ซ้ำเพื่อทำต่อเมื่อ quota ว่าง',
    ]);
  } else {
    _migPaint([
      `✅ ย้ายเสร็จ ${migrated} รูป · เรกคอร์ดแก้ ${recsChanged} · ${secs} วิ`,
      'ไปกด "ตรวจ RAM" ดูได้ว่า cache ลดลงแล้ว (อาจต้องปิด-เปิดแอปให้ cache โหลดใหม่)',
    ]);
  }
  if (btn) btn.disabled = false;
}


/* ─── Health Check ──────────────────────────────────────────────────────── */
async function runHealthCheck() {
  const checks = [];

  const customers = DB.getCustomers();
  const products  = DB.getProducts();
  const invoices  = DB.getInvoices();
  const payments  = DB.getPayments();
  const custIds   = new Set(customers.map(c => c.id));
  const prodIds   = new Set(products.map(p => p.id));
  const invNums   = new Set(invoices.map(i => i.invoiceNumber));

  // ── localStorage usage ──
  let usedBytes = 0;
  for (const k in localStorage) {
    if (k.startsWith('wt_')) usedBytes += (localStorage.getItem(k) || '').length * 2;
  }
  const usedMB  = (usedBytes / 1048576).toFixed(2);
  const usedPct = Math.min(100, (usedBytes / (5 * 1048576)) * 100).toFixed(0);
  const storageColor = usedPct >= 80 ? 'danger' : usedPct >= 60 ? 'warning' : 'success';
  checks.push({
    label: 'พื้นที่ localStorage',
    status: storageColor === 'danger' ? 'error' : storageColor === 'warning' ? 'warn' : 'ok',
    detail: `${usedMB} MB / ~5 MB (${usedPct}%)`,
    extra: `<div class="progress mt-1" style="height:6px"><div class="progress-bar bg-${storageColor}" style="width:${usedPct}%"></div></div>`
  });

  // ── Duplicate customer IDs ──
  const custIdArr  = customers.map(c => c.id);
  const dupCustIds = custIdArr.filter((id, i) => custIdArr.indexOf(id) !== i);
  checks.push({
    label: 'ID ลูกค้าซ้ำ',
    status: dupCustIds.length ? 'error' : 'ok',
    detail: dupCustIds.length ? `พบ ${dupCustIds.length} รายการซ้ำ` : `ไม่พบ (${customers.length} ราย)`
  });

  // ── Invoices with missing customer ──
  const orphanInv = [...new Set(invoices.filter(i => i.customerId && !custIds.has(i.customerId)).map(i => i.invoiceNumber))];
  checks.push({
    label: 'ใบกำกับไม่มีข้อมูลลูกค้า',
    status: orphanInv.length ? 'warn' : 'ok',
    detail: orphanInv.length ? `${orphanInv.length} เลขที่: ${orphanInv.slice(0,3).join(', ')}${orphanInv.length>3?'…':''}` : `ไม่พบ`
  });

  // ── Invoice items with missing product ──
  const orphanProd = invoices.filter(i => i.productId && !prodIds.has(i.productId));
  const orphanProdNums = [...new Set(orphanProd.map(i => i.invoiceNumber))];
  checks.push({
    label: 'รายการสินค้าในใบกำกับไม่พบสินค้า',
    status: orphanProdNums.length ? 'warn' : 'ok',
    detail: orphanProdNums.length ? `${orphanProdNums.length} ใบ: ${orphanProdNums.slice(0,3).join(', ')}${orphanProdNums.length>3?'…':''}` : `ไม่พบ`
  });

  // ── Payments with missing invoice ──
  // A payment whose invoiceNumber isn't in DB.getInvoices() (the LOCAL,
  // ARCHIVE_MONTHS-windowed cache) is not necessarily orphaned — its invoice
  // may simply be older than the local window. Verify candidates directly
  // against Firestore (unfiltered) before reporting them as a real problem.
  const orphanCandidates = payments.filter(p => !invNums.has(p.invoiceNumber));
  const orphanCandidateNums = [...new Set(orphanCandidates.map(p => p.invoiceNumber))];
  const confirmedExisting = (window.Sync && typeof Sync.verifyInvoiceNumbersExist === 'function')
    ? await Sync.verifyInvoiceNumbersExist(orphanCandidateNums)
    : null;
  if (confirmedExisting === null) {
    checks.push({
      label: 'การชำระเงินไม่มีใบกำกับอ้างอิง',
      status: orphanCandidates.length ? 'warn' : 'ok',
      detail: orphanCandidates.length
        ? `${orphanCandidates.length} รายการ (ยังไม่ยืนยันกับ Firestore — ออฟไลน์ อาจรวมใบกำกับเก่าที่ยังไม่โหลด)`
        : `ไม่พบ`
    });
  } else {
    const orphanPay = orphanCandidates.filter(p => !confirmedExisting.has(p.invoiceNumber));
    checks.push({
      label: 'การชำระเงินไม่มีใบกำกับอ้างอิง',
      status: orphanPay.length ? 'warn' : 'ok',
      detail: orphanPay.length ? `${orphanPay.length} รายการ` : `ไม่พบ`
    });
  }

  // ── Invoices missing required fields ──
  const badInv = invoices.filter(i => !i.invoiceNumber || !i.createdAt || !i.totalAmount);
  checks.push({
    label: 'ใบกำกับข้อมูลไม่ครบ (เลขที่/วันที่/ยอด)',
    status: badInv.length ? 'error' : 'ok',
    detail: badInv.length ? `${badInv.length} รายการ` : `ไม่พบ`
  });

  // ── Customers missing name ──
  const noName = customers.filter(c => !c.name || !c.name.trim());
  checks.push({
    label: 'ลูกค้าไม่มีชื่อ',
    status: noName.length ? 'error' : 'ok',
    detail: noName.length ? `${noName.length} ราย` : `ไม่พบ`
  });

  // ── Negative payment amounts ──
  const negPay = payments.filter(p => parseFloat(p.amount) < 0);
  checks.push({
    label: 'ยอดชำระเงินติดลบ',
    status: negPay.length ? 'error' : 'ok',
    detail: negPay.length ? `${negPay.length} รายการ` : `ไม่พบ`
  });

  // ── Summary ──
  const errors = checks.filter(c => c.status === 'error').length;
  const warns  = checks.filter(c => c.status === 'warn').length;
  const summaryColor = errors ? 'danger' : warns ? 'warning' : 'success';
  const summaryIcon  = errors ? 'x-circle-fill' : warns ? 'exclamation-triangle-fill' : 'check-circle-fill';
  const summaryText  = errors ? `พบปัญหา ${errors} รายการ` : warns ? `พบข้อควรระวัง ${warns} รายการ` : 'ข้อมูลสมบูรณ์';

  const iconMap = { ok: 'check-circle-fill text-success', warn: 'exclamation-triangle-fill text-warning', error: 'x-circle-fill text-danger' };

  document.getElementById('healthCheckResult').innerHTML = `
    <div class="alert alert-${summaryColor} rounded-0 mb-0 d-flex align-items-center gap-2">
      <i class="bi bi-${summaryIcon} fs-5"></i>
      <strong>${summaryText}</strong>
      <span class="ms-auto text-muted small">ตรวจเมื่อ ${Utils.formatDateTimeTH(new Date().toISOString())}</span>
    </div>
    <table class="table table-sm table-hover mb-0">
      <thead class="table-light"><tr><th style="width:40%">รายการตรวจสอบ</th><th>ผล</th><th>รายละเอียด</th></tr></thead>
      <tbody>
        ${checks.map(c => `
          <tr>
            <td class="fw-semibold small">${c.label}</td>
            <td><i class="bi bi-${iconMap[c.status]}"></i></td>
            <td class="small text-muted">${c.detail}${c.extra||''}</td>
          </tr>`).join('')}
      </tbody>
    </table>`;

  DB.logActivity(session.userId, session.username, 'Health Check', { errors, warns });
}

function loadVersionInfo() {
  document.getElementById('versionBadge').textContent = APP_VERSION.version;

  // วันที่อัปเดต — show time too when the timestamp carries one (ISO with 'T')
  const d = new Date(APP_VERSION.date);
  const months = ['ม.ค.','ก.พ.','มี.ค.','เม.ย.','พ.ค.','มิ.ย.','ก.ค.','ส.ค.','ก.ย.','ต.ค.','พ.ย.','ธ.ค.'];
  let dateStr = `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear() + 543}`;
  if (String(APP_VERSION.date).includes('T')) {
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    dateStr += ` ${hh}:${mm} น.`;
  }
  document.getElementById('versionDate').textContent = dateStr;

  // เครื่องนี้ — real PC name in the desktop app, browser host on the web
  const devEl = document.getElementById('versionDevice');
  if (window.IS_TAURI) {
    // Tauri 1.x os API has no hostname() — show platform label instead
    const osApi = window.__TAURI__?.os;
    if (osApi?.platform) {
      osApi.platform().then(p => {
        const label = p === 'win32' ? 'Windows' : p === 'darwin' ? 'macOS' : p || 'Desktop';
        devEl.textContent = 'เครื่องเดสก์ท็อป (' + label + ')';
      }).catch(() => { devEl.textContent = 'เครื่องเดสก์ท็อป'; });
    } else {
      devEl.textContent = 'เครื่องเดสก์ท็อป';
    }
  } else {
    devEl.textContent = window.location.hostname || 'localhost';
  }

  // Check-for-update button — desktop app only (web auto-updates on reload)
  if (window.IS_TAURI) {
    document.getElementById('updateRow').classList.remove('d-none');
    document.getElementById('btnCheckUpdate')?.classList.remove('d-none');
  }
}

// ── Sync diagnostic ─────────────────────────────────────────────────────────
// Reveals the identity each device syncs under + a live server round-trip.
// Run on BOTH devices and compare:
//   • If "deviceId" is IDENTICAL on both → that's the bug: the echo guard
//     (by === deviceId) makes each device ignore the other's writes.
//   • "Server read-back → last write by" shows which device last touched the
//     test doc; run on A then B — B should see A's deviceId (cross-device read OK).
let _diagUnsub = [];
let _diagEvents = [];
async function runSyncDiagnostic() {
  const out = document.getElementById('syncDiagOut');
  out.classList.remove('d-none');
  const head = [];
  const log = (k, v) => head.push(String(k).padEnd(28) + ': ' + v);
  const paint = () => { out.textContent = head.join('\n') + '\n\n── LIVE (keep open; act on OTHER device) ──\n' + _diagEvents.slice(-14).join('\n'); };
  _diagEvents = [];
  out.textContent = 'กำลังตรวจสอบ…';
  (_diagUnsub || []).forEach(u => { try { u(); } catch {} });
  _diagUnsub = [];

  try {
    log('IS_TAURI', !!window.IS_TAURI);
    if (typeof Sync === 'undefined') { out.textContent = '❌ sync.js not loaded'; return; }
    log('Sync.ready', Sync.ready === true);
    log('Sync._online', Sync._online);
    log('deviceId', Sync._deviceId || '(none)');
    log('app listeners attached', (Sync._unsubscribers ? Sync._unsubscribers.length : 0) + '  (expect ≥ 4)');
    const fb = (typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length) ? firebase : null;
    const user = fb ? fb.auth().currentUser : null;
    log('auth email', user ? (user.email || '(anon)') : '(none)');
    if (!fb || !Sync._db) { paint(); return; }

    const base = Sync._orgRef();

    // ── LOCAL vs SERVER counts — the decisive comparison ─────────────────────
    // Run on A right after you add/delete, then on B. Compares what's on this
    // device vs what's actually on the Firestore server.
    //   • A: local and server should MATCH (your change reached the server).
    //   • B: server should match A; if B's LOCAL differs from server → B isn't
    //     applying remote changes (apply/listener bug). If SERVER on B differs
    //     from A → A's write never reached the server (push bug).
    async function countDoc(docName, lsKey) {
      let localN = '?';
      try { const a = JSON.parse((Sync._localRead ? Sync._localRead(lsKey) : null) || '[]'); localN = Array.isArray(a) ? a.length : 'obj'; } catch {}
      let serverN = '?';
      try {
        const s = await base.collection('data').doc(docName).get({ source: 'server' });
        const d = s.exists ? s.data().d : null;
        serverN = Array.isArray(d) ? d.length : (d ? 'obj' : 'missing');
      } catch (e) { serverN = 'ERR ' + (e.code || e.message); }
      log(docName + ' count', 'local=' + localN + '  server=' + serverN +
          (localN === serverN ? '  ✓match' : '  ✗DIFFER'));
    }
    log('orgId', Sync._orgId || '(none)');
    log('', '');
    await countDoc('customers', 'wt_customers');
    await countDoc('users_cfg', 'wt_users');
    await countDoc('products',  'wt_products');

    // ── INVOICES (COLLECTIONS) ─────────────────────────────────────────────────
    try {
      const localInvN = (() => { try { return JSON.parse(Sync._localRead('wt_invoices') || '[]').length; } catch { return '?'; } })();
      const cutoff = new Date(Date.now() - 6 * 30.44 * 24 * 3600 * 1000).toISOString();
      const fsSnap = await base.collection('invoices').where('createdAt', '>=', cutoff).get({ source: 'server' });
      const fsN = fsSnap.size;
      log('invoices (local)', localInvN);
      log('invoices (Firestore 6mo)', fsN + (localInvN === fsN ? '  ✓match' : '  ✗DIFFER ← sync issue'));
      // Show the 3 most recent local invoices
      try {
        const invs = DB.getInvoices().slice(0, 3);
        invs.forEach((inv, i) => {
          const inFs = fsSnap.docs.some(d => d.id === inv.id);
          log(`  recent[${i}] ${inv.invoiceNumber}`, (inFs ? '✓ in Firestore' : '✗ NOT in Firestore') + '  id=' + (inv.id || '?').slice(-6));
        });
      } catch {}
    } catch (e) { log('invoices Firestore', 'ERR ' + (e.code || e.message)); }

    // ── LIVE listener on the REAL customers + users docs ─────────────────────
    // Keep this open on device B; add/delete a customer or user on device A.
    // A line should appear here within seconds if B's listener gets the change.
    [['customers','wt_customers'], ['users_cfg','wt_users']].forEach(([docName]) => {
      const u = base.collection('data').doc(docName).onSnapshot({ includeMetadataChanges: true }, (snap) => {
        const d = snap.exists ? snap.data().d : null;
        const n = Array.isArray(d) ? d.length : (d ? 'obj' : '-');
        const by = d && snap.data().by ? snap.data().by : '?';
        const mine = by === Sync._deviceId;
        _diagEvents.push(`${new Date().toLocaleTimeString()}  ${docName}  n=${n}  cache=${snap.metadata.fromCache}  by=${by}` + (mine ? ' (self)' : ' ◀REMOTE'));
        paint();
      }, (err) => { _diagEvents.push(docName + ' listener ERR: ' + err.code); paint(); });
      _diagUnsub.push(u);
    });
    log('', '');
    log('live monitor', 'attached to customers + users_cfg');
    paint();
  } catch (e) {
    out.textContent = head.join('\n') + '\n\n❌ ' + (e.message || e);
  }
}

// One-click REPAIR: read customers_v2 from the server, keep ONE doc per name
// (preferring the deterministic cust-seed-* id), and DELETE every duplicate doc
// directly on the server. Then set local to the deduped set. Run on one device;
// others converge on next sync. This fixes "delete leaves a twin" definitively.
async function forceDedupeCustomers() {
  if (!await Utils.confirm('ล้างลูกค้าที่ซ้ำกันบนเซิร์ฟเวอร์?\n\nเก็บไว้ 1 รายชื่อต่อลูกค้า (ลบสำเนาที่ id ซ้ำ).\nทำบนเครื่องเดียวก็พอ แล้วเปิดแอปใหม่ทุกเครื่อง.')) return;
  const out = document.getElementById('syncDiagOut');
  out.classList.remove('d-none');
  const L = []; const paint = () => out.textContent = L.join('\n');
  L.push('=== Dedupe customers on server ==='); paint();
  try {
    const colName = 'customers_v2';
    if (!Sync._db) { L.push('❌ not ready'); paint(); return; }
    const col = Sync._orgRef().collection(colName);
    const snap = await col.get({ source: 'server' });
    L.push('server docs: ' + snap.size); paint();

    const byName = new Map();
    snap.forEach(d => {
      const r = d.data() || {};
      const n = r.name != null ? String(r.name) : '(no name)';
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push({ id: d.id, rec: r });
    });

    const keep = []; const dropIds = [];
    for (const [, arr] of byName) {
      arr.sort((a, b) => (b.id.startsWith('cust-seed-') ? 1 : 0) - (a.id.startsWith('cust-seed-') ? 1 : 0));
      keep.push(arr[0]);
      arr.slice(1).forEach(x => dropIds.push(x.id));
    }
    L.push('unique names: ' + keep.length + '   duplicate docs to delete: ' + dropIds.length); paint();

    // Delete duplicate docs on the server in batches
    let batch = Sync._db.batch(), ops = 0, deleted = 0;
    for (const id of dropIds) {
      batch.delete(col.doc(id)); ops++; deleted++;
      if (ops >= 400) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:rebaseline-delete', ops); batch = Sync._db.batch(); ops = 0; L.push('deleted ' + deleted + '…'); paint(); }
    }
    if (ops > 0) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:bulk', ops); }
    L.push('deleted ' + deleted + ' duplicate docs from server');

    // Set local to the deduped canonical set (strip sync meta fields)
    const cleaned = keep.map(k => { const { _by, _byName, _ts, ...rec } = k.rec; return { ...rec, id: k.id }; });
    if ((typeof DB !== 'undefined')) DB.saveCustomers(cleaned);
    L.push('local set to ' + cleaned.length + ' customers');
    L.push(''); L.push('✅ Done. Reopen the app on EVERY device. Now each customer has ONE id → delete works.');
    paint();
  } catch (e) { L.push('❌ ' + (e.code || '') + ' ' + (e.message || e)); paint(); }
}

// DANGER: permanently delete ALL customers from the server (customers_v2 +
// the old data/customers doc) and locally. Use to verify a clean wipe. Because
// the app no longer auto-seeds customers, after this they stay gone — including
// after a reinstall (the server has none to sync down).
async function purgeAllCustomers() {
  if (!await Utils.confirm('⚠️ ลบลูกค้าทั้งหมดถาวร ออกจากเซิร์ฟเวอร์และทุกอุปกรณ์?\n\nใช้ไม่ได้ย้อนกลับ. ใบกำกับ/การชำระเงินยังอยู่.')) return;
  if (!await Utils.confirm('ยืนยันอีกครั้ง — ลบลูกค้าทั้งหมดถาวร?')) return;
  const out = document.getElementById('syncDiagOut');
  out.classList.remove('d-none');
  const L = []; const paint = () => out.textContent = L.join('\n');
  L.push('=== Purge ALL customers (server + local) ==='); paint();
  try {
    if (typeof Sync === 'undefined' || !Sync._db) { L.push('❌ Firestore not ready'); paint(); return; }
    const base = Sync._orgRef();

    // 1) Delete every doc in the customers_v2 collection
    const colName = 'customers_v2';
    const col = base.collection(colName);
    const snap = await col.get({ source: 'server' });
    let batch = Sync._db.batch(), ops = 0, deleted = 0;
    for (const d of snap.docs) {
      batch.delete(d.ref); ops++; deleted++;
      if (ops >= 400) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:rebaseline-delete', ops); batch = Sync._db.batch(); ops = 0; L.push('deleted ' + deleted + '…'); paint(); }
    }
    if (ops > 0) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:bulk', ops); }
    L.push('deleted ' + deleted + ' docs from ' + colName); paint();

    // 2) Delete the legacy whole-array document data/customers
    try { await base.collection('data').doc('customers').delete(); L.push('deleted legacy data/customers doc'); }
    catch (e) { L.push('(legacy doc: ' + (e.code || 'none') + ')'); }

    // 3) Clear local customers + customer-related sync state
    if ((typeof DB !== 'undefined')) DB.saveCustomers([]);
    try {
      const stones = JSON.parse(localStorage.getItem('wt_sync_tombstones') || '{}');
      delete stones[colName]; delete stones['customers'];
      localStorage.setItem('wt_sync_tombstones', JSON.stringify(stones));
    } catch {}
    try {
      const sids = JSON.parse(localStorage.getItem('wt_sync_sids') || '{}');
      delete sids[colName]; localStorage.setItem('wt_sync_sids', JSON.stringify(sids));
    } catch {}
    try {
      const pids = JSON.parse(sessionStorage.getItem('wt_sync_pull_ids') || '{}');
      delete pids[colName]; sessionStorage.setItem('wt_sync_pull_ids', JSON.stringify(pids));
    } catch {}
    if (Sync._serverIds) delete Sync._serverIds[colName];
    if (Sync._pullIds)   delete Sync._pullIds[colName];

    L.push('cleared local customers + sync state');
    L.push('');
    L.push('✅ DONE. Now: reopen the app on EVERY device (customers should be 0).');
    L.push('   The app no longer re-creates customers, so they stay gone.');
    paint();
  } catch (e) { L.push('❌ ' + (e.code || '') + ' ' + (e.message || e)); paint(); }
}

/* ─── Sync status: local vs server counts (cheap, via count() aggregation) ── */
// Which ids the server is missing, per collection — filled by checkSyncStatus() and
// consumed by pushMissingToServer(). Kept in memory only: it is a snapshot of one
// comparison, and acting on a stale one could push records that have since arrived.
let _syncMissing = {};

async function checkSyncStatus() {
  const body = document.getElementById('syncStatusBody');
  body.innerHTML = '<div class="text-muted small text-center py-3"><span class="spinner-border spinner-border-sm me-1"></span>กำลังตรวจ…</div>';
  if (typeof Sync === 'undefined' || !Sync._db || !Sync.ready) {
    body.innerHTML = '<div class="alert alert-warning small py-2 mb-0">Firestore ยังไม่พร้อม — รอ badge sync เป็นปกติก่อน</div>';
    return;
  }
  _syncMissing = {};
  const base = Sync._orgRef();

  // This build's compat Firestore has NO count() aggregation, so every call here reads
  // the whole collection. Since the documents are fetched anyway, collect their IDs at
  // the same time — that makes "which invoices is the server missing?" answerable for
  // FREE, across the whole collection rather than just the archive window.
  const serverInfo = async (path, wantIds) => {
    try {
      const col = base.collection(path);
      if (!wantIds && typeof col.count === 'function') {
        const s = await col.count().get();
        return { count: s.data().count };
      }
      const s = await col.get();
      return { count: s.size, ids: wantIds ? new Set(s.docs.map(d => d.id)) : null };
    } catch (e) { return { count: '?(' + (e.code || e.message) + ')' }; }
  };

  const invInfo  = await serverInfo('invoices', true);
  const payInfo  = await serverInfo('payments', true);
  const custInfo = await serverInfo('customers_v2', false);
  const prodInfo = await serverInfo('products_v2', false);
  const priceInfo = await serverInfo('pricing_byproduct', false);

  // Local records the server does not have. Only invoices/payments: customers, products
  // and pricing are owned by the CollectionSync modules, which re-push from their own
  // diff when "อัปโหลดที่ค้าง" runs, so they do not have this blind spot.
  const missingOf = (localArr, info) => {
    if (!info.ids) return [];
    return localArr.filter(r => r && r.id && !info.ids.has(r.id));
  };
  const invMissing = missingOf(DB.getInvoices(), invInfo);
  const payMissing = missingOf(DB.getPayments(), payInfo);
  _syncMissing = { invoices: invMissing.map(r => r.id), payments: payMissing.map(r => r.id) };

  const rows = [
    ['ใบกำกับ',  DB.getInvoices().length,  invInfo.count,   'เครื่องเก็บ 6 เดือนล่าสุด'],
    ['ชำระเงิน', DB.getPayments().length,   payInfo.count,   ''],
    ['ลูกค้า',    DB.getCustomers().length,  custInfo.count,  ''],
    ['สินค้า',    DB.getProducts().length,   prodInfo.count,  ''],
    ['ราคา',      DB.getPricing().length,    priceInfo.count, 'เครื่องนับเป็นรายการ / server นับเป็นสินค้า', true],
  ];
  const cell = (r) => {
    const [label, local, server, note, isPricing] = r;
    let status;
    if (typeof server !== 'number') { status = '<i class="bi bi-question-circle text-muted"></i>'; }
    else if (isPricing) { status = server > 0 ? '<i class="bi bi-check-circle-fill text-success"></i>' : '<i class="bi bi-dash-circle text-muted"></i>'; }
    else if (server >= local) { status = '<i class="bi bi-check-circle-fill text-success"></i>'; }
    else { status = `<span class="text-danger fw-semibold"><i class="bi bi-arrow-up-circle"></i> ค้าง ${local - server}</span>`; }
    const localTxt  = isPricing ? `${local.toLocaleString()} รายการ` : local.toLocaleString();
    const serverTxt = (typeof server === 'number') ? (isPricing ? `${server} สินค้า` : server.toLocaleString()) : server;
    return `<tr>
      <td>${label}${note ? ` <span class="text-muted" style="font-size:11px">(${note})</span>` : ''}</td>
      <td class="text-end">${localTxt}</td>
      <td class="text-end">${serverTxt}</td>
      <td class="text-center">${status}</td>
    </tr>`;
  };

  // Name the records rather than just a count — a bare "ค้าง 2" cannot be acted on.
  const missingBlock = (label, recs, colName, nameOf) => {
    if (!recs.length) return '';
    const chips = recs.slice(0, 30).map(r =>
      `<span class="badge rounded-pill me-1 mb-1" style="background:#f8d7da;color:#842029;font-weight:normal">${esc(nameOf(r))}</span>`).join('');
    const more = recs.length > 30 ? `<span class="text-muted small">…อีก ${recs.length - 30}</span>` : '';
    return `
      <div class="border border-danger rounded p-2 mt-3">
        <div class="fw-semibold text-danger small mb-2"><i class="bi bi-arrow-up-circle me-1"></i>${label}ที่ไม่มีบน server — ${recs.length} รายการ</div>
        <div class="mb-2">${chips}${more}</div>
        <div class="text-muted small mb-2">เครื่องนี้คิดว่าอัปโหลดไปแล้ว ปุ่ม "อัปโหลดที่ค้าง" จึงไม่ส่งซ้ำ — ต้องสั่งดันขึ้นโดยตรง</div>
        <button class="btn btn-sm btn-outline-danger" onclick="pushMissingToServer('${colName}')">
          <i class="bi bi-cloud-upload me-1"></i>ดัน ${recs.length} รายการขึ้น server</button>
      </div>`;
  };

  body.innerHTML = `
    <table class="table table-sm mb-0">
      <thead class="table-light"><tr><th>ประเภท</th><th class="text-end">ในเครื่อง</th><th class="text-end">บน Server</th><th class="text-center">สถานะ</th></tr></thead>
      <tbody>${rows.map(cell).join('')}</tbody>
    </table>
    ${missingBlock('ใบกำกับ', invMissing, 'invoices', r => r.invoiceNumber || r.id)}
    ${missingBlock('การชำระเงิน', payMissing, 'payments', r => (r.invoiceNumber || '') + ' ฿' + Utils.formatNumber(r.amount || 0))}
    <div id="pushMissingOut"></div>`;
}

// Force-push the records checkSyncStatus() found missing. Sync.pushRecordsByIds clears
// their stale "already uploaded" fingerprint first — that is precisely what
// "อัปโหลดที่ค้าง" cannot do, because those records are not in the pending queue.
async function pushMissingToServer(colName) {
  const out = document.getElementById('pushMissingOut');
  const ids = (_syncMissing && _syncMissing[colName]) || [];
  const show = (html, cls) => { if (out) out.innerHTML = `<div class="small mt-2 ${cls}">${html}</div>`; };
  if (!ids.length) { show('<i class="bi bi-info-circle me-1"></i>ไม่มีรายการที่ต้องดันขึ้น', 'text-muted'); return; }
  if (typeof Sync === 'undefined' || typeof Sync.pushRecordsByIds !== 'function' || !Sync.ready) {
    show('<i class="bi bi-exclamation-triangle me-1"></i>ระบบซิงค์ยังไม่พร้อม', 'text-warning'); return;
  }
  show('<span class="spinner-border spinner-border-sm me-1"></span>กำลังดันขึ้น server…', 'text-primary');
  try {
    const r = await Sync.pushRecordsByIds(colName, ids, (p) => {
      show(`<span class="spinner-border spinner-border-sm me-1"></span>กำลังดันขึ้น… ${p.done}/${p.total}`, 'text-primary');
    });
    const extra = r.notFound ? ` (ข้าม ${r.notFound} ที่ไม่มีในเครื่องแล้ว)` : '';
    show(`<i class="bi bi-check-circle-fill text-success me-1"></i>ดันขึ้นสำเร็จ ${r.pushed} รายการ${extra} — กำลังตรวจสถานะใหม่…`, 'text-success');
    _syncMissing[colName] = [];
    setTimeout(checkSyncStatus, 1200);
  } catch (e) {
    const msg = (e.code === 'resource-exhausted') ? 'โควต้า Firestore หมด — รอรีเซ็ตรายวันแล้วลองใหม่' : (e.message || e.code || 'เกิดข้อผิดพลาด');
    show(`<i class="bi bi-x-circle-fill text-danger me-1"></i>ดันขึ้นไม่สำเร็จ: ${msg}`, 'text-danger');
  }
}

// Force any pending debounced/queued Firestore writes to commit now —
// with the blocking overlay showing real per-batch progress.
async function flushPendingUploads() {
  if (typeof Sync === 'undefined' || typeof Sync.flushNow !== 'function') { Utils.showAlert('ระบบซิงค์ยังไม่พร้อม', 'warning'); return; }
  const bp = Utils.blockingProgress;
  bp.open('กำลังอัปโหลดข้อมูลที่ค้าง', [
    { id: 'up_inv',   label: 'อัปโหลดใบกำกับขึ้น Firestore' },
    { id: 'up_pay',   label: 'อัปโหลดการชำระเงิน' },
    { id: 'up_other', label: 'อื่น ๆ (ลูกค้า/สินค้า/ราคา/เอกสาร)' },
  ]);
  // Re-push the single-source-of-truth modules (their next-write diff sends anything missing)
  try { ['CustomerSync', 'ProductSync', 'PricingSync'].forEach(m => { if (window[m]) window[m].onLocalChange(null, (m==='PricingSync'?DB.getPricing():m==='ProductSync'?DB.getProducts():DB.getCustomers())); }); } catch {}
  try {
    await Utils.bpWatchUploads(bp, { wt_invoices: 'up_inv', wt_payments: 'up_pay' }, ['up_other']);
  } finally { bp.close(); }
  // Deliberately does NOT claim success: flushNow only drains the PENDING queue and
  // the debounced timers. A record the server LOST is not pending — _writeKey skips it
  // as 'unchanged' — so this button can legitimately send nothing. Saying 'อัปโหลดเสร็จ'
  // made that look like a failed upload instead of a no-op. v1.0.247.
  Utils.showAlert('<i class="bi bi-info-circle me-1"></i>ส่งข้อมูลที่ค้างในคิวแล้ว — ถ้ายังมีที่ "ค้าง" ให้ใช้ปุ่มดันขึ้น server ด้านล่าง');
  checkSyncStatus();
}

// Shared output helper for the recover-invoice buttons.
function _recoverInvShow(html, cls) {
  const out = document.getElementById('recoverInvOut');
  out.classList.remove('d-none');
  out.className = 'small mt-2 ' + (cls || '');
  out.innerHTML = html;
}
function _recoverInvBusy(busy) {
  ['recoverMissingBtn', 'recoverInvBtn'].forEach(id => { const b = document.getElementById(id); if (b) b.disabled = busy; });
}

// Recover ONLY the invoices missing locally. Plans missing = knownServerIds − local
// from the persisted set (0 reads) and fetches just the gap → read cost = #missing,
// not the whole collection. This is the quota-friendly default.
async function recoverMissingInvoices() {
  if (typeof Sync === 'undefined' || !Sync.ready || typeof Sync.recoverCollectionMissing !== 'function') {
    _recoverInvShow('<i class="bi bi-exclamation-triangle me-1"></i>ระบบซิงค์ยังไม่พร้อม — รอ badge sync เป็นปกติก่อน', 'text-warning');
    return;
  }
  _recoverInvBusy(true);
  _recoverInvShow('<span class="spinner-border spinner-border-sm me-1"></span>กำลังตรวจว่าขาดใบไหน…', 'text-primary');
  try {
    let planned = -1;
    const r = await Sync.recoverCollectionMissing('invoices', (p) => {
      if (p.phase === 'plan') {
        planned = p.missing;
        if (p.missing === 0) _recoverInvShow(`<i class="bi bi-check-circle-fill text-success me-1"></i>ครบแล้ว — ไม่มีใบที่ขาด (ในเครื่อง ${p.local} / เคยเห็นบน server ${p.known})`, 'text-success');
        else _recoverInvShow(`<span class="spinner-border spinner-border-sm me-1"></span>พบที่ขาด ${p.missing} ใบ — กำลังดึง (อ่านแค่ ${p.missing} reads)…`, 'text-primary');
      } else if (p.phase === 'fetch') {
        _recoverInvShow(`<span class="spinner-border spinner-border-sm me-1"></span>กำลังดึง… ${p.done}/${p.total}`, 'text-primary');
      }
    });
    if (planned === 0) return;
    try { if (typeof DB.waitForHddWrites === 'function') await DB.waitForHddWrites(15000); } catch {}
    _recoverInvShow(`<i class="bi bi-check-circle-fill text-success me-1"></i>กู้สำเร็จ — เพิ่ม ${r.added} ใบ จากที่ขาด ${r.missing} (ในเครื่องตอนนี้ ${r.localCount} ใบ)`, 'text-success');
    checkSyncStatus();
  } catch (e) {
    const msg = (e.code === 'resource-exhausted') ? 'โควต้า Firestore หมด — รอรีเซ็ตรายวันแล้วลองใหม่' : (e.message || e.code || 'เกิดข้อผิดพลาด');
    _recoverInvShow(`<i class="bi bi-x-circle-fill text-danger me-1"></i>กู้ไม่สำเร็จ: ${msg}`, 'text-danger');
  } finally {
    _recoverInvBusy(false);
  }
}

// Recover ALL invoices (full pull, no 6-month filter) — reads the WHOLE collection.
// Use only when "ดึงเฉพาะที่ขาด" misses records created on another device that this
// device has never seen (so they aren't in the persisted known-id set).
async function recoverAllInvoices() {
  if (typeof Sync === 'undefined' || !Sync.ready || typeof Sync.recoverCollectionFull !== 'function') {
    _recoverInvShow('<i class="bi bi-exclamation-triangle me-1"></i>ระบบซิงค์ยังไม่พร้อม — รอ badge sync เป็นปกติก่อน', 'text-warning');
    return;
  }
  if (!await Utils.confirm('ดึงใบกำกับทั้งหมดจาก server (อ่านทุกใบ ใช้ read โควต้าเยอะ)?\n\nปกติใช้ "ดึงเฉพาะที่ขาด" ก็พอ — อันนี้ใช้เมื่อมีใบจากเครื่องอื่นที่เครื่องนี้ไม่เคยเห็น', 'ดึงใบกำกับทั้งหมด')) return;
  _recoverInvBusy(true);
  _recoverInvShow('<span class="spinner-border spinner-border-sm me-1"></span>กำลังดึงใบกำกับทั้งหมดจาก server…', 'text-primary');
  try {
    const r = await Sync.recoverCollectionFull('invoices', (p) => {
      if (p.phase === 'fetch') _recoverInvShow('<span class="spinner-border spinner-border-sm me-1"></span>กำลังอ่านใบกำกับจาก server…', 'text-primary');
      else if (p.phase === 'merge') _recoverInvShow(`<span class="spinner-border spinner-border-sm me-1"></span>กำลังรวมเข้าเครื่อง… (${p.total} ใบบน server)`, 'text-primary');
    });
    try { if (typeof DB.waitForHddWrites === 'function') await DB.waitForHddWrites(15000); } catch {}
    _recoverInvShow(`<i class="bi bi-check-circle-fill text-success me-1"></i>กู้สำเร็จ — เพิ่ม ${r.added} ใบ (ในเครื่องตอนนี้ ${r.localCount} ใบ)`, 'text-success');
    checkSyncStatus();
  } catch (e) {
    const msg = (e.code === 'resource-exhausted') ? 'โควต้า Firestore หมด — รอรีเซ็ตรายวันแล้วลองใหม่' : (e.message || e.code || 'เกิดข้อผิดพลาด');
    _recoverInvShow(`<i class="bi bi-x-circle-fill text-danger me-1"></i>กู้ไม่สำเร็จ: ${msg}`, 'text-danger');
  } finally {
    _recoverInvBusy(false);
  }
}

/* ─── Re-baseline: wipe Firestore for a clean re-import ─────────────────────
   Deletes ALL business data from the org's Firestore (invoices, payments,
   customers_v2, products_v2, pricing_v2, and every data/ document) so a vetted
   v2.1 backup can be imported as the single clean baseline.
   NEVER touches: users_v2 + legacy data/users* docs (logins keep working on
   every device) and pdf_pages (stored PDFs stay viewable — invoice numbers
   come back identical from the backup).
   Deletes directly via the Firestore API — intentionally NOT through the sync
   write path, so the mass-delete guard does not apply. */
async function runRebaseline() {
  if (!Auth.isAdmin()) return;
  const out = document.getElementById('rebaseOut');
  const btn = document.getElementById('rebaseBtn');
  const L = []; const paint = () => { out.classList.remove('d-none'); out.textContent = L.join('\n'); };
  if (typeof Sync === 'undefined' || !Sync._db || !Sync.ready) {
    L.push('❌ Firestore ยังไม่พร้อม — รอ badge sync เป็นปกติก่อนแล้วลองใหม่'); paint(); return;
  }
  if (!await Utils.confirm('⚠️ ล้างข้อมูลทั้งหมดบน Firestore?\n\nใบกำกับ / ชำระเงิน / ลูกค้า / สินค้า / ราคา / เอกสารข้อมูล จะถูกลบจากเซิร์ฟเวอร์ถาวร\n(บัญชีผู้ใช้และไฟล์ PDF ไม่ถูกลบ)')) return;
  if (!await Utils.confirm('ยืนยันครั้งสุดท้าย — มีไฟล์สำรอง exportVersion 2.1 ที่ตรวจแล้วอยู่ในมือใช่หรือไม่?')) return;
  btn.disabled = true;
  document.getElementById('rebaseConfirm').value = '';

  // Detach listeners so this device's sync engine doesn't react to the wipe
  try { (Sync._unsubscribers || []).forEach(u => { try { u(); } catch {} }); Sync._unsubscribers = []; } catch {}

  const base = Sync._orgRef();
  let grand = 0;
  const wipeCol = async (name) => {
    let total = 0;
    for (;;) {
      const snap = await base.collection(name).limit(400).get({ source: 'server' });
      if (snap.empty) break;
      const batch = Sync._db.batch();
      snap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
      total += snap.size;
      L[L.length - 1] = `… ${name} — ลบแล้ว ${total}`; paint();
    }
    return total;
  };

  L.push('=== Re-baseline: ล้าง Firestore ==='); paint();
  try {
    for (const col of ['invoices', 'payments', 'customers_v2', 'products_v2', 'pricing_v2', 'pricing_byproduct']) {
      L.push(`… ${col}`); paint();
      const n = await wipeCol(col);
      grand += n;
      L[L.length - 1] = `✓ ${col} — ลบ ${n} docs`; paint();
    }

    // data/ documents (settings, returns, cap stock, counter, transfer accounts,
    // legacy array docs, deletions doc, …) — keep only legacy user docs.
    L.push('… เอกสารข้อมูล (data/)'); paint();
    const KEEP_DOCS = new Set(['users', 'users_cfg']);  // login data — never touch
    const dsnap = await base.collection('data').get({ source: 'server' });
    let batch = Sync._db.batch(), ops = 0, ddel = 0;
    for (const d of dsnap.docs) {
      if (KEEP_DOCS.has(d.id)) continue;
      batch.delete(d.ref); ops++; ddel++;
      if (ops >= 400) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:bulk', ops); batch = Sync._db.batch(); ops = 0; }
    }
    if (ops > 0) { await batch.commit(); if ((window.Sync && Sync.countWrite)) Sync.countWrite('admin:bulk', ops); }
    grand += ddel;
    L[L.length - 1] = `✓ เอกสารข้อมูล — ลบ ${ddel} docs (เก็บบัญชีผู้ใช้ไว้)`; paint();

    // Clear this device's sync metadata so nothing stale survives into the new baseline
    ['wt_sync_tombstones', 'wt_sync_sids', 'wt_sync_doc_ts', 'wt_sync_pending', 'wt_sync_snap_count']
      .forEach(k => { try { localStorage.removeItem(k); } catch {} });
    try {
      sessionStorage.removeItem('wt_sync_pull_ids');
      sessionStorage.removeItem('wt_sync_session_pulled');
    } catch {}

    try { DB.logActivity(session.userId, session.username, 'Re-baseline: ล้าง Firestore', { docs: grand }); } catch {}

    L.push('');
    L.push(`✅ ล้าง Firestore เสร็จ (${grand} docs)`);
    L.push('');
    L.push('ทำต่อตามนี้:');
    L.push('1. ออกจากระบบ แล้วปิดแอป');
    L.push('2. ลบโฟลเดอร์ %APPDATA%\\com.wt.invoice\\data (เครื่องเดสก์ท็อปทุกเครื่อง)');
    L.push('3. เปิดแอป → login → Settings → นำเข้าไฟล์สำรอง (.json ที่ตรวจแล้ว)');
    L.push('4. รอแถบอัปโหลดเขียว "อัปโหลดข้อมูลครบแล้ว"');
    L.push('5. เครื่องอื่น: ลบโฟลเดอร์ data แบบเดียวกัน → เปิดแอป → login → เสร็จ');
    paint();

    // Desktop convenience: open the app-data folder so step 2 is one click away
    try {
      if (window.IS_TAURI && window.__TAURI__ && window.__TAURI__.path && window.__TAURI__.shell) {
        const dir = await window.__TAURI__.path.appDataDir();
        await window.__TAURI__.shell.open(dir);
      }
    } catch {}
  } catch (e) {
    L.push('❌ ' + (e.code || '') + ' ' + (e.message || e));
    L.push('ลบไม่ครบ — แก้สาเหตุแล้วกดใหม่ได้ (ขั้นตอนนี้รันซ้ำได้ปลอดภัย)');
    paint();
    btn.disabled = false;
  }
}

// Comprehensive customer/sync analysis — dumps the complete picture so the
// duplicate/id-mismatch situation is visible at a glance.
async function runCustomerAnalysis() {
  const out = document.getElementById('syncDiagOut');
  out.classList.remove('d-none');
  const L = []; const paint = () => out.textContent = L.join('\n');
  L.push('=== Customer / delete analysis ==='); paint();
  try {
    if (typeof Sync === 'undefined' || !Sync._db || typeof DB === 'undefined') { L.push('❌ not ready'); paint(); return; }
    L.push('app version : ' + (typeof APP_VERSION !== 'undefined' ? APP_VERSION.version : '?'));
    L.push('deviceId    : ' + Sync._deviceId);
    const colName = 'customers_v2';
    L.push('customers col: ' + colName);
    L.push(''); paint();

    // ── LOCAL ──
    const local = DB.getCustomers() || [];
    const localByName = new Map();
    local.forEach(c => { if (c && c.name != null) { const n = String(c.name); if (!localByName.has(n)) localByName.set(n, []); localByName.get(n).push(c.id); } });
    const localDupNames = [...localByName.entries()].filter(([, ids]) => ids.length > 1);
    L.push('LOCAL customers : ' + local.length + '  (unique names: ' + localByName.size + ')');
    L.push('LOCAL duplicate names: ' + localDupNames.length);
    localDupNames.slice(0, 8).forEach(([n, ids]) => L.push('   • ' + n + ' → ' + ids.join(', ')));
    L.push(''); paint();

    // ── SERVER ──
    if (Sync._db) {
      const snap = await Sync._orgRef().collection(colName).get({ source: 'server' });
      const srvByName = new Map(); const byDevice = {};
      snap.forEach(d => {
        const r = d.data() || {};
        const n = r.name != null ? String(r.name) : '(no name)';
        if (!srvByName.has(n)) srvByName.set(n, []);
        srvByName.get(n).push(d.id);
        const dev = r._byName || r._by || '?'; byDevice[dev] = (byDevice[dev] || 0) + 1;
      });
      const srvDupNames = [...srvByName.entries()].filter(([, ids]) => ids.length > 1);
      L.push('SERVER ' + colName + ' docs: ' + snap.size + '  (unique names: ' + srvByName.size + ')');
      L.push('SERVER duplicate names: ' + srvDupNames.length + (srvDupNames.length ? '  ⚠️ THIS is why delete fails' : '  ✅'));
      srvDupNames.slice(0, 10).forEach(([n, ids]) => L.push('   • ' + n + ' → ' + ids.join(', ')));
      L.push('SERVER docs by writer device:');
      Object.entries(byDevice).forEach(([dev, n]) => L.push('   ' + dev + ': ' + n));
      L.push(''); paint();

      // ID match for a sample real customer (first non-empty name)
      const sample = local.find(c => c && c.name);
      if (sample) {
        const serverIdsForSample = srvByName.get(String(sample.name)) || [];
        L.push('sample "' + sample.name + '"');
        L.push('   local id : ' + sample.id);
        L.push('   server ids: ' + (serverIdsForSample.join(', ') || '(none)'));
        L.push('   match: ' + (serverIdsForSample.includes(sample.id) ? 'yes' : 'NO ⚠️'));
      }
    }
    L.push(''); L.push('▶ If SERVER duplicate names > 0, deleting one id leaves the twin. Tell me this number.');
    paint();
  } catch (e) { L.push('❌ ' + (e.code || '') + ' ' + (e.message || e)); paint(); }
}

// Real delete-path test: adds a throwaway customer through the normal DB API,
// waits for sync, then deletes it through DB.deleteCustomer and checks whether
// the doc actually disappears from the customers_v2 collection on the SERVER.
// Isolates whether the APP's delete reaches Firestore (vs a listener/restore
// re-adding it). Uses a temp record so real data is never touched.
async function runRealDeleteTest() {
  const out = document.getElementById('syncDiagOut');
  out.classList.remove('d-none');
  const L = []; const paint = () => out.textContent = L.join('\n');
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  L.push('=== Real delete-path test ==='); paint();
  try {
    if (typeof Sync === 'undefined' || !Sync._db || typeof DB === 'undefined') { L.push('❌ not ready'); paint(); return; }
    const colName = 'customers_v2';
    const col = Sync._orgRef().collection(colName);
    const id = 'deltest-' + Date.now();
    L.push('colName=' + colName + '  Sync.ready=' + Sync.ready);

    // 1) Add through the real API
    DB.addCustomer({ id, name: 'ZZZ DELETE TEST', address: '', phone: '', taxId: '', brand: '', notes: [], createdAt: new Date().toISOString() });
    L.push('added temp customer ' + id + ' (waiting 2s for sync)…'); paint();
    await wait(2000);
    let s = await col.doc(id).get({ source: 'server' });
    L.push('after add → on server: ' + s.exists + (s.exists ? ' ✅' : ' ❌ (add did not sync)'));
    paint();

    // 2) Delete through the real API
    DB.deleteCustomer(id);
    L.push('called DB.deleteCustomer (waiting 2s for sync)…'); paint();
    await wait(2000);
    s = await col.doc(id).get({ source: 'server' });
    L.push('after delete → on server: ' + s.exists + (s.exists ? '  ❌ STILL THERE (app delete not reaching Firestore)' : '  ✅ gone'));
    L.push('local still has it: ' + DB.getCustomers().some(c => c && c.id === id));
    L.push('_serverIds has id: ' + (Sync._serverIds[colName] ? Sync._serverIds[colName].has(id) : 'n/a'));
    L.push('tombstoned: ' + (Sync._getTombstones(colName)[id] !== undefined));
    paint();
    L.push('');
    L.push(s.exists ? '▶ App delete is NOT removing the server doc — the bug is in the write path.'
                    : '▶ App delete DID remove it server-side — cross-device should work; if not, the other device listener is the issue.');
    paint();
  } catch (e) { L.push('❌ ' + (e.code || '') + ' ' + (e.message || e)); paint(); }
}

// Force-migrate: push every local customer into the customers_v2 collection,
// reporting local count, per-record errors, and the resulting server count.
// Both DIAGNOSES (why customers_v2 stayed at 0) and REPAIRS the migration.
async function forceMigrateCustomers() {
  const out = document.getElementById('syncDiagOut');
  out.classList.remove('d-none');
  const L = []; const paint = () => out.textContent = L.join('\n');
  L.push('=== Migrate customers → customers_v2 ==='); paint();
  try {
    if (typeof Sync === 'undefined' || !Sync._db) { L.push('❌ Sync/Firestore not ready'); paint(); return; }
    const colName = 'customers_v2';
    L.push('customers collection: ' + colName);
    const local = ((typeof DB !== 'undefined') ? DB.getCustomers() : []) || [];
    L.push('local customers (this device): ' + local.length); paint();

    // RECOVER STRANDED DATA: the old whole-array document (data/customers) still
    // holds the customers from before the collection migration. Devices whose
    // local list was wiped have 0 locally and the app no longer reads that old
    // doc — so pull it from the server, merge with local, and seed customers_v2.
    let oldArr = [];
    try {
      const oldDoc = await Sync._orgRef().collection('data').doc('customers').get({ source: 'server' });
      if (oldDoc.exists && Array.isArray(oldDoc.data().d)) oldArr = oldDoc.data().d;
    } catch (e) { L.push('(could not read old data/customers: ' + (e.code || e.message) + ')'); }
    L.push('old data/customers doc: ' + oldArr.length + ' records'); paint();

    // Merge local + old by id (union); also pull whatever is already in customers_v2.
    const byId = new Map();
    try {
      const existing = await Sync._orgRef().collection(colName).get({ source: 'server' });
      existing.forEach(d => { const r = d.data(); if (r && r.id) byId.set(String(r.id), r); });
    } catch {}
    [...oldArr, ...local].forEach(c => { if (c && c.id) byId.set(String(c.id), c); });
    let merged = [...byId.values()];
    L.push('merged unique customers to migrate: ' + merged.length); paint();

    // If everything is empty everywhere, restore the canonical default customer
    // list (now with DETERMINISTIC ids) so every device ends up with identical
    // ids — the prerequisite for cross-device delete to work.
    if (merged.length === 0 && (typeof DB !== 'undefined') && typeof DB._seedCustomers === 'function') {
      L.push('all sources empty → restoring default customer list…'); paint();
      try { DB._seedCustomers(); merged = DB.getCustomers(); L.push('restored ' + merged.length + ' default customers'); }
      catch (e) { L.push('restore failed: ' + (e.message || e)); }
      byId.clear(); merged.forEach(c => { if (c && c.id) byId.set(String(c.id), c); });
      merged = [...byId.values()];
      paint();
    }

    const col = Sync._orgRef().collection(colName);
    let ok = 0, err = 0, noId = 0, firstErr = '';
    for (const c of merged) {
      if (!c || !c.id) { noId++; continue; }
      try {
        await col.doc(String(c.id)).set({ ...c, _by: Sync._deviceId, _byName: Sync._deviceName(), _ts: Date.now() });
        ok++;
      } catch (e) { err++; if (!firstErr) firstErr = (e.code || '') + ' ' + (e.message || e); }
      if ((ok + err) % 20 === 0) { L[L.length] = `pushing… ok=${ok} err=${err}`; paint(); }
    }
    L.push(`pushed: ok=${ok}  err=${err}  no-id=${noId}`);
    if (firstErr) L.push('first error: ' + firstErr);
    // Restore the merged set to LOCAL so this device shows the recovered customers.
    try {
      if (merged.length > 0 && (typeof DB !== 'undefined')) { DB.saveCustomers(merged); L.push('restored ' + merged.length + ' customers to this device'); }
    } catch (e) { L.push('(local restore failed: ' + (e.message || e) + ')'); }
    const all = await col.get({ source: 'server' });
    L.push('customers_v2 docs on server now: ' + all.size);
    L.push(all.size > 0 ? '✅ Migration populated. Customers recovered + deletes will now persist. Reopen the app on every device.'
                        : '⚠️ Still 0 — local AND old data/customers were both empty on this device. Run this on the device that still shows your customers.');
    paint();
    if (merged.length > 0) { try { window.dispatchEvent(new CustomEvent('sync:pulled')); } catch {} }
  } catch (e) { L.push('❌ ' + (e.code || '') + ' ' + (e.message || e)); paint(); }
}

// Firestore collection delete round-trip test. Directly verifies that a doc in
// the customers_v2 collection can be written AND deleted server-side (rules +
// connectivity). Run on the device where deletes "don't stick".
async function runFsDeleteTest() {
  const out = document.getElementById('syncDiagOut');
  out.classList.remove('d-none');
  const L = [];
  const paint = () => { out.textContent = L.join('\n'); };
  L.push('=== Firestore delete round-trip (customers_v2) ==='); paint();
  try {
    if (typeof Sync === 'undefined' || !Sync._db) { L.push('❌ Sync/Firestore not ready'); paint(); return; }
    const col = Sync._orgRef().collection('customers_v2');
    const id  = '_deltest_' + Date.now();
    L.push('1) writing temp doc ' + id + ' …'); paint();
    await col.doc(id).set({ id, name: 'DELETE TEST', _by: Sync._deviceId, _ts: Date.now() });
    let s = await col.doc(id).get({ source: 'server' });
    L.push('   after write, exists on server: ' + s.exists + (s.exists ? ' ✅' : ' ❌')); paint();
    L.push('2) deleting temp doc …'); paint();
    await col.doc(id).delete();
    s = await col.doc(id).get({ source: 'server' });
    L.push('   after delete, exists on server: ' + s.exists + (s.exists ? '  ❌ DELETE BLOCKED' : '  ✅ gone')); paint();
    // Live collection count (server)
    const all = await col.get({ source: 'server' });
    L.push('3) customers_v2 docs on server: ' + all.size);
    L.push('');
    L.push(s.exists
      ? '⚠️ Delete did NOT persist → Firestore rules/permission block deletes.'
      : '✅ Firestore delete works. If app deletes still return, the issue is in the app delete path, not Firestore.');
    paint();
  } catch (e) {
    L.push('❌ ' + (e.code || '') + ' ' + (e.message || e)); paint();
  }
}

// Device label — shown to other devices in sync-activity toasts. Stored in the
// HDD-backed DB store (not synced; each device keeps its own name).
// Device label is read/written DIRECTLY from localStorage (kept across the Tauri
// wipe via DB.init's keep-list). This is synchronous and timing-free — no
// dependency on the async HDD load or DB cache, which previously left it blank
// after restart.
function loadDeviceLabel() {
  const el = document.getElementById('deviceLabel');
  if (!el) return;
  let v = '';
  try { v = localStorage.getItem('wt_device_label') || ''; } catch {}
  el.value = v;
}
function saveDeviceLabel() {
  const el = document.getElementById('deviceLabel');
  if (!el) return;
  const v = (el.value || '').trim().slice(0, 40);
  try { localStorage.setItem('wt_device_label', v); } catch {}
  try { DB.logActivity(session.userId, session.username, 'ตั้งชื่อเครื่อง', { name: v }); } catch {}
  Utils.showAlert('<i class="bi bi-check-circle me-1"></i>บันทึกชื่อเครื่องแล้ว: <strong>' + (v || '(ค่าเริ่มต้น)') + '</strong>', 'success');
}
// Load the device label robustly: immediately (cache may already be warm),
// after DB.ready (HDD/IDB load on Tauri), and after sync:ready (Firestore pull).
// Any one of these populating the cache fills the field, so timing can't leave
// it blank — this was the "PC name gone after restart/logout" symptom.
window.addEventListener('DOMContentLoaded', () => {
  loadDeviceLabel();
  try { DB.ready.then(loadDeviceLabel); } catch {}
});
window.addEventListener('sync:ready',  loadDeviceLabel);
window.addEventListener('sync:pulled', loadDeviceLabel);

// Clear all deletion tombstones (local + the shared Firestore _deletions doc).
// Recovery tool: earlier versions auto-tombstoned bulk reductions, poisoning the
// shared _deletions doc and wiping real records on every device. Running this
// once clears that poison so the UNION merge can restore data; afterwards only
// small, intentional deletions are tombstoned.
async function clearSyncDeletions() {
  if (!await Utils.confirm('ซ่อมการซิงค์ / รีเซ็ต?\n\n' +
               '• ล้างคิวค้าง + รายการลบ + สถานะซิงค์ในเครื่องนี้\n' +
               '• ดึงข้อมูลใหม่ทั้งหมดจากเซิร์ฟเวอร์ แล้วรวม (union)\n\n' +
               'แนะนำ: กดที่ "เครื่องที่ข้อมูลครบ" ก่อน จากนั้นเปิดแอปใหม่ทุกเครื่อง')) return;
  // Clear ALL stuck local sync state — a leftover pending-write queue (e.g. from
  // an earlier delete-all) can make a device keep pushing an empty array and
  // fighting the device that has the real data. Forcing a fresh full pull lets
  // the UNION merge pull everything back.
  const keys = ['wt_sync_pending', 'wt_sync_tombstones', 'wt_sync_known_doc_ids',
                'wt_sync_doc_ts', 'wt_sync_sids', 'wt_sync_pull_ids', 'wt_sync_lastPulledAt'];
  keys.forEach(k => { try { localStorage.removeItem(k); } catch {} ; try { sessionStorage.removeItem(k); } catch {} });
  try { sessionStorage.removeItem('wt_sync_session_pulled'); } catch {}  // force a fresh _pullAll
  try {
    if (typeof Sync !== 'undefined' && Sync._db && Sync._fsDeletionsRef) {
      await Sync._fsDeletionsRef().set({
        d: {}, ts: firebase.firestore.FieldValue.serverTimestamp(), by: Sync._deviceId
      });
    }
  } catch (e) { console.warn('reset _deletions:', e); }
  Utils.showAlert('<i class="bi bi-check-circle me-1"></i>ล้างสถานะซิงค์แล้ว — กำลังโหลดใหม่…', 'success');
  setTimeout(() => location.reload(), 1200);
}

// ── Update-progress helpers ────────────────────────────────────────────────
let _updManifest = null;   // stored from checkUpdate() so installUpdate() can use it

function _updShow(id) {
  ['Checking','UpToDate','Available','Downloading','Installing','Done','Error']
    .forEach(s => {
      const el = document.getElementById('upd' + s);
      if (el) el.style.display = (s === id) ? '' : 'none';
    });
  const panel = document.getElementById('updPanel');
  const btn   = document.getElementById('btnCheckUpdate');
  if (panel) panel.style.display = id ? '' : 'none';
  // Hide the header check button while a state panel is active; show it when idle
  if (btn) btn.style.display = id ? 'none' : '';
}

function updReset() {
  _updManifest = null;
  _updShow(null);
}

async function checkForUpdate() {
  if (!window.IS_TAURI || !window.__TAURI__?.updater) return;
  _updShow('Checking');
  try {
    const { shouldUpdate, manifest } = await window.__TAURI__.updater.checkUpdate();
    _updManifest = manifest;
    if (shouldUpdate) {
      const verEl = document.getElementById('updNewVer');
      if (verEl) verEl.textContent = 'v' + (manifest?.version || '');
      _updShow('Available');
    } else {
      _updShow('UpToDate');
    }
  } catch (e) {
    const msg = document.getElementById('updErrMsg');
    if (msg) msg.textContent = e?.message || String(e);
    _updShow('Error');
  }
}

async function doInstallUpdate() {
  if (!window.IS_TAURI || !window.__TAURI__?.updater) return;
  const btn = document.getElementById('btnDoUpdate');
  if (btn) btn.disabled = true;

  // ── Fake download progress (Tauri 1.x has no download-chunk events) ───────
  // installUpdate() takes ~5-25 s depending on file size and connection.
  // We animate a progress bar that fills ~80% over 20 s, then jumps to 100%
  // when installUpdate() resolves.
  _updShow('Downloading');
  let pct = 0;
  const dlBar  = document.getElementById('updDlBar');
  const dlPct  = document.getElementById('updDlPct');
  const dlNote = document.getElementById('updDlNote');
  const FILL_DURATION_MS = 20000;   // assume ~20 s to download; bar stops at 80%
  const TICK_MS = 300;
  const MAX_AUTO_PCT = 80;
  let dlTimer = setInterval(() => {
    // Ease-out: fast at start, slows near 80%
    const remaining = MAX_AUTO_PCT - pct;
    pct = Math.min(pct + remaining * (TICK_MS / FILL_DURATION_MS) * 2.5, MAX_AUTO_PCT);
    if (dlBar) dlBar.style.width = pct.toFixed(1) + '%';
    if (dlPct) dlPct.textContent = Math.round(pct) + '%';
    if (dlNote) dlNote.textContent = pct < 30 ? 'กำลังเชื่อมต่อ…' : pct < 65 ? 'กำลังดาวน์โหลด…' : 'กำลังตรวจสอบไฟล์…';
  }, TICK_MS);

  try {
    await window.__TAURI__.updater.installUpdate();

    // Download + verify done — jump bar to 100% then show installing
    clearInterval(dlTimer);
    if (dlBar) dlBar.style.width = '100%';
    if (dlPct) dlPct.textContent = '100%';
    await new Promise(r => setTimeout(r, 400));

    _updShow('Installing');
    // Brief pause so the user sees the installing state before Tauri restarts the app
    await new Promise(r => setTimeout(r, 1500));
    _updShow('Done');

    // Tauri with dialog:true shows its own restart prompt after installUpdate().
    // If the process allowlist is available, we can also trigger relaunch directly.
    try {
      if (window.__TAURI__?.process?.relaunch) await window.__TAURI__.process.relaunch();
    } catch {}

  } catch (e) {
    clearInterval(dlTimer);
    const msg = document.getElementById('updErrMsg');
    if (msg) msg.textContent = e?.message || String(e);
    _updShow('Error');
  }
}

function loadStats() {
  const items = [
    { label: 'ใบกำกับ',      count: [...new Set(DB.getInvoices().map(i => i.invoiceNumber))].length, icon: 'receipt',       color: 'primary' },
    { label: 'ลูกค้า',       count: DB.getCustomers().length,  icon: 'people',        color: 'success' },
    { label: 'สินค้า',       count: DB.getProducts().length,   icon: 'box-seam',      color: 'info' },
    { label: 'รายการชำระ',   count: DB.getPayments().length,   icon: 'cash-coin',     color: 'warning' },
    { label: 'ฉลากขวด',      count: DB.getVersions().length,   icon: 'tag',           color: 'secondary' },
    { label: 'ผู้ใช้งาน',    count: DB.getUsers().length,      icon: 'person-gear',   color: 'dark' },
    { label: 'Activity Log', count: DB.getActivity().length,   icon: 'clock-history', color: 'primary' },
    { label: 'Login Log',    count: DB.getLogins().length,     icon: 'shield-check',  color: 'success' },
  ];
  document.getElementById('statsRow').innerHTML = items.map(item => `
    <div class="col-6 col-md-3">
      <div class="border rounded p-2 text-center">
        <i class="bi bi-${item.icon} text-${item.color} d-block fs-4 mb-1"></i>
        <div class="fw-bold fs-5">${item.count.toLocaleString('th-TH')}</div>
        <div class="text-muted" style="font-size:11px">${item.label}</div>
      </div>
    </div>`).join('');
}

// Re-render stat cards only if page loaded with no local data (fresh browser)
// Avoids overwriting displayed data when Firestore is out of sync with localStorage
let _hadDataAtLoad = false;
window.addEventListener('DOMContentLoaded', () => { _hadDataAtLoad = DB.getInvoices().length > 0; }, { once: true });
window.addEventListener('sync:ready', () => {
  if (!_hadDataAtLoad) { loadStats(); renderStorageBar(); renderLogCounts(); }
});

// ─── Stale folded-balance cleanup ────────────────────────────────────────────
// Repairs balances that were folded onto a newer invoice via invoice-create's
// "เพิ่มที่เลือกลงใบใหม่" button back when no retirement mechanism existed for that type
// (overpaid: v1.0.194, owed: v1.0.203), leaving the source invoice showing as outstanding
// forever while the same money was also billed on the newer invoice. See
// DB.findStaleFoldedBalances() for the detection rule and why settleAmount is capped.
// The scan is strictly read-only — nothing is written until the user ticks rows and
// confirms the settle.
let _staleRows = [];

function scanStaleBalances() {
  const box = document.getElementById('staleBalResult');
  box.innerHTML = '<div class="text-muted small"><span class="spinner-border spinner-border-sm me-2"></span>กำลังตรวจ…</div>';
  setTimeout(() => {
    let res;
    try {
      res = DB.findStaleFoldedBalances();
    } catch (e) {
      box.innerHTML = `<div class="alert alert-danger p-2 mb-0 small">ตรวจไม่สำเร็จ: ${esc(e && e.message ? e.message : e)}</div>`;
      return;
    }
    _staleRows = res.rows;

    // Never hide the sign-mismatch cases behind a clean "all good" — they are real
    // findings the tool deliberately refuses to guess at, not absences.
    const skipNote = res.skipped.length
      ? `<div class="alert alert-secondary p-2 mt-2 mb-0 small"><i class="bi bi-info-circle me-1"></i>
           ข้าม <strong>${res.skipped.length}</strong> รายการที่ทิศทางยอดไม่ตรงกัน (ยกไปเป็นค้างชำระ แต่ตอนนี้ชำระเกิน หรือกลับกัน) —
           ต้องตรวจสอบเอง: ${esc(res.skipped.map(r => r.sourceNum).join(', '))}
         </div>`
      : '';

    if (!_staleRows.length) {
      box.innerHTML = `<div class="alert alert-success p-2 mb-0 small">
          <i class="bi bi-check-circle me-1"></i>ไม่พบรายการค้าง — ทุกยอดที่ยกไปใบใหม่ถูกตัดยอดเรียบร้อยแล้ว
        </div>${skipNote}`;
      return;
    }

    const rowsHtml = _staleRows.map((r, i) => `
      <tr${r.mismatch ? ' style="background:#fdece9"' : ''}>
        <td class="text-center"><input type="checkbox" class="stale-chk form-check-input" data-idx="${i}" checked onchange="updateStaleBtn()"></td>
        <td>${esc(r.custName)}</td>
        <td>${esc(r.sourceNum)}</td>
        <td>${esc(r.targetNum)}${r.targets.length > 1 ? ` <span class="badge bg-secondary" style="font-size:9.5px">+${r.targets.length - 1}</span>` : ''}</td>
        <td class="text-end">${Utils.formatNumber(Math.abs(r.folded))}</td>
        <td class="text-end">${Utils.formatNumber(Math.abs(r.current))}</td>
        <td class="text-end fw-semibold">${Utils.formatNumber(r.settleAmount)}</td>
        <td><span class="badge ${r.isOwed ? 'bg-danger' : 'bg-success'}" style="font-size:9.5px">${r.isOwed ? 'ค้างชำระ' : 'ชำระเกิน'}</span></td>
      </tr>`).join('');

    const hasMismatch = _staleRows.some(r => r.mismatch);
    box.innerHTML = `
      <div class="alert alert-warning p-2 mb-2 small">
        <i class="bi bi-exclamation-triangle me-1"></i>พบ <strong>${_staleRows.length}</strong> รายการที่ยังไม่ถูกตัดยอด
      </div>
      <div class="table-responsive">
        <table class="table table-sm table-bordered mb-0" style="font-size:12px">
          <thead class="table-light">
            <tr>
              <th style="width:30px"><input type="checkbox" class="form-check-input" id="staleChkAll" checked onchange="toggleAllStale(this.checked)"></th>
              <th>ลูกค้า</th><th>ใบเดิม</th><th>ยกไปใบ</th>
              <th class="text-end">ยกไป</th><th class="text-end">ค้างตอนนี้</th><th class="text-end">จะตัด</th><th>ประเภท</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      ${hasMismatch ? `<div class="small mt-2 p-2 rounded" style="background:#fdece9;color:#842029;line-height:1.5">
        <i class="bi bi-info-circle me-1"></i>แถวสีแดงอ่อน = ยอดที่ยกไปไม่เท่ากับยอดค้างปัจจุบัน (มีการชำระเพิ่มภายหลัง) —
        จะตัดแค่ยอดที่น้อยกว่า ส่วนที่เหลือยังค้างตามจริง
      </div>` : ''}
      <div class="d-flex align-items-center gap-2 mt-3 flex-wrap">
        <button class="btn btn-success btn-sm" id="staleGoBtn" onclick="settleStaleSelected()">
          <i class="bi bi-check-lg me-1"></i>ตัดยอดที่เลือก (<span id="staleSummary"></span>)
        </button>
        <span class="text-muted" style="font-size:11.5px">จะสร้างรายการชำระแบบไม่มีเงินสด (ยกยอด) และบันทึกลงประวัติ</span>
      </div>${skipNote}`;
    updateStaleBtn();
  }, 30);
}

function toggleAllStale(checked) {
  document.querySelectorAll('.stale-chk').forEach(el => el.checked = checked);
  updateStaleBtn();
}

function updateStaleBtn() {
  const checked = [...document.querySelectorAll('.stale-chk:checked')];
  const sum = checked.reduce((s, el) => s + _staleRows[+el.dataset.idx].settleAmount, 0);
  const btn = document.getElementById('staleGoBtn');
  const sm  = document.getElementById('staleSummary');
  if (!btn || !sm) return;
  sm.textContent = checked.length === 0 ? 'ไม่มีที่เลือก'
    : `${checked.length} รายการ, ${Utils.formatNumber(sum)} บ.`;
  btn.disabled = checked.length === 0;
  const all = document.querySelectorAll('.stale-chk');
  const chkAll = document.getElementById('staleChkAll');
  if (chkAll) {
    chkAll.indeterminate = checked.length > 0 && checked.length < all.length;
    chkAll.checked = checked.length === all.length;
  }
}

async function settleStaleSelected() {
  if (!Auth.isAdmin() && !Auth.can('payment_edit')) {
    Utils.showAlert('ไม่มีสิทธิ์แก้ไขการชำระเงิน', 'danger');
    return;
  }
  const checked = [...document.querySelectorAll('.stale-chk:checked')];
  if (!checked.length) return;
  const picked = checked.map(el => _staleRows[+el.dataset.idx]);
  const sum = picked.reduce((s, r) => s + r.settleAmount, 0);

  // Utils.confirm (not window.confirm) — in Tauri window.confirm returns a Promise,
  // which is always truthy, so a bare confirm() would never actually block. See CLAUDE.md.
  const ok = await Utils.confirm(
    `ตัดยอด ${picked.length} รายการ รวม ${Utils.formatNumber(sum)} บาท?\n\n` +
    `ใบเดิมจะถูกบันทึกว่าตัดยอดแล้ว (ไม่ใช่การรับเงินจริง) — ยอดรวมที่ลูกค้าค้างทั้งระบบไม่เปลี่ยน`,
    'ยืนยันการตัดยอด'
  );
  if (!ok) return;

  const btn = document.getElementById('staleGoBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังตัดยอด…'; }

  let done = 0, total = 0;
  const failed = [];
  for (const r of picked) {
    try {
      const amt = DB.settleStaleFoldedBalance(r, session.name, session.username);
      if (amt > 0.005) { done++; total += amt; }
      else failed.push(r.sourceNum);
    } catch (e) {
      failed.push(r.sourceNum);
      try {
        DB.logError('STALE-SETTLE-FAILED',
          `ตัดยอด ${r.sourceNum} → ${r.targetNum} ล้มเหลว: ${e && e.message ? e.message : e}`,
          { sourceNum: r.sourceNum, targetNum: r.targetNum, amount: r.settleAmount });
      } catch (e2) {}
    }
  }

  if (done) {
    DB.logActivity(session.userId, session.username, 'ตัดยอดเก่าที่ยกไปใบใหม่', {
      count: done, amount: total,
      invoices: picked.slice(0, 20).map(r => `${r.sourceNum}→${r.targetNum}`).join(', '),
    });
  }

  Utils.showAlert(
    failed.length
      ? `ตัดยอดสำเร็จ ${done} รายการ, ไม่สำเร็จ ${failed.length} รายการ (${failed.slice(0, 5).join(', ')})`
      : `ตัดยอดสำเร็จ ${done} รายการ รวม ${Utils.formatNumber(total)} บาท`,
    failed.length ? 'warning' : 'success'
  );
  scanStaleBalances();   // re-scan so the list reflects reality, not our assumption
}

// ─── Invoice-number server lookup ────────────────────────────────────────────
// For the case "the invoice isn't in the list and search can't find it, but importing it
// says it already exists on the server". Every path that PULLS invoices down (_pullAll,
// the real-time listener, loadArchive) filters on createdAt, so a doc with a missing or
// malformed date is invisible to all of them while still occupying the number; and with
// more than one device in play, a device holding a stale copy can re-upload records
// deleted here. Sync.invoiceNumberServerDetail() runs a date-unfiltered query and returns
// _by/_ts, which is what tells those two causes apart. See sync.js for the details.
let _invLookupDocs = [];
let _invLookupNum  = '';

async function lookupInvoiceNumber() {
  const num = (document.getElementById('invLookupNum').value || '').trim();
  const box = document.getElementById('invLookupResult');
  if (!num) { box.innerHTML = '<div class="alert alert-secondary p-2 mb-0 small">ใส่เลขที่ใบกำกับก่อน</div>'; return; }
  box.innerHTML = '<div class="text-muted small"><span class="spinner-border spinner-border-sm me-2"></span>กำลังถามเซิร์ฟเวอร์…</div>';

  let docs;
  try {
    docs = await Sync.invoiceNumberServerDetail(num);
  } catch (e) {
    box.innerHTML = `<div class="alert alert-danger p-2 mb-0 small">ค้นหาไม่สำเร็จ: ${esc(e && e.message ? e.message : e)}</div>`;
    return;
  }
  if (docs === null) {
    box.innerHTML = '<div class="alert alert-warning p-2 mb-0 small">ยังไม่ได้เชื่อมต่อเซิร์ฟเวอร์ — ตรวจสอบไม่ได้</div>';
    return;
  }
  _invLookupDocs = docs;
  _invLookupNum  = num;

  const localRecs = DB.getInvoices().filter(i => i.invoiceNumber === num);
  const localIds  = new Set(localRecs.map(r => r.id));
  const owners    = [...new Set(docs.map(d => d.rec.customerId).filter(Boolean))];
  const missing   = docs.filter(d => !localIds.has(d.id));
  // Local records the server doesn't have — the reverse problem (never pushed, or the
  // server copy was deleted elsewhere); worth naming rather than leaving invisible.
  const serverIds = new Set(docs.map(d => d.id));
  const localOnly = localRecs.filter(r => !serverIds.has(r.id));

  if (!docs.length && !localRecs.length) {
    box.innerHTML = `<div class="alert alert-secondary p-2 mb-0 small">
      <i class="bi bi-question-circle me-1"></i>ไม่พบเลขที่ <strong>${esc(num)}</strong> ทั้งบนเซิร์ฟเวอร์และในเครื่องนี้ — เลขนี้ว่าง</div>`;
    return;
  }

  // Which server doc is the CURRENT one per (customer, page) — same rule as
  // DB.getCurrentPagesByNumber/currentInvoiceRowMap: highest editCount wins. An edit
  // writes a new record and deletes the old; when that delete doesn't land both survive,
  // and only the stale one should be removed. Computed here from the SERVER's docs, not
  // local, because local may not even hold them.
  //
  // A TIE at the top editCount is NOT a stale edit page (v1.0.254). Two devices can issue
  // the same number — device A saves and PRINTS while its uploads are stuck, so nothing
  // reserves the number, then device B reserves it atomically and gets the same one. Both
  // records are editCount 0 for the same customer and page: neither is a previous version
  // of the other, they are two different invoices, and one of them is on paper in a
  // customer's hands. This used to label whichever the server returned second "เก่า/ซ้ำ"
  // and PRE-TICK it for deletion under a caption asserting it was a failed-delete edit
  // page. That is the same mistake the v1.0.246 sweep incident was about: deleting needs
  // proof, and an editCount tie is never proof. Ties are now shown unticked, for a human.
  const byGroup = new Map();
  for (const d of docs) {
    const key = (d.rec.customerId || '') + '|' + (d.rec.page || 1);
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(d);
  }
  const currentIds = new Set();   // sole holder of the top editCount — safe to keep
  const tiedIds    = new Set();   // several at the top — ambiguous, never pre-ticked
  for (const list of byGroup.values()) {
    const top = Math.max(...list.map(d => d.rec.editCount || 0));
    const atTop = list.filter(d => (d.rec.editCount || 0) === top);
    if (atTop.length === 1) currentIds.add(atTop[0].id);
    else atTop.forEach(d => tiedIds.add(d.id));
  }
  // Only docs strictly BELOW their group's top are provably superseded.
  const staleCount = docs.length - currentIds.size - tiedIds.size;

  const cls = (!docs.length) ? 'warning'
            : (missing.length || localOnly.length || owners.length > 1 || tiedIds.size) ? 'danger' : 'success';
  const verdict = !docs.length
    ? `เซิร์ฟเวอร์ไม่มีเลขนี้ แต่เครื่องนี้มี <strong>${localRecs.length}</strong> รายการ — ยังไม่ถูกอัปโหลด หรือถูกลบจากอีกเครื่อง`
    : `<strong>เซิร์ฟเวอร์มี ${docs.length} รายการ · เครื่องนี้มี ${localRecs.length}</strong>`
      + (owners.length > 1 ? ` — เลขนี้ยังชนกันอยู่บนเซิร์ฟเวอร์ (${owners.length} ลูกค้า)` : '')
      + (tiedIds.size ? ` — <strong>เลขซ้ำของลูกค้าเดียวกัน ${tiedIds.size} รายการ ยังตัดสินไม่ได้</strong>` : '')
      + (missing.length ? ` — เครื่องนี้ดึงลงมาไม่ได้ ${missing.length} รายการ` : '')
      + (localOnly.length ? ` — มีในเครื่องแต่ไม่มีบนเซิร์ฟเวอร์ ${localOnly.length} รายการ` : '');

  const rows = docs.map(d => {
    const c = DB.getCustomerById(d.rec.customerId);
    const inLocal = localIds.has(d.id);
    const isCurrent = currentIds.has(d.id);
    const isTied    = tiedIds.has(d.id);
    const dt = d.rec.createdAt ? String(d.rec.createdAt).slice(0, 10) : '<span class="text-danger">(ไม่มีวันที่)</span>';
    // Pre-tick ONLY rows proven superseded — never the current one, and never a tie,
    // which may be a second real invoice that was printed. Deleting is destructive, so
    // the default selection must be the safe one; the confirm lists exactly what goes.
    const bg = isCurrent ? '' : (isTied ? ' style="background:#fff3cd"' : ' style="background:#fdece9"');
    return `<tr${bg}>
      <td class="text-center"><input type="checkbox" class="inv-doc-chk form-check-input" data-id="${esc(d.id)}" ${(isCurrent || isTied) ? '' : 'checked'} onchange="updateInvDelBtn()"></td>
      <td>${esc(c ? c.name : (d.rec.customerId || '?'))}</td>
      <td>${d.rec.page || 1}</td>
      <td class="text-end">${Utils.formatNumber(parseFloat(d.rec.totalAmount) || 0)}</td>
      <td>${dt}</td>
      <td>${isCurrent
            ? '<span class="badge bg-success" style="font-size:9.5px">ปัจจุบัน</span>'
            : isTied
            ? `<span class="badge bg-warning text-dark" style="font-size:9.5px">ซ้ำ — ต้องตรวจสอบ</span> <span class="text-muted" style="font-size:10px">E${d.rec.editCount || 0}</span>`
            : `<span class="badge bg-danger" style="font-size:9.5px">เก่า/ซ้ำ</span> <span class="text-muted" style="font-size:10px">E${d.rec.editCount || 0}</span>`}</td>
      <td><code style="font-size:10.5px">${esc(d.by || '?')}</code></td>
      <td>${d.ts ? new Date(d.ts).toLocaleString('th-TH') : '-'}</td>
      <td class="text-center">${inLocal ? '<span class="text-success">&#10003;</span>' : '<span class="text-danger fw-bold">&#10007;</span>'}</td>
    </tr>`;
  }).join('');

  // A doc written by another device AFTER it went missing here is resurrection, not a
  // failed delete — and re-deleting from this device alone would just start a ping-pong.
  const otherDevices = [...new Set(docs.map(d => d.by).filter(b => b && b !== Sync._deviceId))];
  const note = (missing.length && otherDevices.length)
    ? `<div class="small mt-2 p-2 rounded" style="background:#fff3cd;color:#664d03;line-height:1.55">
         <i class="bi bi-info-circle me-1"></i>บางรายการถูกเขียนโดยเครื่องอื่น
         (<code style="font-size:10.5px">${esc(otherDevices.join(', '))}</code>) —
         ถ้าเขียนหลังจากที่ลบไปจากเครื่องนี้ แปลว่าอีกเครื่องอัปโหลดกลับขึ้นไป
         <strong>ต้องเปิดแอปบนเครื่องนั้นให้ซิงค์ก่อน</strong> มิฉะนั้นลบแล้วจะกลับมาอีก
       </div>` : '';

  box.innerHTML = `
    <div class="alert alert-${cls} p-2 mb-2 small"><i class="bi bi-hdd-network me-1"></i>${verdict}</div>
    ${docs.length ? `<div class="fw-semibold small mb-1">บนเซิร์ฟเวอร์</div>
    <div class="table-responsive">
      <table class="table table-sm table-bordered mb-0" style="font-size:11.5px">
        <thead class="table-light"><tr>
          <th style="width:30px"></th>
          <th>ลูกค้า</th><th>หน้า</th><th class="text-end">ยอด</th><th>วันที่</th><th>สถานะ</th>
          <th>เขียนโดยเครื่อง</th><th>เมื่อ</th><th class="text-center">ในเครื่องนี้</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${staleCount ? `<div class="small mt-2 p-2 rounded" style="background:#fdece9;color:#842029;line-height:1.55">
      <i class="bi bi-clock-history me-1"></i>แถวสีแดงอ่อน = หน้าเก่าที่ค้างอยู่ (แก้ไขแล้วแต่ลบไม่สำเร็จ) —
      ติ๊กไว้ให้แล้ว ${staleCount} รายการ ส่วนแถว “ปัจจุบัน” ไม่ติ๊กไว้ ตรวจยอดให้แน่ใจก่อนลบ</div>` : ''}
    ${tiedIds.size ? `<div class="small mt-2 p-2 rounded" style="background:#fff3cd;color:#664d03;line-height:1.55">
      <i class="bi bi-exclamation-triangle me-1"></i><strong>แถวสีเหลือง ${tiedIds.size} รายการ = เลขซ้ำของลูกค้าเดียวกัน
      ที่ยังตัดสินไม่ได้</strong> — แก้ไขเท่ากัน (E เท่ากัน) จึงไม่ใช่ “หน้าเก่าที่ลบไม่สำเร็จ”
      แต่เป็นคนละใบที่ได้เลขเดียวกัน เกิดเมื่อเครื่องหนึ่งบันทึกและพิมพ์ไปแล้วขณะที่อัปโหลดค้าง
      อีกเครื่องจึงได้เลขเดิมไป <strong>ไม่ติ๊กไว้ให้ และห้ามลบจนกว่าจะรู้ว่าใบไหนพิมพ์ให้ลูกค้าไปแล้ว</strong>
      — ดูคอลัมน์ “เขียนโดยเครื่อง” และ “เมื่อ” เพื่อแยก แล้วใช้ปุ่มเปลี่ยนเลขที่ในหน้ารายการใบกำกับ
      กับใบที่ <em>ยังไม่ได้</em> พิมพ์</div>` : ''}` : ''}
    ${localOnly.length ? `<div class="small mt-2 p-2 rounded" style="background:#fdece9;color:#842029;line-height:1.55">
      <i class="bi bi-exclamation-triangle me-1"></i>มีในเครื่องนี้แต่ไม่มีบนเซิร์ฟเวอร์ ${localOnly.length} รายการ
      (${esc(localOnly.map(r => (DB.getCustomerById(r.customerId)||{}).name || r.customerId || '?').join(', '))})
      — จะถูกอัปโหลดเองเมื่อบันทึกครั้งถัดไป</div>` : ''}
    ${note}
    <div class="d-flex gap-2 mt-3 flex-wrap">
      ${missing.length ? `<button class="btn btn-success btn-sm" onclick="pullInvoiceNumberDown()">
        <i class="bi bi-download me-1"></i>ดึงลงเครื่องนี้ (${missing.length})</button>` : ''}
      ${docs.length ? `<button class="btn btn-outline-danger btn-sm" id="invDelBtn" onclick="deleteInvoiceNumberOnServer()">
        <i class="bi bi-trash me-1"></i>ลบที่เลือกออกจากเซิร์ฟเวอร์ (<span id="invDelCount"></span>)…</button>` : ''}
    </div>
    ${missing.length ? '<div class="text-muted mt-2" style="font-size:11px">ปุ่ม “ดึงลงเครื่องนี้” เขียนลงเครื่องอย่างเดียว ไม่แตะเซิร์ฟเวอร์ — ปลอดภัยเสมอ</div>' : ''}`;
  updateInvDelBtn();   // seed the delete button's count from the pre-ticked stale rows
}

async function pullInvoiceNumberDown() {
  try {
    const r = await Sync.pullInvoiceNumberToLocal(_invLookupNum);
    Utils.showAlert(r.added
      ? `ดึงลงเครื่องนี้แล้ว ${r.added} รายการ — ดูได้ที่หน้าใบกำกับสินค้า`
      : 'ไม่มีรายการใหม่ที่ต้องดึง', r.added ? 'success' : 'info');
    DB.logActivity(session.userId, session.username, 'ดึงใบกำกับจากเซิร์ฟเวอร์', {
      invoiceNumber: _invLookupNum, count: r.added });
    lookupInvoiceNumber();
  } catch (e) {
    Utils.showAlert('ดึงไม่สำเร็จ: ' + (e && e.message ? e.message : e), 'danger');
  }
}

function updateInvDelBtn() {
  const checked = [...document.querySelectorAll('.inv-doc-chk:checked')];
  const btn = document.getElementById('invDelBtn');
  const cnt = document.getElementById('invDelCount');
  if (!btn || !cnt) return;
  cnt.textContent = checked.length;
  btn.disabled = checked.length === 0;
}

async function deleteInvoiceNumberOnServer() {
  const ids = [...document.querySelectorAll('.inv-doc-chk:checked')].map(el => el.dataset.id);
  if (!ids.length) return;
  // Deleting EVERY doc for the number removes the invoice outright — legitimate for a pure
  // ghost, but not what "clean up the stale page" means, so it gets its own warning.
  const all = ids.length === _invLookupDocs.length;
  const lines = _invLookupDocs.filter(d => ids.includes(d.id)).map(d => {
    const c = DB.getCustomerById(d.rec.customerId);
    return `• ${(c ? c.name : d.rec.customerId || '?')} — ฿${Utils.formatNumber(parseFloat(d.rec.totalAmount) || 0)}`;
  }).join('\n');
  // Utils.confirm, not window.confirm — see CLAUDE.md (Tauri returns a Promise, always truthy).
  const ok = await Utils.confirm(
    `ลบ ${ids.length} รายการของใบกำกับ ${_invLookupNum} ออกจากเซิร์ฟเวอร์?\n\n${lines}\n\n` +
    (all ? `⚠️ นี่คือทุกรายการของเลขนี้ — ใบกำกับจะหายไปทั้งใบ\n\n` : '') +
    `ถ้ามีเครื่องอื่นที่ยังเก็บสำเนาเก่าไว้ รายการอาจถูกอัปโหลดกลับขึ้นไปอีก`,
    'ยืนยันการลบจากเซิร์ฟเวอร์');
  if (!ok) return;
  try {
    const n = await Sync.deleteInvoiceDocsFromServer(ids);
    DB.logActivity(session.userId, session.username, 'ลบใบกำกับออกจากเซิร์ฟเวอร์', {
      invoiceNumber: _invLookupNum, count: n });
    Utils.showAlert(`ลบออกจากเซิร์ฟเวอร์แล้ว ${n} รายการ`, 'success');
    lookupInvoiceNumber();
  } catch (e) {
    try {
      DB.logError('SERVER-DELETE-FAILED',
        `ลบ ${_invLookupNum} ออกจากเซิร์ฟเวอร์ล้มเหลว: ${e && e.message ? e.message : e}`,
        { invoiceNumber: _invLookupNum, ids });
    } catch (e2) {}
    Utils.showAlert('ลบไม่สำเร็จ: ' + (e && e.message ? e.message : e), 'danger');
  }
}

// ─── Device identity ─────────────────────────────────────────────────────────
// Sync stamps _by (device id) and _byName on every record a machine writes; that is how
// you tell afterwards WHICH machine produced something. It only works if the id is unique
// per machine — and it wasn't: DB._set mirrors every key it is given to the Local Folder
// Sync folder, wt_device_id included, so a folder shared between machines (or a restore
// from one onto another) handed them all the same identity. Observed in production: three
// users across several devices all writing as dev_kb2b12k711mmqg47oj7 / "ASUS".
// local-folder-sync.js now excludes the identity keys, which stops it recurring; this card
// reports the current state and repairs machines that already collided.
function renderDeviceIdentity() {
  const idEl = document.getElementById('devIdText');
  if (!idEl) return;
  const id = (window.Sync && Sync._deviceId) || '';
  idEl.textContent = id || '(ยังไม่พร้อม)';

  // How much this machine claims to have written recently — a rough sanity figure, and the
  // input to the collision check below.
  const since = Date.now() - 7 * 24 * 3600 * 1000;
  let mine = 0, users = new Set();
  try {
    for (const inv of DB.getInvoices()) {
      if (!inv.createdAt || new Date(inv.createdAt).getTime() < since) continue;
      if (inv.createdDevice && inv.createdDevice !== id) continue;
      mine++;
      if (inv.createdByUser) users.add(inv.createdByUser);
    }
  } catch (e) {}
  const cntEl = document.getElementById('devWriteCount');
  if (cntEl) cntEl.textContent = mine ? `· ${mine} ใบกำกับใน 7 วันล่าสุด` : '';

  // Collision heuristic: records this device is credited with, created by users who are not
  // the person sitting here. One shared PC with several logins is legitimate, so this is
  // phrased as "check", not "fault" — the reliable signal is createdDevice, which only
  // newly-created records carry.
  const warn = document.getElementById('devCollisionWarn');
  if (!warn) return;
  const me = (session && session.username) || '';
  const others = [...users].filter(u => u && u !== me);
  if (others.length) {
    warn.style.display = '';
    warn.innerHTML = `<div class="alert alert-warning py-2 px-2 mb-0 small" style="line-height:1.6">
      <i class="bi bi-exclamation-triangle me-1"></i>
      <strong>เครื่องนี้ถูกบันทึกว่าเป็นผู้เขียนข้อมูลของผู้ใช้: ${[...others].map(esc).join(', ')}</strong><br>
      ถ้าเป็นเครื่องที่ใช้ร่วมกันหลายคน ถือว่าปกติ — แต่ถ้าคนเหล่านี้ใช้คนละเครื่อง
      แปลว่ารหัสเครื่องถูกคัดลอกข้ามเครื่อง (ผ่านโฟลเดอร์สำรองข้อมูลที่ใช้ร่วมกัน)
      ทำให้แยกไม่ออกว่าข้อมูลมาจากเครื่องไหน<br>
      วิธีแก้: กด “สร้างรหัสใหม่” <u>ทีละเครื่อง</u> แล้วตั้งชื่อเครื่องให้ต่างกัน
    </div>`;
  } else {
    warn.style.display = 'none';
    warn.innerHTML = '';
  }
}

async function regenerateDeviceId() {
  const cur = (window.Sync && Sync._deviceId) || '(ไม่ทราบ)';
  // Utils.confirm, not window.confirm — in Tauri the native one returns a Promise (truthy).
  const ok = await Utils.confirm(
    `สร้างรหัสประจำเครื่องใหม่?\n\nรหัสเดิม: ${cur}\n\n` +
    `• ข้อมูลที่มีอยู่ไม่เปลี่ยนแปลง\n` +
    `• ข้อมูลที่บันทึกหลังจากนี้จะระบุว่ามาจากเครื่องนี้อย่างถูกต้อง\n` +
    `• ทำทีละเครื่อง แล้วตั้งชื่อเครื่องให้ต่างกัน มิฉะนั้นจะยังแยกไม่ออก`,
    'สร้างรหัสเครื่องใหม่');
  if (!ok) return;
  const fresh = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  try {
    DB._set('wt_device_id', fresh);
    // IDB/localStorage copies exist on the web path — clear them so the new id is the one
    // that survives, rather than an old copy winning on next start (see sync.js).
    try { localStorage.setItem('wt_device_id', fresh); } catch (e) {}
    try { if (typeof IDB !== 'undefined' && IDB.set) await IDB.set('wt_device_id', fresh); } catch (e) {}
    if (window.Sync) Sync._deviceId = fresh;
    DB.logActivity(session.userId, session.username, 'สร้างรหัสประจำเครื่องใหม่', { from: cur, to: fresh });
    Utils.showAlert(`สร้างรหัสใหม่แล้ว: <code>${esc(fresh)}</code> — อย่าลืมตั้งชื่อเครื่องให้ต่างจากเครื่องอื่น`, 'success');
    renderDeviceIdentity();
  } catch (e) {
    try { DB.logError('DEVICE-ID-REGEN-FAILED', `สร้างรหัสเครื่องใหม่ล้มเหลว: ${(e && e.message) || e}`, { from: cur }); } catch (e2) {}
    Utils.showAlert('ไม่สำเร็จ: ' + ((e && e.message) || e), 'danger');
  }
}

window.addEventListener('DOMContentLoaded', () => { try { renderDeviceIdentity(); } catch (e) {} });
window.addEventListener('sync:ready', () => { try { renderDeviceIdentity(); } catch (e) {} });

// ── Customer/pricing recovery (v1.0.239) ────────────────────────────────────
// On 23 Sep 2026 a device came up with a seeded local (1 customer, 7 price rules),
// and the unguarded "delete = on the server, absent locally" diff in the per-record
// sync modules wiped customers_v2 and pricing_byproduct for everyone. The guard is
// Sync.massDeleteBlocked (v1.0.239); this card puts the data back.
//
// Source = the desktop restore point DB.buildBackupPayload() writes to the data
// folder on a clean close (_restore_on_close.json), or a file the admin picks — the
// close handler OVERWRITES that file, so a picked copy must always be possible.
// Only wt_customers and wt_pricing are written. Invoices, payments, products and
// users are never touched.

const _CP_KEY = r => [r.customerId || '', r.productId || '', r.shippingMethod || ''].join('|');

// Pure, so test-customer-price-restore.js can drive it without a browser.
function _cpBuildPlan(rp, history, curCustomers, curPricing) {
  if (!rp || !Array.isArray(rp.customers) || !Array.isArray(rp.pricing)) {
    throw new Error('ไฟล์กู้คืนไม่ถูกต้อง (ไม่มีลูกค้า/ราคา)');
  }
  const cutoff = rp.exportDate || '';

  // Customers: the restore point wholesale, plus any CURRENT customer it predates
  // (added after the restore point and somehow still here) so nothing is dropped.
  const custById = new Map(rp.customers.filter(c => c && c.id).map(c => [c.id, c]));
  let custKept = 0;
  for (const c of (curCustomers || [])) {
    if (c && c.id && !custById.has(c.id)) { custById.set(c.id, c); custKept++; }
  }
  const customers = [...custById.values()];

  // Pricing: the restore point, then replay every price change recorded after the
  // restore point so edits made between then and the wipe survive.
  const rules = new Map(rp.pricing.filter(r => r && r.id).map(r => [_CP_KEY(r), { ...r }]));
  const restored = rules.size;
  const after = (history || [])
    .filter(h => h && h.changedAt && h.changedAt > cutoff)
    .sort((a, b) => String(a.changedAt).localeCompare(String(b.changedAt)));
  let replayUpd = 0, replayAdd = 0;
  for (const h of after) {
    const k = _CP_KEY(h), ex = rules.get(k);
    if (ex) {
      ex.price = h.price; ex.tierPrice = h.tierPrice;
      ex.tierQty = h.tierQty; ex.tierBasis = h.tierBasis;
      replayUpd++;
    } else {
      rules.set(k, {
        id: h.id, customerId: h.customerId, productId: h.productId,
        shippingMethod: h.shippingMethod, price: h.price,
        tierPrice: h.tierPrice, tierQty: h.tierQty, tierBasis: h.tierBasis,
      });
      replayAdd++;
    }
  }
  // Anything currently on this device that the replay did not cover is kept too.
  let priceKept = 0;
  for (const r of (curPricing || [])) {
    if (r && r.id && !rules.has(_CP_KEY(r))) { rules.set(_CP_KEY(r), r); priceKept++; }
  }
  const pricing = [...rules.values()];

  return {
    customers, pricing,
    stats: {
      cutoff, restored,
      custFrom: (curCustomers || []).length, custTo: customers.length, custKept,
      priceFrom: (curPricing || []).length, priceTo: pricing.length,
      replayed: after.length, replayUpd, replayAdd, priceKept,
      std: pricing.filter(r => r && !r.customerId).length,
    },
  };
}

let _cpPlan = null;

// v1.0.244: the close handler now writes one restore point PER DAY
// (_restore_on_close-YYYY-MM-DD.json). Pick the NEWEST that actually parses, falling
// back through older days and finally to the legacy single-slot name — a half-written
// file from an interrupted close must not hide a good one from the day before.
// Exported for test-rotating-restore-point.js.
function _cpPickNewestRestoreFile(names) {
  return (names || [])
    .filter(n => /^_restore_on_close(-\d{4}-\d{2}-\d{2})?\.json$/.test(n))
    .sort((a, b) => {
      const da = (a.match(/(\d{4}-\d{2}-\d{2})/) || ['', ''])[1];
      const db = (b.match(/(\d{4}-\d{2}-\d{2})/) || ['', ''])[1];
      // Newest date first. The undated legacy name yields '' here, which sorts after
      // every real date, so it is always tried LAST without a special case.
      return db.localeCompare(da);
    });
}

async function _cpReadRestorePoint() {
  if (!window.IS_TAURI || !window.__TAURI__ || !window.__TAURI__.fs) return null;
  const t = (typeof DB !== 'undefined') && DB._tauri;
  if (!t || !t.dataDir) return null;
  let names = [];
  try {
    const entries = await window.__TAURI__.fs.readDir(t.dataDir);
    names = (entries || []).map(e => (e && e.name) || '').filter(Boolean);
  } catch (e) { names = []; }
  if (!names.length) names = ['_restore_on_close.json'];
  for (const name of _cpPickNewestRestoreFile(names)) {
    try {
      const p = await window.__TAURI__.path.join(t.dataDir, name);
      const v = JSON.parse(await window.__TAURI__.fs.readTextFile(p));
      if (v && Array.isArray(v.customers) && Array.isArray(v.pricing)) return v;
    } catch (e) { /* unreadable or half-written — try the next oldest */ }
  }
  return null;
}

async function renderCustPriceRestore() {
  const card = document.getElementById('custPriceRestoreCard');
  const body = document.getElementById('custPriceRestoreBody');
  if (!card || !body) return;
  if (typeof Auth === 'undefined' || !Auth.isAdmin || !Auth.isAdmin()) return;
  card.style.display = '';

  const rp = await _cpReadRestorePoint();
  if (!rp) { _cpPaintPicker(body, 'ไม่พบจุดกู้คืนในเครื่องนี้'); return; }
  try {
    _cpPlan = _cpBuildPlan(rp, DB.getPriceHistory(), DB.getCustomers(), DB.getPricing());
  } catch (e) { _cpPaintPicker(body, e.message || String(e)); return; }
  _cpPaintPlan(body);
}

function _cpPaintPicker(body, why) {
  body.innerHTML =
    '<div class="small mb-2">' + esc(why) + ' — เลือกไฟล์สำรอง (.json) ที่มีลูกค้าและราคาแทนได้</div>' +
    '<input type="file" accept=".json,application/json" class="form-control form-control-sm" ' +
    'onchange="_cpPickFile(this)">';
}

function _cpPickFile(input) {
  const f = input && input.files && input.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    const body = document.getElementById('custPriceRestoreBody');
    try {
      _cpPlan = _cpBuildPlan(JSON.parse(rd.result), DB.getPriceHistory(), DB.getCustomers(), DB.getPricing());
      _cpPaintPlan(body);
    } catch (e) { _cpPaintPicker(body, 'อ่านไฟล์ไม่ได้: ' + (e.message || e)); }
  };
  rd.readAsText(f);
}

function _cpPaintPlan(body) {
  const s = _cpPlan.stats;
  const n = x => Number(x || 0).toLocaleString('th-TH');
  const when = s.cutoff ? Utils.formatDateTH(s.cutoff.slice(0, 10)) : '—';
  body.innerHTML =
    '<div class="text-muted small mb-3">ข้อมูลลูกค้าและราคาถูกลบออกจากเซิร์ฟเวอร์ ' +
      'เครื่องนี้มีจุดกู้คืนวันที่ ' + esc(when) + ' อยู่</div>' +
    '<div class="row g-2 mb-3">' +
      '<div class="col-6"><div class="border rounded p-2">' +
        '<div class="text-muted small">ลูกค้า</div>' +
        '<div class="fs-4 fw-semibold text-danger">' + n(s.custFrom) + ' <span class="fs-6 text-muted">→</span> ' + n(s.custTo) + '</div>' +
      '</div></div>' +
      '<div class="col-6"><div class="border rounded p-2">' +
        '<div class="text-muted small">ราคาสินค้า</div>' +
        '<div class="fs-4 fw-semibold text-danger">' + n(s.priceFrom) + ' <span class="fs-6 text-muted">→</span> ' + n(s.priceTo) + '</div>' +
      '</div></div>' +
    '</div>' +
    '<table class="table table-sm small mb-3"><tbody>' +
      '<tr><td class="text-muted">จุดกู้คืน</td><td class="text-end">' + esc(when) + ' — ' + n(s.restored) + ' ราคา</td></tr>' +
      '<tr><td class="text-muted">ราคาที่แก้หลังจากนั้น</td><td class="text-end">' + n(s.replayed) + ' รายการ (แก้ ' + n(s.replayUpd) + ' / เพิ่ม ' + n(s.replayAdd) + ')</td></tr>' +
      '<tr><td class="text-muted">ราคากลาง (ทุกลูกค้า)</td><td class="text-end">' + n(s.std) + ' รายการ</td></tr>' +
      '<tr><td class="text-muted">ใบกำกับ / การชำระ / สินค้า / ผู้ใช้</td><td class="text-end">ไม่แตะต้อง</td></tr>' +
    '</tbody></table>' +
    '<div class="alert alert-warning small py-2">ให้ทุกเครื่องอัปเดตเป็น v' + (typeof APP_VERSION !== 'undefined' ? APP_VERSION.version : '1.0.239') +
      ' ก่อน แล้วค่อยกดปุ่มนี้ ไม่เช่นนั้นเครื่องที่ยังค้างอยู่อาจลบซ้ำอีก</div>' +
    '<button class="btn btn-danger btn-sm" id="cpRestoreBtn" onclick="runCustPriceRestore()">' +
      '<i class="bi bi-database-fill-up me-1"></i>กู้คืน ' + n(s.custTo) + ' ลูกค้า และ ' + n(s.priceTo) + ' ราคา</button>';
}

async function runCustPriceRestore() {
  if (!_cpPlan) return;
  if (typeof Auth === 'undefined' || !Auth.isAdmin || !Auth.isAdmin()) {
    Utils.showAlert('ต้องเป็นผู้ดูแลระบบ', 'danger'); return;
  }
  const s = _cpPlan.stats;
  const ok = await Utils.confirm(
    'กู้คืน ' + s.custTo + ' ลูกค้า และ ' + s.priceTo + ' ราคาสินค้า\n\n' +
    'ข้อมูลนี้จะถูกเขียนทับทั้งรายการลูกค้าและราคาในเครื่อง แล้วอัปโหลดขึ้นเซิร์ฟเวอร์\n' +
    'ใบกำกับ การชำระเงิน สินค้า และผู้ใช้ ไม่ถูกแตะต้อง', 'ยืนยันการกู้คืน');
  if (!ok) return;

  const btn = document.getElementById('cpRestoreBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>กำลังกู้คืน...'; }
  try {
    DB.saveCustomers(_cpPlan.customers);
    DB.savePricing(_cpPlan.pricing);
    const u = Auth.session();
    DB.logActivity(u.userId || u.id || '', u.username || '', 'กู้คืนลูกค้าและราคา', {
      customers: s.custTo, pricing: s.priceTo, from: s.cutoff, replayed: s.replayed,
    });
    if (typeof DB.waitForHddWrites === 'function') await DB.waitForHddWrites(15000);
    try { if (window.Sync && Sync.flushNow) await Sync.flushNow(); } catch (e) {}
    Utils.showAlert('กู้คืนแล้ว — ' + s.custTo + ' ลูกค้า, ' + s.priceTo + ' ราคา', 'success');
    renderCustPriceRestore();
  } catch (e) {
    if (typeof DB.logError === 'function') DB.logError('CUST-PRICE-RESTORE-FAIL', String(e && e.message || e));
    Utils.showAlert('กู้คืนไม่สำเร็จ: ' + (e && e.message || e), 'danger');
    if (btn) { btn.disabled = false; btn.textContent = 'ลองอีกครั้ง'; }
  }
}

window.addEventListener('DOMContentLoaded', () => { try { renderCustPriceRestore(); } catch (e) {} });

/* ─── Settings tabs (v1.0.249) ──────────────────────────────────────────────
   23 cards used to sit in one ~1,000-line scroll. settings.html now groups them
   into six tab panes; the cards themselves are unchanged. Every permission gate
   in this file works by writing `el.style.display`, and those gates live in
   several independent async functions (initZipSections, renderCustPriceRestore,
   renderLocalFolderCard, …). So instead of calling _tabsRefresh() after each one
   — and after every future gate someone adds — we watch for the attribute writes
   the gates make. That keeps the permission rules in exactly one place.         */
const _TAB_KEY = 'wt_settings_tab';

function _tabShow(id) {
  const btn = document.getElementById('tabBtn-' + id);
  if (!btn) return;
  if (window.bootstrap && bootstrap.Tab) bootstrap.Tab.getOrCreateInstance(btn).show();
  else btn.click();
}

// Visible = not hidden by a gate. Only the card's own inline display matters:
// cards are direct children of their pane, and a pane being inactive must NOT
// count as hidden (otherwise every tab but the open one would report zero).
function _tabCardVisible(card) {
  return card.style.display !== 'none' && !card.classList.contains('d-none');
}

function _tabsRefresh() {
  const content = document.getElementById('settingsTabContent');
  if (!content) return;
  let firstLive = null, activeLive = false;
  content.querySelectorAll('[data-pane]').forEach(pane => {
    const id = pane.dataset.pane;
    const n = Array.from(pane.children)
      .filter(c => c.classList.contains('card') && _tabCardVisible(c)).length;
    const li    = document.querySelector('#settingsTabs [data-tab="' + id + '"]');
    const badge = document.querySelector('#settingsTabs [data-tab-count="' + id + '"]');
    if (badge) badge.textContent = n;
    // 17 of the 23 cards are admin-only and 6 more are permission-gated, so a
    // whole tab can legitimately be empty for a given user — hide it rather than
    // offering a tab that opens onto nothing.
    if (li) li.style.display = n ? '' : 'none';
    if (!n) return;
    if (!firstLive) firstLive = id;
    if (pane.classList.contains('active')) activeLive = true;
  });
  // The default (or remembered) tab can be one this user sees nothing in.
  if (!activeLive && firstLive) _tabShow(firstLive);
}

function _tabsInit() {
  const content = document.getElementById('settingsTabContent');
  if (!content) return;

  document.querySelectorAll('#settingsTabs button[data-bs-target]').forEach(btn => {
    btn.addEventListener('shown.bs.tab', () => {
      try { sessionStorage.setItem(_TAB_KEY, btn.dataset.bsTarget.replace('#tab-', '')); } catch (e) {}
    });
  });

  let last = '';
  try { last = sessionStorage.getItem(_TAB_KEY) || ''; } catch (e) {}
  if (last && document.getElementById('tabBtn-' + last)) _tabShow(last);

  // Debounced: initZipSections alone writes a dozen display values. The nav <ul>
  // is outside #settingsTabContent, so _tabsRefresh's own writes to the tab
  // items cannot re-trigger this observer.
  let t = null;
  new MutationObserver(() => {
    clearTimeout(t);
    t = setTimeout(_tabsRefresh, 50);
  }).observe(content, { attributes: true, attributeFilter: ['style', 'class'], subtree: true });

  _tabsRefresh();
}

window.addEventListener('DOMContentLoaded', () => { try { _tabsInit(); } catch (e) {} });

/* ─── Collided invoice-number scan (v1.0.255) ───────────────────────────────
   lookupInvoiceNumber() asks the server about ONE number you already suspect, which
   only helps if something made you suspect it. A CROSS-customer collision at least
   shows its own row on the invoice list; a SAME-customer one is invisible everywhere,
   because getCurrentPagesByNumber collapses (customerId|page) to the top editCount and
   a tie keeps first-seen — so the other invoice is never displayed, printed or summed.

   Runs automatically: a collision should find the user, not wait to be looked for.
   That is affordable because DB.findCollidedInvoiceNumbers reads the records already
   in memory — zero Firestore reads.                                                  */
function _dupNumAllowed() {
  return typeof Auth !== 'undefined' && Auth.isAdmin && (Auth.isAdmin() || Auth.can('invoice_edit'));
}

function renderDupNumbers() {
  const card = document.getElementById('dupNumCard');
  const box  = document.getElementById('dupNumResult');
  if (!card || !box || !_dupNumAllowed()) return;
  card.style.display = '';

  const all  = DB.getInvoices();
  const hits = DB.findCollidedInvoiceNumbers(all);
  // State the window rather than implying the scan covers all history: only the last
  // ARCHIVE_MONTHS are pulled into memory. Settings → สถานะข้อมูล is the full-server path.
  const dates = all.map(i => (i.createdAt || '').slice(0, 10)).filter(Boolean).sort();
  const span = dates.length
    ? ` (${Utils.formatDateTH(dates[0])} – ${Utils.formatDateTH(dates[dates.length - 1])})`
    : '';
  const scope = `ตรวจ ${all.length} ใบกำกับ${span}`;

  if (!hits.length) {
    box.innerHTML = `
      <div class="alert alert-success p-2 mb-0 small">
        <i class="bi bi-check-circle me-1"></i>ไม่พบเลขที่ซ้ำ — ${scope}
      </div>
      <div class="text-muted mt-2" style="font-size:11.5px;line-height:1.7">
        ตรวจเฉพาะใบกำกับที่โหลดไว้ในเครื่อง (ย้อนหลัง ${(window.Sync && Sync.ARCHIVE_MONTHS) || 6} เดือน) —
        เก่ากว่านั้นต้องใช้ “สถานะข้อมูล” ซึ่งอ่านจากเซิร์ฟเวอร์
      </div>`;
    return;
  }

  const KIND = {
    tie:   ['bg-warning text-dark', 'ลูกค้าเดียวกัน · ตัดสินไม่ได้'],
    cross: ['bg-danger',            'คนละลูกค้าใช้เลขเดียวกัน'],
    both:  ['bg-danger',            'ซ้ำทั้งสองแบบ'],
  };

  box.innerHTML = `
    <div class="alert alert-danger p-2 mb-3 small">
      <i class="bi bi-exclamation-triangle me-1"></i>พบ <strong>${hits.length}</strong> เลขที่ซ้ำ — ${scope}
    </div>
    ${hits.map(h => {
      const [cls, label] = KIND[h.kind] || KIND.tie;
      const rows = h.detail.map(d => {
        const c = DB.getCustomerById(d.customerId);
        return `<tr>
          <td>${esc(c ? c.name : (d.customerId || '?'))}</td>
          <td class="text-end">${Utils.formatNumber(d.totalAmount)}</td>
          <td class="text-center">${d.printCount > 0
            ? `<span class="badge bg-danger" style="font-size:9.5px">พิมพ์แล้ว ${d.printCount}</span>`
            : '<span class="text-muted" style="font-size:11px">ยังไม่พิมพ์</span>'}</td>
          <td style="font-size:11.5px">${d.createdAt ? Utils.formatDateTH(d.createdAt) : '-'}</td>
          <td><code style="font-size:10.5px">${esc(d.by || '-')}</code></td>
          <td class="text-center" style="font-size:11.5px">E${d.editCount}</td>
        </tr>`;
      }).join('');
      // printCount decides which copy keeps the number — the printed one is already in a
      // customer's hands. Never "whichever reached the server first".
      const advice = h.printed === 0
        ? 'ยังไม่มีใบไหนถูกพิมพ์ — เปลี่ยนเลขที่ใบไหนก็ได้'
        : h.printed === 1
        ? 'ใบที่ <strong>พิมพ์ให้ลูกค้าไปแล้ว</strong> ต้องคงเลขเดิมไว้ — เปลี่ยนเลขที่ใบที่ยังไม่พิมพ์แทน'
        : `<strong>พิมพ์ไปแล้วทั้ง ${h.printed} ใบ</strong> — ต้องตัดสินใจเองว่าจะแก้ใบไหน และแจ้งลูกค้าด้วย`;
      return `
        <div class="border rounded mb-3">
          <div class="px-2 py-2 d-flex align-items-center gap-2 flex-wrap" style="background:#f8f9fa">
            <strong>${esc(h.invoiceNumber)}</strong>
            <span class="badge ${cls}" style="font-size:9.5px">${label}</span>
            <span class="text-muted" style="font-size:11.5px">${h.records} ใบ · พิมพ์ไปแล้ว ${h.printed} ใบ</span>
          </div>
          <div class="table-responsive">
            <table class="table table-sm mb-0" style="font-size:11.5px">
              <thead class="table-light"><tr>
                <th>ลูกค้า</th><th class="text-end">ยอด</th><th class="text-center">สถานะพิมพ์</th>
                <th>วันที่</th><th>เครื่อง</th><th class="text-center">แก้</th>
              </tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
          <div class="px-2 py-2 small" style="background:#fff3cd;color:#664d03;line-height:1.7">${advice}</div>
          <div class="px-2 py-2 d-flex gap-2 flex-wrap">
            <button class="btn btn-sm btn-outline-primary" onclick="_dupNumLookup('${esc(h.invoiceNumber)}')">
              <i class="bi bi-hdd-network me-1"></i>ดูบนเซิร์ฟเวอร์
            </button>
            <a class="btn btn-sm btn-outline-secondary" target="_blank"
               href="invoices.html?num=${encodeURIComponent(h.invoiceNumber)}">
              <i class="bi bi-list-ul me-1"></i>เปิดในรายการใบกำกับ
            </a>
          </div>
        </div>`;
    }).join('')}`;
}

// Hands the number to the card above, which is the one that actually asks the server.
function _dupNumLookup(num) {
  const input = document.getElementById('invLookupNum');
  const card  = document.getElementById('invLookupCard');
  if (!input || !card) return;
  card.style.display = '';
  input.value = num;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  lookupInvoiceNumber();
}

// Invoices arrive from the Firestore listener AFTER DB.ready resolves, so a scan that
// only ran on DOMContentLoaded would report "ไม่พบ" against an empty local cache and
// never correct itself. Re-run when sync delivers. See the sync:updated note in CLAUDE.md.
let _dupNumT = null;
function _dupNumScheduleRescan() {
  clearTimeout(_dupNumT);
  _dupNumT = setTimeout(() => { try { renderDupNumbers(); } catch (e) {} }, 400);
}
window.addEventListener('DOMContentLoaded', () => {
  try { renderDupNumbers(); } catch (e) {}
  if (DB.ready && typeof DB.ready.then === 'function') DB.ready.then(_dupNumScheduleRescan).catch(() => {});
});
window.addEventListener('sync:pulled', _dupNumScheduleRescan);
window.addEventListener('sync:updated', e => {
  const k = e && e.detail && e.detail.key;
  if (!k || k === 'wt_invoices') _dupNumScheduleRescan();
});

/* ─── Recover images the server is missing (v1.0.257) ───────────────────────
   Images.store writes the local IDB copy first and pushes to Firestore BEST-EFFORT.
   When that push fails — offline, quota, or a device that is online but cannot write —
   the "img:<id>" ref still lands in the record and syncs to every device, while the
   image exists only in the uploading device's IndexedDB. Nothing ever retried it.
   Found live: 12 signed invoices (210969-001 … 240969-002) whose image docs are absent
   from Firestore, all minted in a 3-minute window on 25 Sep 2026.

   Order matters for cost. Every ref is checked against LOCAL IndexedDB first (free);
   only the ones this device actually holds are then checked against Firestore. On a
   device holding few images that is a handful of reads instead of one per ref.        */
let _imgRecFound = [];

function _imgRecRefs() {
  const out = [];
  const add = (ref, label) => {
    if (window.Images && Images.isRef(ref)) out.push({ ref, label });
  };
  DB.getInvoices().forEach(i => add(i.signedImage, 'ใบกำกับเซ็น ' + i.invoiceNumber));
  DB.getPayments().forEach(p => {
    add(p.transferImage, 'สลิปโอน ' + p.invoiceNumber);
    add(p.chequeImage,   'รูปเช็ค ' + p.invoiceNumber);
    add(p.signedImage,   'ใบกำกับเซ็น ' + p.invoiceNumber);
    (p.imageHistory || []).forEach(h => add(h.image, 'ประวัติรูป ' + p.invoiceNumber));
  });
  // One ref can be shared by several records (a multi-invoice payment reuses one
  // upload), so collapse to distinct refs and keep the labels for the report.
  const byRef = new Map();
  out.forEach(x => {
    if (!byRef.has(x.ref)) byRef.set(x.ref, { ref: x.ref, labels: [] });
    byRef.get(x.ref).labels.push(x.label);
  });
  return [...byRef.values()];
}

async function scanMissingImages() {
  const box = document.getElementById('imgRecResult');
  const btn = document.getElementById('imgRecScanBtn');
  const up  = document.getElementById('imgRecUpBtn');
  if (!box) return;
  if (typeof Images === 'undefined' || !Images.hasLocal) {
    box.innerHTML = '<div class="alert alert-warning p-2 mb-0 small">image-store.js ยังไม่โหลด</div>'; return;
  }
  btn.disabled = true; up.classList.add('d-none'); _imgRecFound = [];
  const all = _imgRecRefs();
  box.innerHTML = `<div class="small text-muted"><span class="spinner-border spinner-border-sm me-2"></span>
    กำลังตรวจในเครื่อง… (${all.length} รูป)</div>`;

  // Phase 1 — local only, free.
  const held = [];
  for (const x of all) { if (await Images.hasLocal(x.ref)) held.push(x); }

  if (!held.length) {
    btn.disabled = false;
    box.innerHTML = `<div class="alert alert-secondary p-2 mb-0 small">
      <i class="bi bi-info-circle me-1"></i>เครื่องนี้ไม่มีไฟล์รูปเก็บไว้เลย (${all.length} รูปที่อ้างถึง) —
      ลองรันบนเครื่องที่อัปรูปไว้</div>`;
    return;
  }

  // Phase 2 — only the ones this device could actually contribute cost a read.
  box.innerHTML = `<div class="small text-muted"><span class="spinner-border spinner-border-sm me-2"></span>
    กำลังเทียบกับเซิร์ฟเวอร์… (${held.length} รูปที่มีในเครื่องนี้)</div>`;
  const missing = [];
  for (const x of held) {
    try {
      const id = x.ref.slice(4);
      const doc = await Sync._orgRef().collection('images').doc(id).get();
      if (!doc.exists || !(doc.data() || {}).data) missing.push(x);
    } catch (e) { /* a read failure is not proof of absence — skip, never upload blind */ }
  }
  _imgRecFound = missing;
  btn.disabled = false;

  if (!missing.length) {
    box.innerHTML = `<div class="alert alert-success p-2 mb-0 small">
      <i class="bi bi-check-circle me-1"></i>ไม่พบรูปที่ขาด — ตรวจ ${all.length} รูป
      (เครื่องนี้มีไฟล์ ${held.length} รูป อยู่บนเซิร์ฟเวอร์ครบ)</div>`;
    return;
  }

  up.classList.remove('d-none');
  box.innerHTML = `
    <div class="alert alert-danger p-2 mb-2 small">
      <i class="bi bi-exclamation-triangle me-1"></i>พบ <strong>${missing.length}</strong> รูปที่มีในเครื่องนี้
      แต่หายจากเซิร์ฟเวอร์ — กดปุ่มอัปโหลดเพื่อกู้คืน (ใช้รหัสเดิม ใบกำกับจะกลับมาเห็นรูปทันที)
    </div>
    <ul class="small mb-0 ps-3">${missing.map(m => `<li>${esc(m.labels.join(', '))}</li>`).join('')}</ul>`;
}

async function recoverMissingImages() {
  const box = document.getElementById('imgRecResult');
  const up  = document.getElementById('imgRecUpBtn');
  if (!_imgRecFound.length) return;
  if (!(await Utils.confirm(`อัปโหลด ${_imgRecFound.length} รูปขึ้นเซิร์ฟเวอร์ด้วยรหัสเดิม?`))) return;
  up.disabled = true;
  const res = { uploaded: 0, already: 0, failed: [] };
  for (let i = 0; i < _imgRecFound.length; i++) {
    const m = _imgRecFound[i];
    box.innerHTML = `<div class="small text-muted"><span class="spinner-border spinner-border-sm me-2"></span>
      กำลังอัปโหลด ${i + 1}/${_imgRecFound.length}…</div>`;
    const r = await Images.pushLocalToServer(m.ref);
    if (r.status === 'uploaded') res.uploaded++;
    else if (r.status === 'already') res.already++;
    else res.failed.push(m.labels[0] + ' — ' + (r.error || r.status));
  }
  up.disabled = false; up.classList.add('d-none');
  try {
    DB.logActivity(session.userId, session.username, 'กู้คืนรูปขึ้นเซิร์ฟเวอร์',
      { uploaded: res.uploaded, already: res.already, failed: res.failed.length });
  } catch (e) {}
  box.innerHTML = `
    <div class="alert alert-${res.failed.length ? 'warning' : 'success'} p-2 mb-0 small" style="line-height:1.7">
      <i class="bi bi-cloud-check me-1"></i>อัปโหลดสำเร็จ <strong>${res.uploaded}</strong> รูป
      ${res.already ? ` · มีอยู่แล้ว ${res.already}` : ''}
      ${res.failed.length ? `<div class="mt-1">ไม่สำเร็จ ${res.failed.length}: ${esc(res.failed.join('; '))}</div>` : ''}
    </div>`;
  _imgRecFound = [];
}


/* ─── Device Notification Settings (per-device localStorage only) ──────── */
function _isToastMutedLocal() {
  if (window.Sync && typeof Sync.isToastMuted === 'function') return Sync.isToastMuted();
  try { return localStorage.getItem('wt_toast_muted') === '1'; } catch { return false; }
}

function _setToastMutedLocal(muted) {
  if (window.Sync && typeof Sync.setToastMuted === 'function') Sync.setToastMuted(muted);
  else {
    try {
      if (muted) localStorage.setItem('wt_toast_muted', '1');
      else localStorage.removeItem('wt_toast_muted');
    } catch {}
  }
}

function initNotificationSettings() {
  const chk   = document.getElementById('toastPopupEnabled');
  const badge = document.getElementById('toastMuteBadge');
  const cnt   = document.getElementById('notifSavedCount');
  const muted = _isToastMutedLocal();
  if (chk) chk.checked = !muted;
  if (badge) {
    badge.textContent = muted ? 'ปิดป๊อปอัป (บันทึกประวัติเท่านั้น)' : 'เปิดแสดงป๊อปอัป';
    badge.className   = muted ? 'badge bg-warning text-dark' : 'badge bg-success';
  }
  if (cnt && typeof DB !== 'undefined' && typeof DB.getNotifications === 'function') {
    try { cnt.textContent = String((DB.getNotifications() || []).length); } catch {}
  }
}

function toggleToastPopupEnabled() {
  const chk = document.getElementById('toastPopupEnabled');
  const muted = chk ? !chk.checked : false;
  _setToastMutedLocal(muted);
  initNotificationSettings();
  if (typeof Utils !== 'undefined' && Utils.showToast) {
    Utils.showToast(
      muted
        ? '<i class="bi bi-bell-slash me-1"></i>ปิดป๊อปอัปแจ้งเตือนบนเครื่องนี้แล้ว (ยังคงบันทึกประวัติ)'
        : '<i class="bi bi-bell me-1"></i>เปิดแสดงป๊อปอัปแจ้งเตือนบนเครื่องนี้แล้ว',
      muted ? 'info' : 'success'
    );
  }
}

function testNotificationToast() {
  const muted = _isToastMutedLocal();
  if (muted) {
    Utils.showAlert('ป๊อปอัปถูกปิดอยู่บนเครื่องนี้ — ระบบจะไม่เด้งป๊อปอัป แต่ยังคงบันทึกทุกรายการไว้ใน ประวัติ → แจ้งเตือน', 'warning');
  } else if (typeof Utils !== 'undefined' && Utils.showToast) {
    Utils.showToast('<i class="bi bi-receipt me-1"></i><strong>ตัวอย่างการแจ้งเตือน</strong>: ข้อมูลอัปเดตจากเครื่องอื่น', 'info');
  }
}
