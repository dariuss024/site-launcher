'use strict';
// Rewrites HTML and CSS so that every sub-resource and link is routed back
// through the server at /p/~<encoded-origin>/<path> (see route.js). Regex-based on purpose: zero
// dependencies, good enough for a lightweight personal browser.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { siteKey } = require('./cookies');
const { PREFIX, encodeRoute, tokenFor } = require('./route');
const { clientSource } = require('./blocklist');

// The shim's address carries a short fingerprint of the file, so browsers can keep it for good (see
// serveStatic in server.js) and still pick up a new one the moment it changes.
let shimVersion = null;
function shimUrl() {
  if (shimVersion === null) {
    try {
      shimVersion = crypto.createHash('sha1').update(fs.readFileSync(path.join(__dirname, '..', 'ui', 'shim.js'))).digest('hex').slice(0, 10);
    } catch {
      shimVersion = '';
    }
  }
  return '/_app/shim.js' + (shimVersion ? '?v=' + shimVersion : '');
}

let blockerCache = { key: null, src: '' };
function blockerScript() {
  const key = [process.env.BLOCK_TRACKERS, process.env.BLOCK_ADS, process.env.BLOCK_HOSTS, process.env.ALLOW_HOSTS].join('|');
  if (blockerCache.key !== key) {
    const src = clientSource();
    blockerCache = { key, src: src ? `<script>${src}</script>` : '' };
  }
  return blockerCache.src;
}

// A page that sets location.href / assign / replace to the real site's full address would leave Launch (the browser
// does not let any script intercept those calls). The Navigation API does allow cancelling such a move, so we send
// the window to the same address through Launch instead. This is what made games say "refused to connect".
const NAV_GUARD = '<script>(function(){try{var nv=window.navigation;if(!nv||!nv.addEventListener)return;' +
  'nv.addEventListener("navigate",function(e){try{if(!e.cancelable||e.formData||e.downloadRequest!==null&&e.downloadRequest!==undefined||e.navigationType==="traverse"||e.navigationType==="reload")return;' +
  'var u=new URL(e.destination.url);if(!/^https?:$/.test(u.protocol)||u.origin===location.origin)return;' +
  'e.preventDefault();fetch("/_enc?o="+encodeURIComponent(u.origin),{credentials:"same-origin"}).then(function(r){return r.json()}).then(function(j){' +
  'if(j&&j.t)location.replace("/p/~"+j.t+u.pathname+u.search+u.hash)}).catch(function(){})}catch(x){}})}catch(x){}})();</script>';

const SKIP = /^(javascript:|data:|mailto:|tel:|blob:|about:|#)/i;

function escapeAttr(s) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}
function decodeAttr(s) {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

/** Resolve `value` against `base` and return the routed path (or the input unchanged). */
function toRoute(value, base) {
  const v = value.trim();
  if (!v || SKIP.test(v)) return value;
  try {
    const abs = new URL(v, base);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return value;
    return encodeRoute(abs.href);
  } catch {
    return value;
  }
}

function rewriteSrcset(value, base) {
  return value
    .split(',')
    .map((part) => {
      const t = part.trim();
      if (!t) return t;
      const [url, ...rest] = t.split(/\s+/);
      return [toRoute(url, base), ...rest].join(' ');
    })
    .join(', ');
}

function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(["']?)(.*?)\1\s*\)/gi, (m, q, u) => `url(${q}${toRoute(u, base)}${q})`)
    .replace(/@import\s+(["'])(.*?)\1/gi, (m, q, u) => `@import ${q}${toRoute(u, base)}${q}`);
}

/** <script type="importmap">{"imports":{"lib":"https://cdn/x.js"}}</script> */
function rewriteImportMap(tag, base) {
  return tag.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/i, (m, open, body, close) => {
    try {
      const map = JSON.parse(body);
      const fix = (o) => {
        for (const k of Object.keys(o || {})) {
          if (typeof o[k] === 'string') o[k] = toRoute(o[k], base);
          else if (o[k] && typeof o[k] === 'object') fix(o[k]);
        }
      };
      fix(map.imports);
      if (map.scopes) {
        const scopes = {};
        for (const [scope, mapping] of Object.entries(map.scopes)) {
          fix(mapping);
          scopes[toRoute(scope, base)] = mapping;
        }
        map.scopes = scopes;
      }
      return open + JSON.stringify(map).replace(/</g, '\\u003c') + close;
    } catch {
      return m;
    }
  });
}

// For a debug sign-in only: tells the debug page about errors this document hits (script errors, files that fail to
// load, console.error). It keeps the browser's own sendBeacon, captured before the shim wraps anything, so the
// report goes straight to the launcher and is not routed to the site.
const DEBUG_CAPTURE = '<script>(function(){try{var sb=navigator.sendBeacon&&navigator.sendBeacon.bind(navigator),n=0;' +
  'function send(o){try{if(!sb||n++>60)return;o.page=location.pathname+location.search;sb("/_debug/report",new Blob([JSON.stringify(o)],{type:"text/plain"}))}catch(e){}}' +
  'addEventListener("error",function(e){var t=e.target;if(t&&t!==window&&t.tagName){send({k:"resource",tag:t.tagName,url:t.currentSrc||t.src||t.href||""})}' +
  'else send({k:"error",msg:e.message,src:e.filename,line:e.lineno})},true);' +
  'addEventListener("unhandledrejection",function(e){var r=e.reason;send({k:"rejection",msg:(r&&r.message)||String(r)})});' +
  'var ce=console.error;console.error=function(){try{send({k:"console",msg:Array.prototype.map.call(arguments,String).join(" ")})}catch(x){}return ce.apply(console,arguments)};' +
  'var seen={};setInterval(function(){try{var fs=document.querySelectorAll("iframe");for(var i=0;i<fs.length;i++){var u=fs[i].src;if(/^https?:/i.test(u)&&u.indexOf(location.origin)!==0&&!seen[u]){seen[u]=1;send({k:"frame-outside",url:u})}}}catch(e){}},1000);' +
  '}catch(e){}})();</script>';

function rewriteHtml(html, pageUrl, { ws = false, debug = false } = {}) {
  let base = new URL(pageUrl);
  let hadBase = false;

  // Honour <base href>, then remove it so it cannot bypass the server.
  const baseTag = html.match(/<base\s[^>]*?href\s*=\s*(["'])(.*?)\1[^>]*>/i);
  if (baseTag) {
    try {
      base = new URL(decodeAttr(baseTag[2]), pageUrl);
    } catch {
      /* ignore bad base */
    }
    html = html.replace(/<base\s[^>]*>/gi, '');
    hadBase = true;
  }

  // Protect inline <script> bodies from the attribute rewriting below.
  // Import maps are the exception: their addresses are routed so module imports stay on the server.
  const scripts = [];
  html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => {
    if (/^<script\b[^>]*type\s*=\s*["']?importmap/i.test(m)) m = rewriteImportMap(m, base);
    scripts.push(m);
    return `<!--@@script${scripts.length - 1}@@-->`;
  });

  // Meta CSP would block our injected shim and routed resources.
  html = html.replace(/<meta\s[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');

  // Integrity hashes break once we rewrite a resource, and nonces are moot. crossorigin stays: it decides how
  // a preload is matched to the request that uses it (dropping it caused "credentials mode does not match").
  html = html.replace(/\s(?:integrity|nonce)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Links, images, forms, media...
  html = html.replace(
    /(\s)(href|src|action|poster|formaction|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi,
    (m, sp, attr, dq, sq, uq) => {
      const raw = decodeAttr(dq ?? sq ?? uq ?? '');
      return `${sp}${attr}="${escapeAttr(toRoute(raw, base))}"`;
    },
  );
  html = html.replace(/(\s)(srcset|data-srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (m, sp, attr, dq, sq) => {
    return `${sp}${attr}="${escapeAttr(rewriteSrcset(decodeAttr(dq ?? sq), base))}"`;
  });

  // <meta http-equiv="refresh" content="0; url=...">
  html = html.replace(/(<meta\s[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*")([^"]*)(")/gi, (m, a, content, c) => {
    return a + content.replace(/(url\s*=\s*)(.+)$/i, (mm, k, u) => k + toRoute(decodeAttr(u), base)) + c;
  });

  // Keep navigation inside the embedded window.
  html = html.replace(/\starget\s*=\s*(?:"_blank"|'_blank'|_blank)/gi, ' target="_self"');

  // Inline CSS.
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, css, c) => a + rewriteCss(css, base) + c);
  html = html.replace(/(\sstyle\s*=\s*")([^"]*)(")/gi, (m, a, css, c) => a + escapeAttr(rewriteCss(decodeAttr(css), base)) + c);

  // Restore scripts.
  html = html.replace(/<!--@@script(\d+)@@-->/g, (m, i) => scripts[Number(i)]);

  // Small HTML fragments (a sidebar, a "1175,228" counter, an AJAX snippet) are not pages. Adding the shim to
  // them corrupts what the site's own code reads, so only full documents get the shim.
  const isDocument = /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]/i.test(html);
  if (!isDocument) return html;

  // Inject the runtime shim as early as possible.
  // data-o / data-r seed the shim with this page's origin and its encrypted token; the shim removes
  // both attributes as soon as it has read them.
  const pageOrigin = new URL(pageUrl).origin;
  const shim = `<script src="${shimUrl()}"${ws ? ' data-ws="1"' : ''} data-site="${siteKey(base.hostname)}" data-o="${escapeAttr(pageOrigin)}" data-r="${tokenFor(pageOrigin)}"></script>`;
  // The page's own <base href> was removed above (so it cannot point the browser at the original site). Scripts
  // that build addresses at run time ("Build/game.loader.js") still expect it, so put it back pointing at the
  // routed copy of the same folder.
  const blocker = blockerScript() + NAV_GUARD; // runs right after the shim, so it sees each call's original address
  const baseOut = hadBase ? `<base href="${escapeAttr(encodeRoute(base.href))}">` : '';
  if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m) => m + (debug ? DEBUG_CAPTURE : '') + baseOut + shim + blocker);
  else html = (debug ? DEBUG_CAPTURE : '') + baseOut + shim + blocker + html;

  // Game pages gated by an ad-network overlay (hidden "Play game" button, clicked by the ad script) never start
  // on our address, because the ad script only recognises the original domain. If the game is still waiting after
  // a few seconds and no overlay appeared, press the button for the visitor.
  if (/class\s*=\s*["'][^"']*\bCTAPlay\b/i.test(html)) {
    const assist =
      '<script>(function(){function go(){var c=document.getElementById("gameCanvas"),b=document.querySelector(".CTAPlay");' +
      'if(!c||!b||!c.hasAttribute("data-src"))return;' +
      'if(document.querySelector(".wgContent,.wgThumb,.wgPrerollCTA"))return;b.click()}' +
      'function arm(){setTimeout(go,2500)}' +
      'if(document.readyState==="complete")arm();else addEventListener("load",arm)})();</script>';
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, (m) => assist + m) : html + assist;
  }

  return html;
}

module.exports = { rewriteHtml, rewriteCss, toRoute, PREFIX };
