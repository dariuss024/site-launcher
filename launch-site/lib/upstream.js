'use strict';
// Performs the outgoing request to the target site. Redirects are NOT followed
// here: they are handed back to the browser (rewritten) so that every hop goes
// through the server and the SSRF guard again.

const http = require('node:http');
const https = require('node:https');
const { guardedLookup, isBlockedLiteral } = require('./guard');
const { urlFromRouted } = require('./route');

const HEADER_TIMEOUT_MS = 40000; // slow sites get time to answer (Vercel is set to allow 60 s, see vercel.json)
const RETRYABLE = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET']);
const RETRY_STATUS = new Set([500, 502, 503, 504]); // a site's gateway hiccup: worth one more try for a plain GET
const RETRY_DELAYS_MS = [250, 800]; // two quick retries, with a short wait before each
// Reusing connections makes the many small requests of one page faster and less likely to fail.
// (A reused connection the site already closed shows up as ECONNRESET and is simply retried.)
const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 10000 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 10000 }),
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parse and validate a user-supplied target. Returns a URL or throws Error with .code. */
function parseTarget(raw, { allowPrivate }) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL'), { code: 'EINVALID' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw Object.assign(new Error('Only http and https URLs are supported'), { code: 'EINVALID' });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('URLs with credentials are not supported'), { code: 'EINVALID' });
  }
  if (!allowPrivate && isBlockedLiteral(url.hostname)) {
    throw Object.assign(new Error('Blocked address'), { code: 'EBLOCKED' });
  }
  return url;
}

/**
 * @returns {Promise<http.IncomingMessage>} the upstream response (body not consumed)
 */
function fetchUpstream(url, options = {}) {
  const once = () => fetchOnce(url, options);
  // Only a plain GET is safe to repeat (never an upload or a form post).
  if ((options.method || 'GET') !== 'GET' || options.body) return once();
  const attempt = async (n) => {
    let res;
    try {
      res = await once();
    } catch (err) {
      if (n < RETRY_DELAYS_MS.length && RETRYABLE.has(err && err.code)) {
        await wait(RETRY_DELAYS_MS[n]);
        return attempt(n + 1);
      }
      throw err;
    }
    if (n < RETRY_DELAYS_MS.length && RETRY_STATUS.has(res.statusCode)) {
      res.resume(); // drop this answer, try again
      await wait(RETRY_DELAYS_MS[n]);
      return attempt(n + 1);
    }
    return res;
  };
  return attempt(0);
}

function fetchOnce(url, { headers = {}, allowPrivate = false, method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method,
        headers,
        lookup: allowPrivate ? undefined : guardedLookup,
        agent: agents[url.protocol],
      },
      resolve,
    );
    req.setTimeout(HEADER_TIMEOUT_MS, () => req.destroy(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body) body.pipe(req);
    else req.end();
  });
}

/** Headers we are willing to send upstream. Only the target site's own jar cookies are added; the browser's other cookies and referrers are never forwarded. */
function buildUpstreamHeaders(incoming, target, method = 'GET', cookie = '') {
  const h = {
    'user-agent': incoming['user-agent'] || 'Mozilla/5.0',
    accept: incoming.accept || '*/*',
    'accept-language': incoming['accept-language'] || 'en',
    'accept-encoding': 'gzip, deflate, br',
  };
  if (incoming.range) h.range = incoming.range;
  if (cookie) h.cookie = cookie; // only this site's cookies, from the jar (lib/cookies.js)

  // Headers that login forms and JSON APIs commonly depend on (CSRF tokens, AJAX
  // markers, browser hints). Authorization is deliberately NOT forwarded: the
  // browser may attach this site's own Basic-auth password to every request.
  for (const name of ['x-csrf-token', 'x-xsrf-token', 'x-requested-with',
    'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-mode', 'sec-fetch-dest', 'upgrade-insecure-requests']) {
    if (incoming[name]) h[name] = incoming[name];
  }
  if (target) {
    // Referer: the real page the user is on (decoded from our route), when it is
    // on the same site. Many logins/CSRF checks read this.
    const real = urlFromRouted(incoming.referer);
    const sameSiteReferer = real && new URL(real).origin === target.origin ? real : '';
    if (incoming['sec-fetch-mode'] === 'navigate' && !sameSiteReferer) {
      // Opening a site (not following a link inside it): send what a browser sends for a typed
      // address, with no referer. Some sites' firewalls answer an odd mix with an error.
      h['sec-fetch-site'] = 'none';
      if (incoming['sec-fetch-user']) h['sec-fetch-user'] = incoming['sec-fetch-user'];
    } else {
      h['sec-fetch-site'] = 'same-origin';
      h.referer = sameSiteReferer || target.origin + '/';
    }
  }
  if (method !== 'GET') {
    if (incoming['content-type']) h['content-type'] = incoming['content-type'];
    if (incoming['content-length']) h['content-length'] = incoming['content-length'];
    if (target) h.origin = target.origin;
  }
  return h;
}

module.exports = { parseTarget, fetchUpstream, buildUpstreamHeaders };
