'use strict';
// Route codec. A routed page lives at /p/~<token>/<path>?<query>, where <token> is the site's
// origin ("https://example.com") ENCRYPTED with a secret that only the server knows
// (AES-256-GCM). The host never appears as readable text, and cannot be decoded, in the address
// of the framed page, in history, in Referer headers, in the network tab or in server logs.
// The path and query after the token stay as plain text on purpose (relative links depend on it).
// The same origin always gives the same token, so caching and cookies keep working.
// The old readable form /p/https://example.com/... is still accepted as input.

const crypto = require('node:crypto');

const PREFIX = '/p/';
const MARK = '~';

let ENC = Buffer.alloc(32);
let IVK = Buffer.alloc(32);
const tokenCache = new Map(); // origin -> token (the same origin always gives the same token)
function setKeys(material) { ENC = material.subarray(0, 32); IVK = material.subarray(32, 64); tokenCache.clear(); }
setKeys(crypto.randomBytes(64)); // until configure(): tokens only last for this process

/** Derive the keys from a secret (the PASSWORD, or ROUTE_SECRET). Slow on purpose (scrypt). */
function configure(secret) {
  setKeys(crypto.scryptSync(String(secret), 'launch-route-v1', 64));
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const unb64 = (t) => Buffer.from(t, 'base64url').toString('utf8');

const ORIGIN = /^https?:\/\/[^/?#\s]+$/i;

/** origin -> opaque token (iv | ciphertext | tag, base64url). Deterministic. */
function tokenFor(origin) {
  const hit = tokenCache.get(origin);
  if (hit) return hit;
  const token = makeToken(origin);
  if (tokenCache.size > 2000) tokenCache.clear();
  tokenCache.set(origin, token);
  return token;
}
function makeToken(origin) {
  const iv = crypto.createHmac('sha256', IVK).update('iv:' + origin).digest().subarray(0, 12);
  const c = crypto.createCipheriv('aes-256-gcm', ENC, iv);
  const ct = Buffer.concat([c.update(origin, 'utf8'), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
}

/** token -> origin, or null when it is not ours, was altered, or the keys changed. */
function originFromToken(token) {
  try {
    const buf = Buffer.from(token, 'base64url');
    if (buf.length < 12 + 16 + 8) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', ENC, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const origin = Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8');
    return ORIGIN.test(origin) ? origin : null;
  } catch { return null; }
}

/** Absolute URL -> routed path. Anything that is not http(s) is returned unchanged. */
function encodeRoute(href) {
  let u;
  try { u = new URL(href); } catch { return href; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return href;
  return PREFIX + MARK + tokenFor(u.origin) + u.pathname + u.search + u.hash;
}

/** Is this request path (no query) one of our routes? A site's own "/p/123" is not. */
function isRoute(pathname) {
  return /^\/p\/(~[A-Za-z0-9_-]+(?:\/|$)|https?:\/{1,2})/i.test(pathname);
}

/** "/p/..." request URL (path + query) -> absolute target URL string, or null. */
function decodeRoute(reqUrl) {
  if (!reqUrl.startsWith(PREFIX)) return null;
  const rest = reqUrl.slice(PREFIX.length);
  if (rest[0] === MARK) {
    const m = /^~([A-Za-z0-9_-]+)(.*)$/s.exec(rest);
    if (!m) return null;
    const origin = originFromToken(m[1]);
    if (!origin) return null;
    const tail = m[2];
    return origin + (tail === '' || tail[0] === '/' ? tail : '/' + tail);
  }
  return rest.replace(/^(https?:)\/(?!\/)/i, '$1//'); // plain form; tolerate a collapsed "//"
}

/** Origin of the site a routed page URL (e.g. a Referer header) belongs to, or null. */
function originFromRouted(pageUrl) {
  const m = /^https?:\/\/[^/]+(\/p\/[^?#]*)/i.exec(pageUrl || '');
  if (!m || !isRoute(m[1])) return null;
  try { return new URL(decodeRoute(m[1])).origin; } catch { return null; }
}

/** Full real URL (path + query, no fragment) a routed Referer points at, or null. */
function urlFromRouted(pageUrl) {
  const m = /^https?:\/\/[^/]+(\/p\/[^#]*)/i.exec(pageUrl || '');
  if (!m || !isRoute(m[1].split('?')[0])) return null;
  try { return new URL(decodeRoute(m[1])).href; } catch { return null; }
}

module.exports = { urlFromRouted, PREFIX, configure, tokenFor, originFromToken, encodeRoute, decodeRoute, isRoute, originFromRouted, b64, unb64 };
