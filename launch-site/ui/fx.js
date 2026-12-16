/* Launch: smooth transitions.
 *
 * Loaded in <head> on every page (sign-in, URL page, guest page). It works on the pages the
 * (scrambled) app scripts build, without touching them:
 *
 *   1. Page fades. A new page fades in over 0.25s; the sign-in page and plain links fade out
 *      over 0.25s before the browser navigates.
 *   2. Screen fades. Switching between the URL page, Sites and the browser window fades the old
 *      screen out (0.25s), then fades the new one in (0.25s). The app still flips its `hidden`
 *      attributes exactly as before; we only keep the old screen on show for the fade.
 */
(function () {
  'use strict';

  var FADE = 250;   // ms, every fade
  var doc = document;
  var root = doc.documentElement;
  var reduce = false;
  try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* old browser */ }

  // ---- styles -------------------------------------------------------------------------------
  var css = [
    // Hide the page until the app has built it, then fade it in. The 0s/1.2s animation is a safety
    // net: if anything goes wrong the page still appears.
    'html.fx-pre body{opacity:0;animation:fx-failsafe 0s linear 1.2s forwards}',
    '@keyframes fx-failsafe{to{opacity:1}}',
    '@keyframes fx-in{from{opacity:0}to{opacity:1}}',
    '@keyframes fx-out{from{opacity:1}to{opacity:0}}',
    'body.fx-in{animation:fx-in ' + FADE + 'ms ease backwards}',
    'body.fx-leave{opacity:0;transition:opacity ' + FADE + 'ms ease}',
    // Screens. The old one stays on show (even though the app has set `hidden`) while it fades out.
    '.screen.fx-in{animation:fx-in ' + FADE + 'ms ease var(--fx-delay,0s) backwards}',
    '.screen.fx-out[hidden]{display:grid!important;position:fixed;inset:0;z-index:50;pointer-events:none;animation:fx-out ' + FADE + 'ms ease forwards}',
    '@media(prefers-reduced-motion:reduce){body.fx-in,.screen.fx-in{animation:none}body.fx-leave{transition:none}.screen.fx-out[hidden]{display:none!important}}',
  ].join('\n');
  var style = doc.createElement('style');
  style.textContent = css;
  (doc.head || root).appendChild(style);

  // ---- 1. page fade-in -----------------------------------------------------------------------
  var revealed = false;
  function reveal() {
    if (revealed) return;
    revealed = true;
    var body = doc.body;
    if (body && !reduce) {
      body.classList.add('fx-in');
      setTimeout(function () { body.classList.remove('fx-in'); }, FADE + 80);
    }
    root.classList.remove('fx-pre');
    watchScreens();
  }
  if (!reduce) root.classList.add('fx-pre');
  (function waitForContent() {
    function ready() { return doc.body && doc.body.firstElementChild; }
    if (ready()) return reveal();
    var mo = new MutationObserver(function () { if (ready()) { mo.disconnect(); reveal(); } });
    mo.observe(root, { childList: true, subtree: true });
    // Pages with nothing to build still show up.
    window.addEventListener('load', function () { setTimeout(function () { mo.disconnect(); reveal(); }, 150); });
  })();
  // Coming back with the browser's Back button can restore a faded-out page.
  window.addEventListener('pageshow', function (e) {
    if (e.persisted && doc.body) { doc.body.classList.remove('fx-leave'); leaving = false; }
  });

  // ---- page fade-out before navigating -------------------------------------------------------
  var leaving = false;
  function leave(go) {
    if (reduce) return go();
    if (leaving) return;
    leaving = true;
    doc.body.classList.remove('fx-in'); // a fade-in still running would override the fade-out
    void doc.body.offsetWidth;
    doc.body.classList.add('fx-leave');
    setTimeout(go, FADE);
  }
  // Sign-in form: fade out, then really send it.
  window.addEventListener('submit', function (e) { // bubbling: runs after the page's own handlers
    var f = e.target;
    if (e.defaultPrevented || !f || !f.getAttribute || !/\/_login/.test(f.getAttribute('action') || '')) return;
    e.preventDefault();
    leave(function () { HTMLFormElement.prototype.submit.call(f); });
  });
  // The "Skip" and "Sign in" links between the sign-in page and the guest page.
  doc.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
    var u;
    try { u = new URL(a.href, location.href); } catch (err) { return; }
    // Only the links between the sign-in page and the guest page; anything else behaves as before.
    if (u.origin !== location.origin || (u.pathname !== '/' && u.pathname !== '/_guest') || (u.pathname === location.pathname && u.search === location.search)) return;
    e.preventDefault();
    leave(function () { location.href = a.href; });
  });

  // ---- 2. screen fades (URL page / Sites / browser window) -----------------------------------
  var outTimers = new WeakMap();
  var inTimers = new WeakMap();
  var watching = false;
  function anyFadingOut(except) {
    var list = doc.querySelectorAll('.screen.fx-out');
    for (var i = 0; i < list.length; i++) if (list[i] !== except) return true;
    return false;
  }
  function watchScreens() {
    if (watching || reduce) return;
    watching = true;
    var mo = new MutationObserver(function (records) {
      var seen = [];
      var before = [];
      records.forEach(function (r) {
        var el = r.target;
        if (!el.classList || !el.classList.contains('screen')) return;
        if (seen.indexOf(el) < 0) { seen.push(el); before.push(r.oldValue !== null); }
      });
      var hiding = [], showing = [];
      seen.forEach(function (el, i) {
        var wasHidden = before[i];
        var isHidden = el.hasAttribute('hidden');
        if (wasHidden === isHidden) return;
        (isHidden ? hiding : showing).push(el);
      });
      // Old screens first, so the new one knows whether to wait for them.
      hiding.forEach(function (el) {
        clearTimeout(inTimers.get(el));
        el.classList.remove('fx-in');
        el.classList.add('fx-out');
        clearTimeout(outTimers.get(el));
        outTimers.set(el, setTimeout(function () { el.classList.remove('fx-out'); }, FADE + 30));
      });
      showing.forEach(function (el) {
        if (el.classList.contains('fx-out')) { // brought straight back while fading out
          clearTimeout(outTimers.get(el));
          el.classList.remove('fx-out');
        }
        var delay = anyFadingOut(el) ? FADE : 0;
        el.style.setProperty('--fx-delay', delay + 'ms');
        el.classList.remove('fx-in');
        void el.offsetWidth; // restart the animation if it was still running
        el.classList.add('fx-in');
        clearTimeout(inTimers.get(el));
        inTimers.set(el, setTimeout(function () { el.classList.remove('fx-in'); }, delay + FADE + 60));
      });
    });
    mo.observe(doc.body, { attributes: true, attributeFilter: ['hidden'], attributeOldValue: true, subtree: true });
  }

})();
