'use strict';
// Vercel entry point. vercel.json rewrites every path to this one function.
//
// Fails closed: without PASSWORD the app refuses to serve anything, so a
// forgotten environment variable can never turn the deployment into an open relay.

const { createHandler } = require('../server');
const { readConfig } = require('../lib/config');

let cached = { key: null, handler: null };

module.exports = (req, res) => {
  const { password, user } = readConfig();
  if (!password) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    return res.end('Not configured: set the PASSWORD environment variable in your Vercel project (Settings, Environment Variables), then redeploy.');
  }
  const key = password + '\0' + user;
  if (cached.key !== key) cached = { key, handler: createHandler({ password, user }) };
  return cached.handler(req, res);
};
