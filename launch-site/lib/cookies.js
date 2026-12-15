'use strict';
// A stateless cookie jar. Sites' cookies are stored in YOUR browser, on this
// app's own origin, under names like  lbc_<sitekey>_<name>.  The server never
// keeps anything (it can't on Vercel). On each request it picks out the cookies
// that belong to the target site, strips the prefix and sends them upstream.
// Other sites' cookies, and this app's own session cookie, are never forwarded.

const crypto = require('node:crypto');

const { originFromRouted } = require('./route');
const PREFIX = 'lbc_';
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne']);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_AGE_CAP = 365 * 24 * 3600;

/** Short stable id for "the site" a host belongs to (www.x.com and api.x.com share one). */
function siteKey(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  let n = 2;
  const tld = labels[labels.length - 1];
  if (labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2])) n = 3;
  const whole = labels.length <= n || /^\d+$/.test(tld) || host.includes(':');
  const base = whole ? host : labels.slice(-n).join('.');
  return crypto.createHash('sha1').update(base).digest('hex').slice(0, 8);
}

/** Upstream "Set-Cookie" line -> the cookie line to give the browser (or null to drop it). */
function toBrowserCookie(setCookie, key, secure, crossSite) {
  const parts = String(setCookie).split(';');
  const nv = parts.shift();
  const eq = nv.indexOf('=');
  if (eq < 1) return null;
  const name = nv.slice(0, eq).trim();
  const value = nv.slice(eq + 1).trim();
  if (!TOKEN.test(name)) return null;
  const out = [`${PREFIX}${key}_${name}=${value}`, 'Path=/'];
  for (const p of parts) {
    const i = p.indexOf('=');
    const attr = (i < 0 ? p : p.slice(0, i)).trim().toLowerCase();
    const v = i < 0 ? '' : p.slice(i + 1).trim();
    if (attr === 'max-age' && /^-?\d+$/.test(v)) out.push('Max-Age=' + Math.min(Number(v), MAX_AGE_CAP));
    else if (attr === 'expires' && v) out.push('Expires=' + v);
    else if (attr === 'httponly') out.push('HttpOnly');
  }
  out.push(crossSite && secure ? 'SameSite=None' : 'SameSite=Lax');
  if (secure) out.push('Secure');
  return out.join('; ');
}

/** Browser "Cookie" header -> the "Cookie" header for the target site only. */
function cookieHeaderFor(cookieHeader, key) {
  const mine = PREFIX + key + '_';
  const out = [];
  for (const piece of String(cookieHeader || '').split(';')) {
    const s = piece.trim();
    if (s.startsWith(mine) && s.indexOf('=') > mine.length) out.push(s.slice(mine.length));
  }
  return out.join('; ');
}

/**
 * Should this request be allowed to use / change the target's cookies?
 * A page of site A must not be able to make the server act as you on site B,
 * so a request that comes from another routed site gets no cookies, unless
 * it is a link the person actually clicked (Sec-Fetch-User).
 */
function cookiesAllowed(req, target) {
  const ref = req.headers.referer || '';
  const refOrigin = originFromRouted(ref);
  if (!refOrigin) return true; // from the launcher itself, or no referrer
  if (req.headers['sec-fetch-user'] === '?1') return true;
  try {
    return siteKey(new URL(refOrigin).hostname) === siteKey(target.hostname);
  } catch {
    return false;
  }
}

module.exports = { PREFIX, siteKey, toBrowserCookie, cookieHeaderFor, cookiesAllowed };
