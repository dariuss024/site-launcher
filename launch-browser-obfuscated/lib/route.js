'use strict';
// Route codec. A routed page lives at /p/~<token>/<path>?<query>, where <token> is the
// site's origin ("https://example.com") in base64url. The host never appears as readable
// text in the address of the framed page, in history, or in Referer headers.
// The old readable form /p/https://example.com/... is still accepted everywhere.

const PREFIX = '/p/';
const MARK = '~';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const unb64 = (t) => Buffer.from(t, 'base64url').toString('utf8');

/** Absolute URL -> routed path. Anything that is not http(s) is returned unchanged. */
function encodeRoute(href) {
  let u;
  try { u = new URL(href); } catch { return href; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return href;
  return PREFIX + MARK + b64(u.origin) + u.pathname + u.search + u.hash;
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
    let origin;
    try { origin = unb64(m[1]); } catch { return null; }
    if (!/^https?:\/\/[^/?#\s]+$/i.test(origin)) return null;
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

module.exports = { PREFIX, encodeRoute, decodeRoute, isRoute, originFromRouted, b64, unb64 };
