'use strict';
// Ad, ad-sync and tracking hosts that are never worth carrying through the server.
//
// A single game page can fire hundreds of these (cookie syncs, pixels, bidding calls). Each one costs a server
// request and upstream traffic, and none of them is needed for the page to work. Blocking them behaves like an
// ad blocker: scripts and images fail to load, fetch/XHR calls fail, and pages already cope with that.
//
// Two layers use the same list:
//   - in the page (clientSource): the call is stopped before it ever reaches the server, so it costs nothing;
//   - on the server (isBlocked): whatever still gets through (tags written as plain HTML, for example)
//     is answered at once, without contacting the site.
//
// Settings (environment variables):
//   (default)          only analytics and cookie-sync traffic is blocked; ads are left alone
//   BLOCK_TRACKERS=0   let analytics and cookie-sync traffic through too
//   BLOCK_ADS=1        also block ad networks (saves the most usage, but some sites need their ads)
//   BLOCK_HOSTS=a.com,b.com   extra hosts to block (the host and everything under it)
//   ALLOW_HOSTS=a.com         hosts never to block, even if listed here

// Analytics and cookie syncing only: nothing a visitor can see, and nothing an ad needs in order to show.
const TRACKERS = [
  'google-analytics.com', 'analytics.google.com', 'cloudflareinsights.com', 'scorecardresearch.com', 'quantserve.com',
  'quantcount.com', 'hotjar.com', 'hotjar.io', 'clarity.ms',
  'mixpanel.com', 'fullstory.com', 'nr-data.net', 'omtrdc.net',
  'demdex.net', 'krxd.net', 'bluekai.com', 'bkrtx.com',
  'agkn.com', 'exelator.com', 'visualwebsiteoptimizer.com',
];

// Ad networks, exchanges and ad delivery. Off unless BLOCK_ADS=1.
const ADS = [
  // bidding, identity, verification and tag-loading services that ads depend on
  'googletagmanager.com', 'googletagservices.com', 'adtrafficquality.google',
  'crwdcntrl.net', 'rlcdn.com', 'id5-sync.com', 'adsrvr.org', 'tapad.com', 'hadronid.net', 'intentiq.com', 'mathtag.com', 'everesttech.net', 'rfihub.com', '33across.com', 'lijit.com', 'ad-score.com', 'optable.co', 'omnitagjs.com', 'ipredictive.com', 'bidswitch.net', 'casalemedia.com', 'adform.net', 'adroll.com', 'moatads.com', 'adsafeprotected.com', 'doubleverify.com', 'iasds01.com', 'permutive.com', 'permutive.app', 'liadm.com', 'ml314.com', 'sitescout.com',
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'adservice.google.com',
  'amazon-adsystem.com', 'adnxs.com', 'rubiconproject.com', 'pubmatic.com', 'openx.net', 'criteo.com',
  'criteo.net', 'taboola.com', 'outbrain.com', '3lift.com', 'triplelift.com', 'gumgum.com', 'media.net',
  'richaudience.com', 'inmobi.com', '360yield.com', 'flashtalking.com', 'serving-sys.com',
  'smartadserver.com', 'teads.tv', 'yieldmo.com', 'onetag-sys.com', 'sovrn.com', 'indexww.com',
  'contextweb.com', 'sharethrough.com', 'ad.gt', 'adrecover.com', 'html-load.cc', 'fastclick.net',
  'durationmedia.net', 'intergient.com', 'playwire.com', 'ccgateway.net', 'adsco.re', 'adspsp.com',
  'mgid.com', 'revcontent.com', 'popads.net', 'propellerads.com', 'adcash.com', 'exoclick.com',
  'juicyads.com', 'trafficjunky.net', 'bidr.io', 'kargo.com', 'unrulymedia.com', 'connatix.com',
  'springserve.com', 'spotxchange.com', 'spotx.tv', 'adition.com', 'seedtag.com', 'sspinc.io',
  'improvedigital.com', 'loopme.me', 'smaato.net', 'mopub.com', 'applovin.com', 'unityads.unity3d.com',
];

const norm = (s) => String(s || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
const list = (v) => String(v || '').split(/[,\s]+/).map(norm).filter(Boolean);

/** The hosts to block with the given settings. */
function activeHosts(env = process.env) {
  const out = new Set();
  if (env.BLOCK_TRACKERS !== '0') TRACKERS.forEach((d) => out.add(d));
  if (env.BLOCK_ADS === '1') ADS.forEach((d) => out.add(d));
  list(env.BLOCK_HOSTS).forEach((d) => out.add(d));
  list(env.ALLOW_HOSTS).forEach((d) => out.delete(d));
  return out;
}

// Cloudflare's own page-speed beacon. It lives on every site that uses Cloudflare, so it is matched by path.
const BEACON_PATH = /(?:^|\/)cdn-cgi\/rum\/?$/;

/** Is this host (or a parent domain of it) on the list? */
function makeMatcher(env = process.env) {
  const hosts = activeHosts(env);
  const allow = new Set(list(env.ALLOW_HOSTS));
  const beacons = env.BLOCK_TRACKERS !== '0';
  const matches = (hostname, pathname = '') => {
    const h = norm(hostname);
    if (!h) return false;
    if (beacons && pathname && BEACON_PATH.test(pathname)) return !allow.has(h);
    for (let d = h; d; ) {
      if (allow.has(d)) return false;
      if (hosts.has(d)) return true;
      const i = d.indexOf('.');
      d = i < 0 ? '' : d.slice(i + 1);
    }
    return false;
  };
  return { matches, hosts };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A small inline script for the page. It runs right after the proxy shim, so it sees the original address
 * of every call (the shim then rewrites the ones that get through). Everything is wrapped in try/catch:
 * if anything here fails, the page simply behaves as before.
 */
function clientSource(env = process.env) {
  const { hosts } = makeMatcher(env);
  const beacons = env.BLOCK_TRACKERS !== '0';
  if (!hosts.size && !beacons) return '';
  const re = hosts.size ? '(?:^|\\.)(?:' + [...hosts].sort().map(escapeRe).join('|') + ')$' : '$^';
  return (
    '(function(){try{' +
    'var R=new RegExp(' + JSON.stringify(re) + ',"i"),P=' + (beacons ? '/(?:^|\\/)cdn-cgi\\/rum\\/?$/' : '/$^/') + ';' +
    'function bad(u){try{if(!u)return false;var a=new URL(String(u.url||u),location.href);' +
    'return(a.protocol==="http:"||a.protocol==="https:")&&(R.test(a.hostname)||P.test(a.pathname))}catch(e){return false}}' +
    'function fail(e){setTimeout(function(){try{e.dispatchEvent(new Event("error"))}catch(x){}},0)}' +
    // fetch: reject, as an ad blocker would
    'var f=window.fetch;if(f)window.fetch=function(i){if(bad(i))return Promise.reject(new TypeError("Failed to fetch"));return f.apply(this,arguments)};' +
    // XMLHttpRequest: open on a dummy address, then report a network error instead of sending
    'var X=window.XMLHttpRequest&&XMLHttpRequest.prototype;if(X){var xo=X.open,xs=X.send;' +
    'X.open=function(m,u){if(bad(u)){this.__lb=1;return xo.call(this,"GET","data:,")}this.__lb=0;return xo.apply(this,arguments)};' +
    'X.send=function(){if(this.__lb){var x=this;try{Object.defineProperty(x,"readyState",{value:4,configurable:true});' +
    'Object.defineProperty(x,"status",{value:0,configurable:true})}catch(e){}' +
    'setTimeout(function(){["readystatechange","error","loadend"].forEach(function(t){try{x.dispatchEvent(new Event(t))}catch(e){}})},0);return}' +
    'return xs.apply(this,arguments)}}' +
    // sendBeacon: pretend it was queued
    'var sb=navigator.sendBeacon;if(sb)navigator.sendBeacon=function(u){if(bad(u))return true;return sb.apply(this,arguments)};' +
    // img / script / iframe addresses set from script
    'function guard(C,only){var p=C&&C.prototype,d=p&&Object.getOwnPropertyDescriptor(p,"src");if(!d||!d.set)return;' +
    'Object.defineProperty(p,"src",{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){' +
    'if(bad(v)){if(only==="iframe")return d.set.call(this,"about:blank");return fail(this)}d.set.call(this,v)}})}' +
    'guard(window.HTMLImageElement);guard(window.HTMLScriptElement);guard(window.HTMLIFrameElement,"iframe");' +
    'var sa=Element.prototype.setAttribute;Element.prototype.setAttribute=function(n,v){' +
    'if(String(n).toLowerCase()==="src"&&/^(IMG|SCRIPT|IFRAME)$/.test(this.tagName)&&bad(v)){' +
    'if(this.tagName==="IFRAME")return sa.call(this,n,"about:blank");return fail(this)}return sa.apply(this,arguments)};' +
    '}catch(e){}})();'
  );
}

module.exports = { makeMatcher, clientSource, activeHosts, TRACKERS, ADS };
