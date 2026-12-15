'use strict';
// Vercel entry point. vercel.json rewrites every path to this one function.
//
// Fails closed: without PASSWORD the app refuses to serve anything, so a
// forgotten environment variable can never turn the deployment into an open relay.

const { createHandler } = require('../server');
const { readConfig, parsePasswords } = require('../lib/config');

let cached = { key: null, handler: null };

module.exports = (req, res) => {
  const { password } = readConfig();
  if (!parsePasswords(password).length) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    return res.end('Not configured: set the PASSWORD environment variable in your Vercel project (Settings, Environment Variables), then redeploy.');
  }
  if (cached.key !== password) cached = { key: password, handler: createHandler({ password }) };
  try {
    return cached.handler(req, res);
  } catch (err) {
    console.error('launch: unexpected error', err && err.stack || err);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    }
    return res.end('Something went wrong while loading that page. Try again, or use Embed instead.');
  }
};
