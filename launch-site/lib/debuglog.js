'use strict';
// Debug log for a debug sign-in (a password followed by "-debug"; see README, "Debug sign-in").
//
// What it keeps, per debug login, in memory only:
//   one line per request that went through the server: when, method, which site, which path, the status, how long
//   it took, how big it was, and a short note. Plus errors reported by the page itself.
// What it never keeps: cookies, request or response bodies, header values, query values (only their names),
// passwords or keys. Anything a site wrote (a path, an error message) is cut to a safe length and is only ever
// shown as plain text.
//
// It lives in the memory of one running copy of the server. On Vercel a copy can restart or be one of several, so
// the log may be short or empty after a pause. That is a limit of the free plan, not a fault.

const MAX_SESSIONS = 20;      // debug logins remembered at once (the least recently used one is dropped)
const MAX_ENTRIES = 300;      // lines per login
const MAX_REPORTS = 400;      // page-side reports accepted per login, to stop a noisy page filling the log

const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n);

/** "?a=1&b=2" -> "?a=…&b=…" : the names stay, the values (which can hold tokens) go. */
function redactQuery(search) {
  const s = String(search || '').replace(/^\?/, '');
  if (!s) return '';
  const parts = s.split('&').slice(0, 12).map((p) => {
    const i = p.indexOf('=');
    return i < 0 ? clip(p, 40) : clip(p.slice(0, i), 40) + '=…';
  });
  return '?' + parts.join('&');
}

function createDebugLog({ now = Date.now } = {}) {
  const sessions = new Map(); // id -> { entries: [], reports: 0, touched }
  const started = now();

  function bucket(id) {
    let b = sessions.get(id);
    if (!b) {
      if (sessions.size >= MAX_SESSIONS) {
        let oldest = null;
        for (const [k, v] of sessions) if (!oldest || v.touched < sessions.get(oldest).touched) oldest = k;
        sessions.delete(oldest);
      }
      b = { entries: [], reports: 0, touched: now() };
      sessions.set(id, b);
    }
    b.touched = now();
    return b;
  }

  return {
    started,
    /** Add one line. Only the fields below are kept, each cut to a safe length. */
    add(id, e, { report = false } = {}) {
      if (!id) return;
      const b = bucket(id);
      if (report && ++b.reports > MAX_REPORTS) return;
      b.entries.push({
        t: Number(e.t) || now(),
        kind: ['request', 'blocked', 'page'].includes(e.kind) ? e.kind : 'request',
        method: clip(e.method, 8),
        host: clip(e.host, 120),
        path: clip(e.path, 200),
        status: Number.isFinite(Number(e.status)) ? Number(e.status) : 0,
        ms: Math.max(0, Math.round(Number(e.ms) || 0)),
        bytes: Math.max(0, Math.round(Number(e.bytes) || 0)),
        type: clip(e.type, 60),
        note: clip(e.note, 300),
      });
      if (b.entries.length > MAX_ENTRIES) b.entries.splice(0, b.entries.length - MAX_ENTRIES);
    },
    /** Newest first. */
    list(id) {
      const b = sessions.get(id);
      return b ? b.entries.slice().reverse() : [];
    },
    clear(id) { sessions.delete(id); },
  };
}

module.exports = { createDebugLog, redactQuery, MAX_ENTRIES, MAX_SESSIONS, MAX_REPORTS };
