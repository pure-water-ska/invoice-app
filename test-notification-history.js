// test-notification-history.js — v1.0.274
//
// Sync._activityToast showed a toast and kept NOTHING, so a notification you were not
// looking at was gone for good — and a bulk sync delivers a dozen at once, stacked so
// they cover each other. Those toasts only started appearing at all in v1.0.272, when
// the window.Utils guard that had always been false was fixed, so there was never
// anything to look back at.
//
// wt_notifications stores the remote half. This device's own actions already live in
// wt_activity, and the แจ้งเตือน tab MERGES the two at render time rather than writing a
// second copy — two copies of the same facts drift, one cannot.
//
// Device-local and in Sync.NO_SYNC, deliberately: it records what arrived HERE, it grows
// with every change on every device, and Firestore writes are the resource currently
// running out on this account.
//
// Run: node test-notification-history.js

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (name, cond, shown) => {
  if (cond) { pass++; console.log('  PASS  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
  else { fail++; console.log('  FAIL  ' + name + (shown !== undefined ? '  → ' + JSON.stringify(shown) : '')); }
};
const section = s => console.log('\n' + s);

const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const codeOf = s => s.split(/\r?\n/).filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const dbSrc = read('db.js'), syncSrc = read('sync.js'), histSrc = read('history.html');

// ── the real DB.logNotification / getNotifications, lifted ──────────────────
function store() {
  const lines = dbSrc.split(/\r?\n/);
  const grab = (name) => {
    const s = lines.findIndex(l => l.startsWith('  ' + name + '('));
    if (s < 0) throw new Error('not found: ' + name);
    if (/\},?\s*$/.test(lines[s]) && lines[s].includes('{')) return lines[s].trim().replace(/,\s*$/, '');
    let e = -1;
    for (let i = s + 1; i < lines.length; i++) if (lines[i] === '  },') { e = i; break; }
    return lines.slice(s, e + 1).join('\n').replace(/,\s*$/, '');
  };
  const keepDays = Number(/NOTIF_KEEP_DAYS:\s*(\d+)/.exec(dbSrc)[1]);
  let saved = [];
  const obj = new Function('Utils', 'return {' +
    'K: { NOTIFICATIONS: "wt_notifications" },' +
    'NOTIF_KEEP_DAYS: ' + keepDays + ',' +
    '_store: [],' +
    '_get(k) { return this._store; },' +
    'setLocalOnly(k, v) { this._store = v; this._lastKey = k; },' +
    grab('getNotifications') + ',' + grab('logNotification') +
    '};')({ uuid: () => 'id' + Math.random().toString(36).slice(2) });
  return obj;
}

section('the DB methods it uses actually exist on DB');
{
  // getNotifications first called DB._getArray — a method DB does not have. It threw at
  // runtime. The same invented name had already shipped twice in v1.0.270's write
  // counter, where it sat inside a try/catch and silently zeroed the stats on every
  // page load. A name that looks right is not a name that exists.
  const defined = n => new RegExp('^\\s{2}' + n + '\\s*\\(', 'm').test(dbSrc);
  t('db.js defines _get', defined('_get'));
  t('db.js defines setLocalOnly', defined('setLocalOnly'));
  t('db.js does NOT define _getArray', !defined('_getArray'));
  t('nothing in the app calls _getArray',
    !/_getArray/.test(codeOf(dbSrc) + codeOf(syncSrc) + codeOf(read('settings.js'))));
  const used = [...new Set([...codeOf(dbSrc).matchAll(/this\.(_[A-Za-z][A-Za-z0-9_]*)\s*\(/g)].map(m => m[1]))];
  t('every this._* helper db.js calls is defined in db.js',
    used.filter(n => !defined(n)).length === 0, used.filter(n => !defined(n)));
}

section('a notification is recorded');
{
  const D = store();
  D.logNotification({ type: 'customers_v2', action: 'add', name: 'ร้านสมชาย', by: 'ASUS' });
  const all = D.getNotifications();
  t('it is stored', all.length === 1);
  t('…with what the toast said', all[0].type === 'customers_v2' && all[0].action === 'add'
    && all[0].name === 'ร้านสมชาย' && all[0].by === 'ASUS', all[0]);
  t('…and when', !!all[0].at && !isNaN(Date.parse(all[0].at)));
  t('…and an id', !!all[0].id);
  D.logNotification({ type: 'pricing', action: 'edit', name: 'ขวด PET', by: 'Home' });
  t('newest first', D.getNotifications()[0].name === 'ขวด PET');
  t('it writes to the notifications key', D._lastKey === 'wt_notifications', D._lastKey);
}

section('it never writes to Firestore');
{
  // The whole point of the log is defeated if keeping it costs a write per change per
  // device — on an account where writes are what is currently failing.
  t('it persists with setLocalOnly, not _set', /this\.setLocalOnly\(this\.K\.NOTIFICATIONS/.test(dbSrc));
  t('…and never with _set', !/_set\(this\.K\.NOTIFICATIONS/.test(codeOf(dbSrc)));
  const noSync = codeOf(syncSrc).slice(codeOf(syncSrc).indexOf('NO_SYNC: new Set(['));
  t('the key is in Sync.NO_SYNC', /'wt_notifications',/.test(noSync.slice(0, 400)));
  t('it is registered in DB.K', /NOTIFICATIONS:\s*'wt_notifications'/.test(dbSrc));
}

section('90 days, and a ceiling');
{
  const D = store();
  t('the window is 90 days', D.NOTIF_KEEP_DAYS === 90, D.NOTIF_KEEP_DAYS);
  const old = new Date(Date.now() - 120 * 86400000).toISOString();
  const recent = new Date(Date.now() - 10 * 86400000).toISOString();
  D._store = [
    { id: 'a', at: old, name: 'TOO-OLD' },
    { id: 'b', at: recent, name: 'RECENT' },
  ];
  D.logNotification({ type: 'x', action: 'add', name: 'NEW', by: 'd' });
  const names = D.getNotifications().map(n => n.name);
  t('entries past the window are dropped', !names.includes('TOO-OLD'), names);
  t('…and recent ones are kept', names.includes('RECENT') && names.includes('NEW'), names);

  // A bulk sync can deliver hundreds at once; 90 days of that is a large file on a
  // device that reads it occasionally.
  D._store = Array.from({ length: 6000 }, (_, i) => ({ id: 'x' + i, at: new Date().toISOString(), name: 'n' + i }));
  D.logNotification({ type: 'x', action: 'add', name: 'LATEST', by: 'd' });
  t('a hard ceiling applies as well as the age window', D.getNotifications().length === 5000,
    D.getNotifications().length);
  t('…keeping the newest', D.getNotifications()[0].name === 'LATEST');
}

section('logging can never break a sync');
{
  const D = store();
  D.setLocalOnly = () => { throw new Error('disk full'); };
  let threw = false;
  try { D.logNotification({ type: 'x', action: 'add', name: 'n', by: 'd' }); } catch (e) { threw = true; }
  t('a storage failure is swallowed', !threw);
  // The call site sits inside _activityToast, which runs during a snapshot.
  t('the call is guarded at the call site', /typeof DB !== 'undefined' && DB\.logNotification/.test(syncSrc));
  t('…and comes after the toast is shown',
    syncSrc.indexOf('Utils.showToast(msg, toastType)') < syncSrc.indexOf('DB.logNotification({'));
  t('…recorded even when no toast could be shown',
    !/if \(typeof Utils[^\n]*\n\s*DB\.logNotification/.test(syncSrc));
}

section('the tab merges rather than duplicating');
{
  const h = codeOf(histSrc);
  t('a แจ้งเตือน tab exists', /switchTab\('notif',this\)/.test(h));
  t('…with its own pane', /id="tabNotif"/.test(h));
  t('…routed to a renderer', /currentTab === 'notif'\) renderNotifications\(\)/.test(h));
  t('it reads the remote log', /DB\.getNotifications\(\)/.test(h));
  t('…and this device\'s activity', /DB\.getActivity\(\)/.test(h));
  t('…merging them into one list', /remote\.concat\(local\)/.test(h));
  // Storing the local half again would mean two copies that can disagree.
  t('local actions are NOT copied into the notification log',
    !/logNotification/.test(codeOf(read('db.js')).slice(codeOf(read('db.js')).indexOf('logActivity('))));
  t('rows are sorted newest first', /a\.timestamp < b\.timestamp \? 1/.test(h));
}

section('scope filter');
{
  const h = codeOf(histSrc);
  for (const s of ['all', 'remote', 'local']) t("a '" + s + "' scope exists", new RegExp("setNotifScope\\('" + s + "'").test(h));
  t('remote-only drops local rows', /_notifScope === 'remote' \? remote/.test(h));
  t('local-only drops remote rows', /_notifScope === 'local' \? local/.test(h));
}

section('it respects who may see what');
{
  const h = codeOf(histSrc);
  // ประวัติการทำรายการ shows a non-admin only their own actions. The merged tab must
  // not become a way around that.
  t('a non-admin sees only their own local actions',
    /if \(!Auth\.isAdmin\(\)\) acts = acts\.filter\(l => l\.userId === session\.userId\)/.test(h));
  t('names are escaped before rendering', /\$\{esc\(x\.text\)\}/.test(histSrc));
  t('…including the device name', /\$\{esc\(x\.by\)\}/.test(histSrc));
}

section('labels come from one place');
{
  // The history duplicated Sync's label map at first; two maps drift. Live data showed
  // "แก้ไขcap_receipts" — no space, raw key — because neither map had cap_* at all.
  t('the history prefers Sync\'s map', /Sync\._ACTIVITY_TYPE\)\s*\?\s*Sync\._ACTIVITY_TYPE\[k\]/.test(histSrc));
  t('…and Sync\'s verbs', /Sync\._ACTIVITY_ACTION\)\s*\?\s*Sync\._ACTIVITY_ACTION\[a\]/.test(histSrc));
  t('…with a fallback when sync never came up', /_NOTIF_FALLBACK\[k\]/.test(histSrc));
  t('an unknown key still reads with a space', /\(k \? ' ' \+ k : ''\)/.test(histSrc));
  for (const k of ['cap_colors', 'cap_receipts', 'cap_deductions']) {
    t('sync.js labels ' + k, new RegExp(k + ':\\s*\\{ label:').test(syncSrc));
  }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
