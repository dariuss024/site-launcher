'use strict';
// The debug page (/_debug). Served only to a debug sign-in; anyone else gets the same "not found" as for any
// other missing page. It is plain, readable code on purpose, and it only ever writes text with textContent, never
// HTML, because the lines it shows were written by other websites.

const PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Debug</title>
<style>
:root{color-scheme:light dark;--bg:#fafafa;--fg:#1d1d1f;--mut:#6e6e73;--line:#d8d8dc;--bad:#c62828;--warn:#b26a00;--ok:#2e7d32;--chip:#ececf0}
@media (prefers-color-scheme:dark){:root{--bg:#18181a;--fg:#ececf0;--mut:#9a9aa2;--line:#34343a;--bad:#ef6c6c;--warn:#e0a040;--ok:#6fbf73;--chip:#2a2a2e}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{padding:14px 16px;border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:10px;align-items:center}
h1{font-size:16px;margin:0 8px 0 0}
button,input[type=search]{font:inherit;padding:5px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg)}
button{cursor:pointer}label{color:var(--mut);display:inline-flex;gap:5px;align-items:center}
#meta{padding:10px 16px;color:var(--mut);border-bottom:1px solid var(--line)}
#wrap{overflow-x:auto;padding:0 8px 40px}table{border-collapse:collapse;width:100%;min-width:720px}
th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mut);font-weight:600;position:sticky;top:0;background:var(--bg)}
td.p{word-break:break-all}td.n{color:var(--mut)}.s4,.s5,.s0,.page{color:var(--bad);font-weight:600}.s3{color:var(--warn)}.s2{color:var(--ok)}
.chip{background:var(--chip);border-radius:4px;padding:0 6px;color:var(--mut)}#empty{padding:30px 16px;color:var(--mut)}
</style></head><body>
<header><h1>Debug</h1>
<label><input type="checkbox" id="prob"> Problems only</label>
<input type="search" id="q" placeholder="Filter (site, path, status)" size="26">
<button id="pause">Pause</button><button id="copy">Copy report</button><button id="copyall">Copy all</button><button id="clear">Clear</button></header>
<div id="meta"></div><div id="wrap"><table><thead><tr><th>Time</th><th>Status</th><th>Method</th><th>Site</th><th>Path</th><th>Time</th><th>Size</th><th>Note</th></tr></thead><tbody id="rows"></tbody></table><div id="empty" hidden></div></div>
<script src="/_debug/app.js"></script></body></html>`;

const PAGE_JS = `(function () {
  'use strict';
  var data = { entries: [], config: {}, started: 0, now: 0 };
  var paused = false;
  var $ = function (id) { return document.getElementById(id); };

  function isProblem(e) {
    return e.kind === 'page' || e.status >= 400 || e.status === 0 ||
      (e.kind !== 'blocked' && /error|too large|closed early/i.test(e.note));
  }
  function hms(t) { var d = new Date(t); return d.toTimeString().slice(0, 8); }
  function size(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  function visible() {
    var only = $('prob').checked, q = $('q').value.trim().toLowerCase();
    return data.entries.filter(function (e) {
      if (only && !isProblem(e)) return false;
      if (!q) return true;
      return (e.host + ' ' + e.path + ' ' + e.status + ' ' + e.note + ' ' + e.kind).toLowerCase().indexOf(q) >= 0;
    });
  }
  function cell(tr, text, cls) {
    var td = document.createElement('td');
    td.textContent = text; if (cls) td.className = cls;
    tr.appendChild(td); return td;
  }
  function render() {
    var list = visible(), rows = $('rows');
    rows.textContent = '';
    list.forEach(function (e) {
      var tr = document.createElement('tr');
      cell(tr, hms(e.t), 'n');
      var label = e.kind === 'page' ? 'page' : e.kind === 'blocked' ? 'blocked' : String(e.status || 'none');
      cell(tr, label, e.kind === 'page' ? 'page' : e.kind === 'blocked' ? 'n' : 's' + String(e.status).charAt(0));
      cell(tr, e.method, 'n'); cell(tr, e.host); cell(tr, e.path, 'p');
      cell(tr, e.kind === 'page' ? '' : e.ms + ' ms', 'n');
      cell(tr, e.kind === 'page' || e.kind === 'blocked' ? '' : size(e.bytes), 'n');
      cell(tr, e.note, 'p');
      rows.appendChild(tr);
    });
    var all = data.entries, bad = all.filter(isProblem).length, blk = all.filter(function (e) { return e.kind === 'blocked'; }).length;
    var c = data.config || {};
    $('meta').textContent = all.length + ' lines, ' + bad + ' problems, ' + blk + ' blocked. ' +
      'Server copy running since ' + hms(data.started) + '. ' +
      'Trackers ' + (c.blockTrackers ? 'blocked' : 'allowed') + ', ads ' + (c.blockAds ? 'blocked' : 'allowed') + '. ' +
      'This log is kept in the memory of one running copy of the server, so it can be short or empty after a pause.';
    var empty = $('empty');
    empty.hidden = list.length > 0;
    empty.textContent = all.length ? 'Nothing matches the filter.' : 'Nothing yet. Open a site in another tab (signed in with this debug login) and come back.';
  }
  function line(e) {
    if (e.kind === 'page') return hms(e.t) + ' PAGE  ' + e.host + e.path + '  ' + e.note;
    if (e.kind === 'blocked') return hms(e.t) + ' BLOCKED ' + e.method + ' ' + e.host + e.path + '  ' + e.note;
    return hms(e.t) + ' ' + e.method + ' ' + e.status + ' ' + e.host + e.path + ' (' + e.ms + ' ms, ' + size(e.bytes) + (e.type ? ', ' + e.type : '') + ')' + (e.note ? '  ' + e.note : '');
  }
  function report(onlyProblems) {
    var c = data.config || {}, list = (onlyProblems ? data.entries.filter(isProblem) : data.entries).slice().reverse();
    var head = ['Launch debug report',
      'server copy running since ' + hms(data.started) + ' (log is per running copy and resets on restart)',
      'trackers ' + (c.blockTrackers ? 'blocked' : 'allowed') + ', ads ' + (c.blockAds ? 'blocked' : 'allowed') +
        ', websockets ' + (c.websockets ? 'on' : 'off') + ', size limit ' + (c.maxResponseMB || 'none') + ' MB',
      data.entries.length + ' lines in total, ' + data.entries.filter(isProblem).length + ' problems', ''];
    return head.concat(list.length ? list.map(line) : ['(nothing to show)']).join('\\n');
  }
  function copy(text, btn) {
    var done = function () { var t = btn.textContent; btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = t; }, 1200); };
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done, fallback); } else fallback();
    function fallback() {
      var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { /* nothing more to try */ }
      document.body.removeChild(ta);
    }
  }
  function load() {
    if (paused) return;
    fetch('/_debug/log', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error(String(r.status))); })
      .then(function (j) { data = j; render(); })
      .catch(function () { $('meta').textContent = 'Could not load the log. Is this tab still signed in with the debug login?'; });
  }
  $('prob').addEventListener('change', render);
  $('q').addEventListener('input', render);
  $('pause').addEventListener('click', function () { paused = !paused; this.textContent = paused ? 'Resume' : 'Pause'; if (!paused) load(); });
  $('copy').addEventListener('click', function () { copy(report(true), this); });
  $('copyall').addEventListener('click', function () { copy(report(false), this); });
  $('clear').addEventListener('click', function () {
    fetch('/_debug/clear', { method: 'POST', credentials: 'same-origin' }).then(load);
  });
  load(); setInterval(load, 2500);
})();`;

module.exports = { PAGE_HTML, PAGE_JS };
