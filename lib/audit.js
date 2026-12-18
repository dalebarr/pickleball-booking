'use strict';

// Activity log for audit purposes: who signed in to the staff area, and what they
// changed (settings, bookings, SJV Hall payments, password, backups and exports).
// Entries are only ever added, never edited or deleted by the app.
// Each entry is { id, at, who, ip, device, kind, summary, changes: [{ field, from, to }] }.
// kind: 'signin' (sign-in, sign-out, failed sign-in, setup, password), 'settings',
// 'booking', 'hall' or 'data' (backups and exports).

const crypto = require('crypto');

// The newest entries kept in memory (and in the JSON file). PostgreSQL keeps every entry.
const MAX_ENTRIES = 5000;
const KINDS = ['signin', 'settings', 'booking', 'hall', 'data'];

const clip = (v, n = 160) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/** "Chrome on Windows", "Safari on iPhone" and so on, from a User-Agent header. */
function deviceOf(ua) {
  ua = String(ua || '');
  if (!ua) return '';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS'
      : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || clip(ua, 60);
}

function record(state, { who, ip, device, kind, summary, changes }) {
  const entry = {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    who: clip(who || 'Unknown', 60),
    ip: clip(ip || '', 60),
    device: clip(device || '', 60),
    kind: KINDS.includes(kind) ? kind : 'data',
    summary: clip(summary, 200),
    changes: (changes || []).slice(0, 60).map((c) => ({ field: clip(c.field, 80), from: clip(c.from), to: clip(c.to) })),
  };
  state.audit.push(entry);
  if (state.audit.length > MAX_ENTRIES) state.audit.splice(0, state.audit.length - MAX_ENTRIES);
  return entry;
}

// ---- What changed ------------------------------------------------------------------------------

const onOff = (v) => (v ? 'On' : 'Off');
const hrs = (n) => `${n} hr${Number(n) === 1 ? '' : 's'}`;
const money = (n) => `$${Number(n || 0).toFixed(2)}`;

const SETTING_LABELS = {
  facilityName: ['Club name'],
  address: ['Address'],
  contactPhone: ['Phone'],
  contactEmail: ['Email'],
  announcement: ['Announcement'],
  timezone: ['Time zone'],
  currency: ['Currency'],
  courtCount: ['Number of courts'],
  weekdayOpen: ['Weekday opening time'],
  weekdayClose: ['Weekday closing time'],
  weekendOpen: ['Weekend opening time'],
  weekendClose: ['Weekend closing time'],
  minPlayers: ['Minimum players per court'],
  maxPlayers: ['Maximum players per court'],
  advanceDays: ['Days bookable ahead'],
  cancelCutoffHours: ['Cancellation notice', hrs],
  autoCancelHours: ['Unpaid booking hold', (n) => (Number(n) ? hrs(n) : 'Off')],
  pricePerHour: ['Rate per player per hour', money],
  plusRatePerHour: ['PLUS reserve rate per player per hour', money],
  allowBankTransfer: ['Bank transfer', onOff],
  allowPayAtVenue: ['Pay at venue', onOff],
  paymentInstructions: ['Payment instructions'],
};

/** A bank account in words, without the full account number. */
const accountText = (a) => (a ? `${a.bankName} · ${a.accountName} · ••${String(a.accountNumber).slice(-4)}` : 'None');

/** Field-by-field differences between two settings objects, in words. */
function settingsChanges(before, after) {
  const out = [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [key, [field, fmt = (v) => v]] of Object.entries(SETTING_LABELS)) {
    if (!same(before[key], after[key])) out.push({ field, from: fmt(before[key] ?? ''), to: fmt(after[key] ?? '') });
  }
  const courts = Math.max(before.courtCount || 0, after.courtCount || 0);
  for (let i = 0; i < courts; i++) {
    const a = (before.courtNames || [])[i];
    const b = (after.courtNames || [])[i];
    if (a !== b) out.push({ field: `Court ${i + 1} name`, from: a || '', to: b || '' });
  }
  const accBefore = new Map((before.bankAccounts || []).map((a) => [a.id, a]));
  const accAfter = new Map((after.bankAccounts || []).map((a) => [a.id, a]));
  for (const [id, a] of accAfter) {
    if (!accBefore.has(id)) out.push({ field: 'Bank account added', from: '', to: accountText(a) });
    else if (!same(accBefore.get(id), a)) out.push({ field: 'Bank account edited', from: accountText(accBefore.get(id)), to: accountText(a) });
  }
  for (const [id, a] of accBefore) if (!accAfter.has(id)) out.push({ field: 'Bank account removed', from: accountText(a), to: '' });
  if (before.activeBankAccountId !== after.activeBankAccountId) {
    out.push({ field: 'Account players pay into', from: accountText(accBefore.get(before.activeBankAccountId)), to: accountText(accAfter.get(after.activeBankAccountId)) });
  }
  const closedBefore = new Map((before.closedDates || []).map((c) => [c.date, c]));
  const closedAfter = new Map((after.closedDates || []).map((c) => [c.date, c]));
  for (const [date, c] of closedAfter) {
    if (!closedBefore.has(date)) out.push({ field: 'Closed date added', from: '', to: `${date} (${c.name})` });
    else if (closedBefore.get(date).name !== c.name) out.push({ field: `Closed date ${date}`, from: closedBefore.get(date).name, to: c.name });
  }
  for (const [date, c] of closedBefore) if (!closedAfter.has(date)) out.push({ field: 'Closed date removed', from: `${date} (${c.name})`, to: '' });
  return out;
}

const STATUS_WORDS = { pending: 'Pending', confirmed: 'Confirmed', completed: 'Checked in', no_show: 'No-show', cancelled: 'Cancelled', blocked: 'Blocked' };
const PAY_WORDS = { unpaid: 'Unpaid', submitted: 'Transfer sent', paid: 'Paid', refunded: 'Refunded', 'n/a': '—' };

/** Field-by-field differences between a booking before and after an edit. */
function bookingChanges(settings, before, after) {
  const court = (n) => (settings.courtNames || [])[n - 1] || `Court ${n}`;
  const fields = [
    ['date', 'Date'],
    ['court', 'Court', court],
    ['start', 'Start time'],
    ['end', 'End time'],
    ['name', before.type === 'block' ? 'Reason' : 'Name'],
    ['email', 'Email'],
    ['phone', 'Mobile'],
    ['players', 'Players'],
    ['hours', 'Booked hours', hrs],
    ['notes', 'Notes'],
    ['status', 'Booking status', (v) => STATUS_WORDS[v] || v],
    ['paymentStatus', 'Payment', (v) => PAY_WORDS[v] || v],
    ['paymentMethod', 'Payment method', (v) => ({ bank: 'Bank transfer', venue: 'Pay at venue', none: '—' }[v] || v)],
    ['amount', 'Amount', money],
    ['paymentReference', 'Transfer ref.'],
    ['plus', 'PLUS reserve', onOff],
  ];
  const out = [];
  for (const [key, field, fmt = (v) => v] of fields) {
    const a = before[key] ?? '';
    const b = after[key] ?? '';
    if (String(a) !== String(b)) out.push({ field, from: fmt(a), to: fmt(b) });
  }
  return out;
}

/** "PB-ABC123 · Ana Cruz · 2026-11-25 · SJV Court" */
function bookingLabel(settings, b) {
  return [b.ref, b.name, b.date, (settings.courtNames || [])[b.court - 1]].filter(Boolean).join(' · ');
}

// ---- Reading the log ------------------------------------------------------------------------------

/**
 * Newest first. Filters: q (searches who, summary, changes, IP and device), kind,
 * who, from/to (YYYY-MM-DD in the club's time zone). Pages of `limit` entries;
 * pass the last entry's id as `before` for the next page.
 */
function list(state, query = {}) {
  const q = String(query.q || '').trim().toLowerCase();
  const kind = KINDS.includes(query.kind) ? query.kind : '';
  const who = String(query.who || '');
  const limit = Math.min(MAX_ENTRIES, Math.max(1, Number(query.limit) || 100));
  const day = dayIn(state.settings.timezone);
  let rows = state.audit.slice().reverse();
  if (query.before) {
    const i = rows.findIndex((e) => e.id === query.before);
    if (i >= 0) rows = rows.slice(i + 1);
  }
  rows = rows.filter((e) =>
    (!kind || e.kind === kind) &&
    (!who || e.who === who) &&
    (!query.from || day(e.at) >= query.from) &&
    (!query.to || day(e.at) <= query.to) &&
    (!q || [e.who, e.summary, e.ip, e.device, ...e.changes.flatMap((c) => [c.field, c.from, c.to])].join(' ').toLowerCase().includes(q)));
  const people = [...new Set(state.audit.map((e) => e.who))].sort((a, b) => a.localeCompare(b));
  return { entries: rows.slice(0, limit), hasMore: rows.length > limit, people, total: state.audit.length };
}

/** A function giving the club-time date (YYYY-MM-DD) of an ISO timestamp. */
function dayIn(tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (iso) => f.format(new Date(iso));
}

function toCsv(state, entries) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: state.settings.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheets running it as a formula
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [['Time', 'Staff', 'Type', 'What', 'Changes', 'IP address', 'Device'].join(',')];
  for (const e of entries) {
    const changes = e.changes.map((c) => `${c.field}: ${c.from || '—'} → ${c.to || '—'}`).join('; ');
    lines.push([f.format(new Date(e.at)).replace(',', ''), e.who, e.kind, e.summary, changes, e.ip, e.device].map(cell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

module.exports = { MAX_ENTRIES, KINDS, record, deviceOf, settingsChanges, bookingChanges, bookingLabel, list, toCsv, accountText };
