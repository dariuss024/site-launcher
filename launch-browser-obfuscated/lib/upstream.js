'use strict';
// Performs the outgoing request to the target site. Redirects are NOT followed
// here: they are handed back to the browser (rewritten) so that every hop goes
// through the server and the SSRF guard again.

const http = require('node:http');
const https = require('node:https');
const { guardedLookup, isBlockedLiteral } = require('./guard');

const HEADER_TIMEOUT_MS = 15000;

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
function fetchUpstream(url, { headers = {}, allowPrivate = false, method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method,
        headers,
        lookup: allowPrivate ? undefined : guardedLookup,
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
  if (method !== 'GET') {
    // Request bodies (game answers, JSON APIs). Many APIs also check Origin/Referer.
    if (incoming['content-type']) h['content-type'] = incoming['content-type'];
    if (incoming['content-length']) h['content-length'] = incoming['content-length'];
    if (target) { h.origin = target.origin; h.referer = target.origin + '/'; }
  }
  return h;
}

module.exports = { parseTarget, fetchUpstream, buildUpstreamHeaders };
