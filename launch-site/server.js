'use strict';
// Minimal browser-in-a-page server. No dependencies, Node 18+.
//
//   /                 the launcher UI (public/index.html)
//   /_app/*           static assets for the UI and the injected shim
//   /api/check?url=   quick reachability check used by the UI
//   /p/~<token>/...   the route (token = encoded origin; /p/<url> also works): fetches the site, rewrites it, strips frame-blocking headers

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { pipeline, Transform } = require('node:stream');

const { parseTarget, fetchUpstream, buildUpstreamHeaders } = require('./lib/upstream');
const { guardedLookup } = require('./lib/guard');
const { createLockout } = require('./lib/lockout');
const { rewriteHtml, rewriteCss } = require('./lib/rewrite');
const { makeMatcher } = require('./lib/blocklist');
const { createDebugLog, redactQuery } = require('./lib/debuglog');
const { PAGE_HTML: DEBUG_HTML, PAGE_JS: DEBUG_JS } = require('./lib/debugui');

// CROSS_SITE_COOKIES=1 lets the site work when another page frames it (the standalone .html file).
// Cookies then use SameSite=None, which needs https, so it only applies on https. Off by default:
// with it on, other websites can send your signed-in browser's cookie to this server.
const crossSite = (secure) => process.env.CROSS_SITE_COOKIES === '1' && !!secure;
const sameSite = (secure) => (crossSite(secure) ? 'SameSite=None' : 'SameSite=Lax');
const { parsePasswords } = require('./lib/config');
const { configure, tokenFor, originFromToken, encodeRoute, decodeRoute, isRoute, originFromRouted, unb64 } = require('./lib/route');
const { siteKey, toBrowserCookie, cookieHeaderFor, cookiesAllowed } = require('./lib/cookies');

const UI_DIR = path.join(__dirname, 'ui');
// Set NO_COOKIES=1 to turn the site cookie jar off.
const JAR_ON = !process.env.NO_COOKIES;
// Pages anyone may load without signing in. They only contain the Embed launcher,
// which loads sites straight from the visitor's browser, so nothing is routed.
// (app.js is just UI code; the guest page never calls the server.)
const GUEST_PAGE = '/_guest';
const GUEST_ASSETS = new Set(['/_app/style.css', '/_app/common.js', '/_app/app.js', '/_app/sites.js', '/_app/login.js', '/_app/guest.js', '/_app/fx.js']);
// Vercel caps non-streamed responses at 4.5 MB, so stay safely under that there.
// Usage safeguard: nothing bigger than this goes through the server (video, downloads, huge files).
// It keeps a free hosting plan from running out. MAX_RESPONSE_MB=0 turns the limit off.
const maxMbEnv = process.env.MAX_RESPONSE_MB;
const DEFAULT_MAX_RESPONSE_BYTES = (maxMbEnv !== undefined && maxMbEnv !== '' && Number.isFinite(Number(maxMbEnv)) ? Number(maxMbEnv) : 75) * 1024 * 1024;
// WebSockets need a server that stays running; Vercel's functions cannot hold one open.
// Anything that is not Vercel (your own computer, for local testing) is a normal long-running server and can hold them.
const WS_PROXY = !process.env.VERCEL;
// Hosts that put their own front door (and so their own address) in front of the app. Behind one, the visitor's
// address comes from x-forwarded-for. Also set TRUST_PROXY=1 on any other host that does the same.
const BEHIND_PROXY = !!(process.env.VERCEL || process.env.TRUST_PROXY);
// A public host: unlike your own computer, anyone can reach it, so it must never run without a password.
const PUBLIC_HOST = !!process.env.VERCEL;
const MAX_REWRITE_BYTES = (process.env.VERCEL ? 3.5 : 10) * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// Upstream headers that must not reach the browser (they block framing, set
// state on our origin, or no longer describe the body we send).
const DROP_HEADERS = new Set([
  'x-frame-options',
  'www-authenticate',
  'content-security-policy',
  'content-security-policy-report-only',
  'strict-transport-security',
  'set-cookie',
  'set-cookie2',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'permissions-policy',
  'report-to',
  'nel',
  'alt-svc',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'public-key-pins',
]);

// ---- keeping hosting usage low ------------------------------------------------
// Compress a body for the browser. Vercel bills the bytes that leave the function, so sending a rewritten page
// as brotli/gzip (instead of plain text) cuts that traffic by roughly four fifths for the price of a few
// milliseconds of CPU. Small bodies are not worth it.
function encodeBody(req, body, quality = 4) {
  if (body.length < 1024) return { body, encoding: '' };
  const accept = String(req.headers['accept-encoding'] || '');
  try {
    if (/\bbr\b/.test(accept)) {
      return { body: zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }), encoding: 'br' };
    }
    if (/\bgzip\b/.test(accept)) return { body: zlib.gzipSync(body, { level: 6 }), encoding: 'gzip' };
  } catch { /* send it plain */ }
  return { body, encoding: '' };
}
const addVary = (current, value) => (new RegExp('(^|,\\s*)' + value + '(,|$)', 'i').test(String(current || '')) ? current : [current, value].filter(Boolean).join(', '));

// Files in ui/ never change while a deployment is running, so each is read once. Their addresses in the pages
// carry a fingerprint (?v=...), which lets browsers (and, for the public ones, Vercel's cache) keep them for
// good instead of fetching them again on every page.
const fileVersions = new Map();
function assetVersion(name) {
  if (!fileVersions.has(name)) {
    let v = '';
    try { v = crypto.createHash('sha1').update(fs.readFileSync(path.join(UI_DIR, name))).digest('hex').slice(0, 10); } catch { /* missing file: no version */ }
    fileVersions.set(name, v);
  }
  return fileVersions.get(name);
}
const assetUrl = (name) => '/_app/' + name + (assetVersion(name) ? '?v=' + assetVersion(name) : '');
const staticCache = new Map();

// Returns a plain (req, res) request handler, usable by http.createServer or by
// a serverless platform such as Vercel.
// Visitors that say, in their User-Agent, that they are an AI crawler, an AI agent or browser
// automation are refused. This only stops the ones that announce themselves: an agent that
// drives your own normal browser looks like you and cannot be told apart. ALLOW_AUTOMATION=1
// turns the check off (for testing with headless browsers).
const AUTOMATION_UA = new RegExp([
  'headlesschrome', 'phantomjs', 'puppeteer', 'playwright', 'selenium', 'webdriver',
  'openclaw', 'clawdbot', 'moltbot',
  'gptbot', 'chatgpt-user', 'oai-searchbot', 'claudebot', 'claude-user', 'claude-searchbot', 'anthropic-ai',
  'perplexity', 'ccbot', 'bytespider', 'amazonbot', 'applebot-extended', 'meta-externalagent',
  'cohere-ai', 'diffbot', 'omgili', 'youbot', 'petalbot',
].join('|'), 'i');

function createHandler({ allowPrivate = false, password: passwordInput = '', maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } = {}) {
  // One password, or several (a list, or "one,two,three"). Each person can have their own.
  const passwords = Array.isArray(passwordInput) ? passwordInput.filter(Boolean) : parsePasswords(passwordInput);
  const password = passwords.length ? passwords[0] : ''; // the first one also seeds the address encryption key
  // The addresses of the sites you open are encrypted with a key made from the password
  // (or ROUTE_SECRET, if you set one). Without either, a random key is used until restart.
  const routeSecret = process.env.ROUTE_SECRET || password;
  if (routeSecret) configure(routeSecret);
  const opts = { allowPrivate };
  const blocker = makeMatcher(); // ad / tracking hosts that are answered without contacting them (lib/blocklist.js)

  function sendError(res, status, title, message) {
    res._launchNote = `${title}: ${message}`; // read by the debug log, if this is a debug login
    const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="launch-error" content="1">
<title>${title}</title><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#444;background:#fafafa}
main{max-width:30rem;padding:2rem}h1{font-size:1.1rem;margin:0 0 .5rem;color:#111}p{margin:0;line-height:1.5}</style>
<main><h1>${title}</h1><p>${message}</p></main>`;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  }

  // A page gets a readable message (the window offers "Try Embed instead", which costs the server
  // nothing); anything else, such as a video file, just gets a plain 413.
  function tooLarge(req, res) {
    res._launchNote = 'too large for the server';
    const mb = Math.round(maxResponseBytes / 1048576);
    const page = /text\/html/.test(String(req.headers.accept || '')) || /^(document|iframe)$/.test(String(req.headers['sec-fetch-dest'] || ''));
    if (page) return sendError(res, 413, 'Too large for the server', `This is bigger than ${mb} MB, which the server will not carry, to keep hosting usage down. Try Embed instead: it loads the site straight from your browser.`);
    res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('Too large for the server.');
  }

  function describeError(err) {
    switch (err.code) {
      case 'EINVALID':
        return [400, 'Invalid address', err.message];
      case 'EBLOCKED':
        return [403, 'Address not allowed', 'This address points to a private or internal network, which this browser refuses to open.'];
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return [502, 'Site not found', 'The domain could not be resolved. Check the spelling of the address.'];
      case 'ECONNREFUSED':
        return [502, 'Connection refused', 'The site did not accept the connection.'];
      case 'ETIMEDOUT':
        return [504, 'Timed out', 'The site took too long to respond.'];
      default:
        if (/certificate|SSL|TLS|ERR_/i.test(String(err.code) + err.message)) {
          return [502, 'Secure connection failed', 'The site\'s certificate or TLS setup could not be verified.'];
        }
        return [502, 'Could not load this site', 'The request failed. The site may block automated access or may not be supported.'];
    }
  }

  // ---- optional password: on-page sign-in form + session cookie ------------
  // No browser popup. Unauthenticated page loads get a login screen; a correct
  // login sets an HttpOnly cookie. HTTP Basic is still accepted (curl -u ...).
  const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
  const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
  // Every password has its own session token, so removing one from PASSWORD (and redeploying)
  // signs out only the people who used it.
  const tokenOf = (pw) => crypto.createHmac('sha256', pw).update('launch-session-v2').digest('hex');
  const sessionTokens = passwords.map(tokenOf);
  const matchPassword = (given) => { // index of the matching password, or -1 (checks all, no early exit)
    let hit = -1;
    passwords.forEach((pw, i) => { if (same(given, pw) && hit < 0) hit = i; });
    return hit;
  };
  const COOKIE = 'launch_session';

  // ---- debug sign-in ----------------------------------------------------------
  // Signing in with "<a working password>-debug" (so 1234-debug when 1234 works) gives the normal session plus a second
  // cookie that unlocks /_debug for that one login. It grants nothing else: the same access, the same limits, and the
  // log shows only that login's own requests, with no cookies, bodies, passwords or keys. The cookie is signed with
  // the password, so removing the password signs the debug login out too. Without any PASSWORD there is no debug login.
  // Off unless this deployment sets DEBUG_LOGIN=1, so only the deployments you choose have it. When off, "<password>-debug"
  // is just a wrong password and /_debug does not exist.
  const DEBUG_ON = process.env.DEBUG_LOGIN === '1';
  const DEBUG_COOKIE = 'launch_debug';
  const DEBUG_SUFFIX = '-debug';
  const debugLog = createDebugLog();
  const debugMac = (pw, id) => crypto.createHmac('sha256', pw).update('launch-debug-v1|' + id).digest('hex').slice(0, 32);
  function debugId(req) { // the id of a valid debug login, or '' (also '' when the normal sign-in is missing)
    if (!DEBUG_ON || !passwords.length) return '';
    const m = /(?:^|;\s*)launch_debug=([0-9a-f]{16})\.([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie || '');
    if (!m) return '';
    let ok = false;
    passwords.forEach((pw) => { if (same(m[2], debugMac(pw, m[1]))) ok = true; }); // checks all, no early exit
    return ok && authorised(req) ? m[1] : '';
  }

  function cookieValue(req) {
    const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([0-9a-f]+)').exec(req.headers.cookie || '');
    return m ? m[1] : '';
  }
  function authorised(req) {
    if (!passwords.length) return true;
    const c = cookieValue(req);
    if (c && sessionTokens.some((t) => same(c, t))) return true;
    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) return false;
    const supplied = Buffer.from(header.slice(6), 'base64').toString();
    const i = supplied.indexOf(':');
    return matchPassword(supplied.slice(i + 1)) >= 0; // HTTP Basic: the username part is ignored
  }
  const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/|\\)/.test(n) ? n : '/');

  function loginPage(res, { error = false, next = '/', waitMs = 0 } = {}) {
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const wait = Math.ceil(waitMs / 1000);
    res.writeHead(wait ? 429 : 401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(wait ? { 'retry-after': String(wait) } : {}) });
    // Only an empty shell: ui/login.js builds the form, so the markup is not readable in "view source".
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="robots" content="noindex,nofollow,noai,noimageai"><title>Sign in</title>
<script src="${assetUrl('fx.js')}"></script>
<script src="${assetUrl('common.js')}"></script>
<script src="${assetUrl('login.js')}" defer data-error="${error ? '1' : '0'}" data-wait="${wait}" data-next="${esc(next)}" data-guest="${GUEST_PAGE}"></script></head><body></body></html>`);
  }

  // Guessing limits (lib/lockout.js), per visitor address. Behind a proxy (Vercel, or TRUST_PROXY=1) the
  // address comes from x-forwarded-for; otherwise from the connection itself.
  const lockout = createLockout();
  function visitor(req) {
    if (BEHIND_PROXY) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (fwd) return fwd;
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function handleLogin(req, res) {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4096) return req.destroy();
      chunks.push(c);
    });
    req.on('end', () => {
      const f = new URLSearchParams(Buffer.concat(chunks).toString());
      const next = safeNext(f.get('next'));
      const who = visitor(req);
      const locked = lockout.wait(who);
      if (locked) return loginPage(res, { next, waitMs: locked }); // locked: not even the right password counts
      const given = f.get('password') || '';
      const exact = matchPassword(given);
      // Both checks always run, so a "-debug" attempt takes the same time as any other.
      const asDebug = matchPassword(DEBUG_ON && given.endsWith(DEBUG_SUFFIX) ? given.slice(0, -DEBUG_SUFFIX.length) : '');
      const debugLogin = exact < 0 && asDebug >= 0;
      const hit = exact >= 0 ? exact : asDebug;
      if (hit < 0) {
        const lockMs = lockout.fail(who);
        return setTimeout(() => loginPage(res, { error: !lockMs, next, waitMs: lockMs }), 600); // slow down guessing
      }
      lockout.clear(who);
      const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
      const cookies = [`${COOKIE}=${sessionTokens[hit]}; Path=/; HttpOnly; ${sameSite(secure)}${secure}`]; // no Max-Age: a session cookie, gone when the browser is closed, so the next visit asks for the password again
      if (debugLogin) {
        const id = crypto.randomBytes(8).toString('hex');
        cookies.push(`${DEBUG_COOKIE}=${id}.${debugMac(passwords[hit], id)}; Path=/; HttpOnly; ${sameSite(secure)}${secure}`);
      } else {
        cookies.push(`${DEBUG_COOKIE}=; Path=/; HttpOnly; ${sameSite(secure)}; Max-Age=0${secure}`); // a normal sign-in ends any debug login
      }
      res.writeHead(303, { location: next, 'set-cookie': cookies, 'cache-control': 'no-store' });
      res.end();
    });
  }

  // Log out: forget the session, and also every site cookie this browser holds for the sites
  // you opened, so the next person on this computer starts clean.
  function handleLogout(req, res) {
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return sendError(res, 403, 'Not allowed', 'Cross-site request refused.');
    const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
    const did = debugId(req);
    if (did) debugLog.clear(did);
    const names = new Set([COOKIE, DEBUG_COOKIE, 'launch_site']);
    for (const part of String(req.headers.cookie || '').split(';')) {
      const n = part.split('=')[0].trim();
      if (/^lbc_[0-9a-f]{8}_/.test(n)) names.add(n);
    }
    res.writeHead(204, {
      'set-cookie': [...names].map((n) => `${n}=; Path=/; HttpOnly; ${sameSite(secure)}; Max-Age=0${secure}`),
      'cache-control': 'no-store',
    });
    res.end();
  }

  // ---- static files --------------------------------------------------------
  // `isPublic`: files anyone may fetch (the sign-in and guest pages) can be shared by Vercel's cache; the rest are
  // kept by the browser only. A request with ?v=<fingerprint> is for exactly one version of the file, so it is
  // cached for a year; a request without it is always checked (a 304 answer costs almost nothing).
  function serveStatic(req, res, relPath, passwordHint = false, isPublic = false) {
    const file = path.normalize(path.join(UI_DIR, relPath));
    if (!file.startsWith(UI_DIR + path.sep)) return sendError(res, 404, 'Not found', 'No such file.');
    const key = file + (passwordHint ? '|pw' : '');
    const send = (entry) => {
      const versioned = /[?&]v=[0-9a-f]{6,}/.test(req.url);
      const headers = {
        'content-type': entry.type,
        etag: entry.etag,
        vary: 'Accept-Encoding',
        'cache-control': versioned ? `${isPublic ? 'public' : 'private'}, max-age=31536000, immutable` : 'private, no-cache',
      };
      if (String(req.headers['if-none-match'] || '').replace(/^W\//, '') === entry.etag) { res.writeHead(304, headers); return res.end(); }
      const enc = encodeBody(req, entry.body, 6);
      if (enc.encoding) headers['content-encoding'] = enc.encoding;
      headers['content-length'] = enc.body.length;
      res.writeHead(200, headers);
      res.end(enc.body);
    };
    const hit = staticCache.get(key);
    if (hit) return send(hit);
    fs.readFile(file, (err, data) => {
      if (err) return sendError(res, 404, 'Not found', 'No such file.');
      let body = data;
      if (path.extname(file) === '.html') {
        let text = String(data);
        // With a password set, the launcher page says so: each new tab then asks for the password again (see app.js).
        if (passwordHint) text = text.replace('<html lang="en"', '<html lang="en" data-pw="1"');
        body = Buffer.from(text.replace(/(["'])\/_app\/([\w.-]+\.(?:js|css))\1/g, (m, q, name) => q + assetUrl(name) + q));
      }
      const entry = {
        body,
        type: MIME[path.extname(file)] || 'application/octet-stream',
        etag: '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 20) + '"',
      };
      staticCache.set(key, entry);
      send(entry);
    });
  }

  // ---- /api/check ----------------------------------------------------------
  async function handleCheck(req, res, requestUrl) {
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      let raw = requestUrl.searchParams.get('url') || '';
      const tok = requestUrl.searchParams.get('t'); // the launcher sends the URL encoded, not readable
      if (tok) { try { raw = unb64(tok); } catch { raw = ''; } }
      const target = parseTarget(raw, opts);
      const up = await fetchUpstream(target, { headers: buildUpstreamHeaders(req.headers), allowPrivate });
      up.destroy(); // headers are enough
      // `route` is the encrypted address the window should load; the browser cannot build it itself.
      json(200, { ok: true, status: up.statusCode, contentType: up.headers['content-type'] || '', route: encodeRoute(target.href) });
    } catch (err) {
      const [, title, message] = describeError(err);
      json(200, { ok: false, error: title, message });
    }
  }

  // ---- debug log (only for a debug sign-in) -------------------------------------
  function watch(req, res, id, target) {
    const t0 = Date.now();
    let bytes = 0;
    const write = res.write, end = res.end;
    res.write = function (chunk, ...a) { if (chunk && typeof chunk !== 'function') bytes += Buffer.byteLength(chunk); return write.call(this, chunk, ...a); };
    res.end = function (chunk, ...a) { if (chunk && typeof chunk !== 'function') bytes += Buffer.byteLength(chunk); return end.call(this, chunk, ...a); };
    res.on('close', () => {
      const blocked = !!res.getHeader('x-launch-blocked');
      debugLog.add(id, {
        t: t0,
        kind: blocked ? 'blocked' : 'request',
        method: req.method,
        host: target.hostname,
        path: target.pathname + redactQuery(target.search),
        status: res.statusCode,
        ms: Date.now() - t0,
        bytes,
        type: String(res.getHeader('content-type') || '').split(';')[0],
        note: res._launchNote || (res.writableFinished ? '' : 'connection closed early'),
      });
    });
  }

  function describeUrl(u, pageHost) { // a routed address from the page -> the real site and path, with query values removed
    try {
      const p = new URL(String(u), 'http://x.invalid');
      if (isRoute(p.pathname)) {
        const t = new URL(decodeRoute(p.pathname + p.search));
        return { host: t.hostname, path: t.pathname + redactQuery(t.search) };
      }
      // Not routed: the page's own site (a root-relative address the launcher sends on to it).
      return { host: pageHost || '(launcher)', path: p.pathname };
    } catch { return { host: '(unknown)', path: '' }; }
  }

  function handleDebug(req, res, pathname, id) {
    const plain = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow' };
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return sendError(res, 403, 'Not allowed', 'Cross-site request refused.');
    if (req.method === 'GET' && pathname === '/_debug') {
      res.writeHead(200, { ...plain, 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
      return res.end(DEBUG_HTML);
    }
    if (req.method === 'GET' && pathname === '/_debug/app.js') {
      res.writeHead(200, { ...plain, 'content-type': 'text/javascript; charset=utf-8' });
      return res.end(DEBUG_JS);
    }
    if (req.method === 'GET' && pathname === '/_debug/log') {
      res.writeHead(200, { ...plain, 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        now: Date.now(),
        started: debugLog.started,
        config: { blockTrackers: process.env.BLOCK_TRACKERS !== '0', blockAds: process.env.BLOCK_ADS === '1', websockets: WS_PROXY, maxResponseMB: Math.round(maxResponseBytes / 1048576) },
        entries: debugLog.list(id),
      }));
    }
    if (req.method === 'POST' && pathname === '/_debug/clear') {
      debugLog.clear(id);
      res.writeHead(204, plain);
      return res.end();
    }
    if (req.method === 'POST' && pathname === '/_debug/report') { // errors seen by the page itself (script errors, files that failed to load)
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 4096) return req.destroy(); chunks.push(c); });
      req.on('end', () => {
        try {
          const r = JSON.parse(Buffer.concat(chunks).toString());
          const page = describeUrl(r.page);
          let note;
          if (r.k === 'resource') {
            const u = describeUrl(r.url, page.host);
            note = `${String(r.tag || 'file').toLowerCase()} failed to load: ${u.host}${u.path}`;
          } else if (r.k === 'frame-outside') {
            const u = describeUrl(r.url, page.host);
            note = `frame points straight at the real site, not through Launch: ${u.host}${u.path}`;
          } else {
            const sd = r.src ? describeUrl(r.src, page.host) : null;
            const where = sd ? ` (${sd.host}${sd.path}${r.line ? ':' + Number(r.line) : ''})` : '';
            note = `${['error', 'rejection', 'console'].includes(r.k) ? r.k : 'report'}: ${String(r.msg || '').slice(0, 250)}${where}`;
          }
          debugLog.add(id, { kind: 'page', host: page.host, path: page.path, note }, { report: true });
        } catch { /* ignore a malformed report */ }
        res.writeHead(204, plain);
        res.end();
      });
      return;
    }
    return sendError(res, 404, 'Not found', 'No such page.');
  }

  // ---- /p/<url> ------------------------------------------------------------
  async function handleRoute(req, res, rawTarget) {
    const dbgId = debugId(req);
    let target;
    try {
      target = parseTarget(rawTarget, opts);
    } catch (err) {
      const [status, title, message] = describeError(err);
      if (dbgId) debugLog.add(dbgId, { method: req.method, host: '(invalid address)', status, note: `${title}: ${message}` });
      return sendError(res, status, title, message);
    }
    if (dbgId) watch(req, res, dbgId, target);

    // Ad and tracking hosts are answered on the spot: nothing is fetched and nothing is sent back. A script gets an
    // error (as with an ad blocker), anything else an empty answer. Only a window opened directly on such a host
    // (the address typed into the launcher) is let through.
    if (req.headers['sec-fetch-dest'] !== 'document' && blocker.matches(target.hostname, target.pathname)) {
      if (req.method !== 'GET' && req.method !== 'HEAD') req.resume();
      const script = req.headers['sec-fetch-dest'] === 'script';
      res._launchNote = 'blocked (analytics, tracker or ad list)';
      res.writeHead(script ? 403 : 204, { 'cache-control': 'private, max-age=86400', 'x-launch-blocked': '1' });
      return res.end();
    }

    const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
    const jar = JAR_ON && cookiesAllowed(req, target);
    const key = siteKey(target.hostname);

    // Usage safeguard (uploads): refuse an oversized request before anything is sent on.
    if (maxResponseBytes && Number(req.headers['content-length'] || 0) > maxResponseBytes) return tooLarge(req, res);

    let up;
    try {
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      up = await fetchUpstream(target, {
        headers: buildUpstreamHeaders(req.headers, target, method, jar ? cookieHeaderFor(req.headers.cookie, key) : ''),
        allowPrivate,
        method,
        body: method === 'GET' ? null : req,
      });
    } catch (err) {
      const [status, title, message] = describeError(err);
      return sendError(res, status, title, message);
    }
    res.on('close', () => { if (!res.writableEnded) up.destroy(); });

    const headers = {};
    for (const [k, v] of Object.entries(up.headers)) if (!DROP_HEADERS.has(k)) headers[k] = v;
    headers['referrer-policy'] = 'same-origin';

    // The site's cookies go into the browser-side jar under a prefixed name.
    if (jar) {
      const jarCookies = [].concat(up.headers['set-cookie'] || [])
        .map((c) => toBrowserCookie(c, key, !!secure, crossSite(secure)))
        .filter(Boolean);
      if (jarCookies.length) headers['set-cookie'] = jarCookies;
    }

    // Routed content must never be stored by a shared cache (a CDN). Those caches
    // key on the URL alone, so a cached page could be served to someone who has
    // not passed the password check. Force "private" and drop CDN-specific headers.
    for (const h of ['cdn-cache-control', 'vercel-cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control']) {
      delete headers[h];
    }
    let cc = String(headers['cache-control'] || '')
      .replace(/\bpublic\b,?\s*/gi, '')
      .replace(/,?\s*s-maxage=\d+/gi, '')
      .replace(/^[,\s]+|[,\s]+$/g, '');
    if (!cc) cc = 'no-cache';
    headers['cache-control'] = /\bprivate\b/i.test(cc) ? cc : `private, ${cc}`;

    // Redirects: send the browser to the routed form of the new location.
    if (up.statusCode >= 300 && up.statusCode < 400 && headers.location) {
      try {
        headers.location = encodeRoute(new URL(headers.location, target).href);
      } catch {
        /* leave as is */
      }
      res.writeHead(up.statusCode, headers);
      up.resume();
      return res.end();
    }

    const type = String(up.headers['content-type'] || '').toLowerCase();
    const isHtml = /text\/html|application\/xhtml\+xml/.test(type);
    const isCss = /text\/css/.test(type);

    if (!isHtml && !isCss) {
      // Everything else (images, video, fonts, JS, JSON...) streams through untouched, up to the size limit.
      if (maxResponseBytes) {
        // The real size of the file: the whole length of a range request, or the content length.
        const range = /\/(\d+)\s*$/.exec(String(up.headers['content-range'] || ''));
        const total = range ? Number(range[1]) : Number(up.headers['content-length'] || 0);
        if (total > maxResponseBytes) { up.destroy(); return tooLarge(req, res); }
        let sent = 0; // and count what actually arrives, in case the size was not declared
        const counter = new Transform({
          transform(chunk, enc, cb) {
            sent += chunk.length;
            if (sent > maxResponseBytes) return cb(new Error('too large'));
            cb(null, chunk);
          },
        });
        res.writeHead(up.statusCode, headers);
        return pipeline(up, counter, res, () => {});
      }
      res.writeHead(up.statusCode, headers);
      return pipeline(up, res, () => {});
    }

    // HTML / CSS: buffer, decompress, rewrite.
    const encoding = String(up.headers['content-encoding'] || '').toLowerCase();
    let stream = up;
    if (encoding === 'gzip' || encoding === 'x-gzip') stream = up.pipe(zlib.createGunzip());
    else if (encoding === 'deflate') stream = up.pipe(zlib.createInflate());
    else if (encoding === 'br') stream = up.pipe(zlib.createBrotliDecompress());

    const chunks = [];
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      up.destroy();
      if (res.headersSent) return res.destroy();
      const [status, title, message] = err ? describeError(err) : [413, 'Page too large', 'This page is too large to display.'];
      sendError(res, status, title, message);
    };
    stream.on('data', (c) => {
      size += c.length;
      if (size > MAX_REWRITE_BYTES) return fail(null);
      chunks.push(c);
    });
    stream.on('error', fail);
    stream.on('end', () => {
      if (failed) return;
      const charsetMatch = /charset=([\w-]+)/i.exec(type);
      const label = (charsetMatch ? charsetMatch[1] : 'utf-8').toLowerCase();
      let text;
      try {
        text = new TextDecoder(label).decode(Buffer.concat(chunks));
      } catch {
        text = Buffer.concat(chunks).toString('utf8');
      }
      const out = isHtml ? rewriteHtml(text, target.href, { ws: WS_PROXY, debug: !!dbgId }) : rewriteCss(text, target.href);
      res._launchNote = (isHtml ? 'page' : 'stylesheet') + ' rewritten';
      delete headers['content-encoding'];
      delete headers['content-length'];
      delete headers['content-range'];
      delete headers['accept-ranges'];
      headers['content-type'] = (isHtml ? 'text/html' : 'text/css') + '; charset=utf-8';
      const enc = encodeBody(req, Buffer.from(out, 'utf8'));
      const body = enc.body;
      if (enc.encoding) headers['content-encoding'] = enc.encoding;
      headers.vary = addVary(headers.vary, 'Accept-Encoding');
      headers['content-length'] = body.length;
      // Remember which site this window is on, for requests that lose their Referer.
      const ref = req.headers.referer || '';
      if (isHtml && (!/\/p\/(~|https?:)/.test(ref) || req.headers['sec-fetch-user'] === '?1')) {
        headers['set-cookie'] = [].concat(headers['set-cookie'] || [],
          `launch_site=${tokenFor(target.origin)}; Path=/; HttpOnly; ${sameSite(secure)}; Max-Age=86400${secure}`);
      }
      res.writeHead(up.statusCode === 206 ? 200 : up.statusCode, headers);
      res.end(body);
    });
  }

  // ---- WebSockets (live chat, real-time widgets) ------------------------------
  // The page's script sends them to /p/~<token>/... like everything else; here the connection is
  // opened to the real site and the two sockets are joined. Same rules as any other request:
  // signed in, from our own pages only, private addresses blocked, only that site's cookies.
  function handleUpgrade(req, socket, head) {
    const refuse = (code, text) => {
      try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* already gone */ }
      socket.destroy();
    };
    socket.on('error', () => socket.destroy());
    if (!WS_PROXY) return refuse(501, 'Not Implemented');
    if (!authorised(req)) return refuse(401, 'Unauthorized');
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) return refuse(400, 'Bad Request');
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite && fetchSite !== 'same-origin') return refuse(403, 'Forbidden');
    if (!isRoute(req.url.split('?')[0])) return refuse(404, 'Not Found');
    const raw = decodeRoute(req.url);
    let target;
    try { target = parseTarget(raw || '', opts); } catch { return refuse(400, 'Bad Request'); }

    const jar = JAR_ON && cookiesAllowed(req, target);
    const cookie = jar ? cookieHeaderFor(req.headers.cookie, siteKey(target.hostname)) : '';
    const headers = {
      host: target.host,
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-key': req.headers['sec-websocket-key'],
      'sec-websocket-version': req.headers['sec-websocket-version'] || '13',
      origin: target.origin,
      'user-agent': req.headers['user-agent'] || 'Mozilla/5.0',
      'accept-language': req.headers['accept-language'] || 'en',
    };
    if (req.headers['sec-websocket-protocol']) headers['sec-websocket-protocol'] = req.headers['sec-websocket-protocol'];
    if (cookie) headers.cookie = cookie;

    const lib = target.protocol === 'https:' ? https : http;
    const up = lib.request(target, { method: 'GET', headers, lookup: allowPrivate ? undefined : guardedLookup });
    up.setTimeout(40000, () => up.destroy());
    up.on('upgrade', (res, upSocket, upHead) => {
      upSocket.on('error', () => socket.destroy());
      socket.on('close', () => upSocket.destroy());
      upSocket.on('close', () => socket.destroy());
      const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
      if (res.headers['sec-websocket-accept']) lines.push('Sec-WebSocket-Accept: ' + res.headers['sec-websocket-accept']);
      if (res.headers['sec-websocket-protocol']) lines.push('Sec-WebSocket-Protocol: ' + res.headers['sec-websocket-protocol']);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (upHead && upHead.length) socket.write(upHead);
      if (head && head.length) upSocket.write(head);
      upSocket.setTimeout(0); socket.setTimeout(0);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      // Node keeps a half-closed upgraded socket open: when either side hangs up, close both after
      // a moment (long enough for the last frames to go through), so no connection is left behind.
      const hangUp = () => setTimeout(() => { socket.destroy(); upSocket.destroy(); }, 1000).unref();
      socket.on('end', hangUp);
      upSocket.on('end', hangUp);
    });
    up.on('response', (res) => { res.resume(); refuse(502, 'Bad Gateway'); }); // the site said no
    up.on('error', () => refuse(502, 'Bad Gateway'));
    socket.on('close', () => up.destroy());
    up.end();
  }

  // ---- router ----------------------------------------------------------------
  const handler = (req, res) => {
    // Ask crawlers and AI tools not to index, train on, or use anything here.
    res.setHeader('x-robots-tag', 'noindex, nofollow, noarchive, noai, noimageai');
    if (process.env.ALLOW_AUTOMATION !== '1' && AUTOMATION_UA.test(req.headers['user-agent'] || '')) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('Not available.');
    }
    if (passwords.length && req.method === 'POST' && req.url.split('?')[0] === '/_login') return handleLogin(req, res);
    if (req.method === 'POST' && req.url.split('?')[0] === '/_logout') return handleLogout(req, res);
    // Guest page + its assets: no sign-in needed, and nothing here touches the server.
    if (req.method === 'GET') {
      const p = req.url.split('?')[0];
      if (p === GUEST_PAGE) return serveStatic(req, res, 'guest.html', false, true);
      if (GUEST_ASSETS.has(p)) return serveStatic(req, res, p.slice('/_app/'.length), false, true);
    }
    if (!authorised(req)) {
      // Page loads get the sign-in screen; scripts/images/API calls just get a plain 401 (no popup).
      if (req.method === 'GET' && /text\/html/.test(req.headers.accept || '')) {
        return loginPage(res, { next: safeNext(req.url), waitMs: lockout.wait(visitor(req)) });
      }
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('Sign in required');
    }
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      return sendError(res, 405, 'Not supported', 'This request method is not supported.');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // Writes may only come from our own pages, so another website cannot use
      // your logged-in browser to push requests through this server.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') {
        return sendError(res, 403, 'Blocked', 'Cross-site write requests are not allowed.');
      }
    }

    const requestUrl = new URL(req.url, 'http://localhost');
    const pathname = requestUrl.pathname;

    // Debug page and its helpers: only for a debug sign-in. For everyone else this falls through, so it behaves
    // exactly like any other address that does not exist.
    if (pathname === '/_debug' || pathname.startsWith('/_debug/')) {
      const did = debugId(req);
      if (did) return handleDebug(req, res, pathname, did);
    }

    // Site route. The target is everything after "/p/", query string included.
    // Only "/p/<scheme>:" counts; a site's own "/p/123" falls through to the Referer fallback.
    if (isRoute(pathname)) {
      const rest = decodeRoute(req.url);
      if (rest) return handleRoute(req, res, rest);
    }

    // A quick "what is this running on" check, for signed-in visitors only. No secrets: just which host it is and
    // which features that host allows.
    if (pathname === '/_status' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' });
      return res.end(JSON.stringify({
        runningOn: process.env.VERCEL ? 'Vercel' : 'a normal Node server',
        liveConnections_webSockets: WS_PROXY ? 'on' : 'off (not possible on Vercel)',
        biggestPageMB: MAX_REWRITE_BYTES / 1048576,
        biggestFileMB: maxResponseBytes ? Math.round(maxResponseBytes / 1048576) : 'no limit',
        trackersBlocked: process.env.BLOCK_TRACKERS !== '0',
        adsBlocked: process.env.BLOCK_ADS === '1',
        debugSignIn: DEBUG_ON ? 'on' : 'off',
        node: process.version,
        runningForSeconds: Math.round(process.uptime()),
      }, null, 2));
    }

    if (pathname === '/api/check') return handleCheck(req, res, requestUrl);

    // The in-page shim asks for the encrypted token of an origin it has not seen yet.
    if (pathname === '/_enc') {
      const o = requestUrl.searchParams.get('o') || '';
      const ok = /^https?:\/\/[^/?#\s]+$/i.test(o);
      res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(ok ? { t: tokenFor(new URL(o).origin) } : { error: 'bad origin' }));
    }

    if (pathname.startsWith('/_app/')) return serveStatic(req, res, pathname.slice('/_app/'.length));

    // A routed page asked for a root-relative URL we could not rewrite
    // (e.g. a script did img.src = "/logo.png"). Use the Referer to send it
    // to the right place on the original site.
    const referer = req.headers.referer || '';
    const refOrigin = originFromRouted(referer);
    if (refOrigin) {
      res.writeHead(307, { location: encodeRoute(refOrigin + req.url), 'cache-control': 'no-store' });
      return res.end();
    }

    // No usable Referer (sendBeacon, no-referrer fetches...): use the site this window is on.
    const last = /(?:^|;\s*)launch_site=([^;]+)/.exec(req.headers.cookie || '');
    if (last && pathname !== '/') {
      try {
        const origin = originFromToken(last[1]); // the cookie holds the encrypted token, not the site
        if (origin) {
          res.writeHead(307, { location: encodeRoute(origin + req.url), 'cache-control': 'no-store' });
          return res.end();
        }
      } catch { /* ignore a bad cookie */ }
    }

    if (pathname === '/') return serveStatic(req, res, 'index.html', passwords.length > 0);
    sendError(res, 404, 'Not found', 'No such page.');
  };
  handler.upgrade = handleUpgrade; // for server.on('upgrade', ...); used when running as a normal Node server
  return handler;
}

function createServer(options) {
  const handler = createHandler(options);
  const server = http.createServer(handler);
  server.on('upgrade', handler.upgrade);
  return server;
}

module.exports = { createServer, createHandler };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const { password } = require('./lib/config').readConfig();
  if (PUBLIC_HOST && !parsePasswords(password).length) {
    // Same safety as the Vercel entry point: without PASSWORD, refuse to serve anything instead of becoming an open relay.
    const msg = 'Not configured: set the PASSWORD environment variable in your Vercel project (Settings, Environment Variables), then redeploy.';
    console.error('launch: ' + msg);
    http.createServer((req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(msg);
    }).listen(port, host);
  } else {
    createServer({ password }).listen(port, host, () => {
      console.log(`Launch is running on http://localhost:${port}${password ? ' (password protected)' : ''}`);
    });
  }
}
