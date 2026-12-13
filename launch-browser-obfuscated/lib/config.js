'use strict';
// Reads the sign-in settings from environment variables.
//   PASSWORD   the password (required on Vercel)
//   USERNAME   optional: also require this username (if unset, any username works)
// The older names ACCESS_PASSWORD / ACCESS_USER still work.

const os = require('node:os');

function readConfig(env = process.env) {
  const password = env.PASSWORD || env.ACCESS_PASSWORD || '';
  let user = env.USERNAME || env.ACCESS_USER || '';

  // Windows sets USERNAME to the computer account name by itself. When running on
  // your own machine, treat that as "not set" so you are not locked out by it.
  if (!env.VERCEL && !env.ACCESS_USER && env.USERNAME) {
    let osUser = '';
    try { osUser = os.userInfo().username; } catch { /* ignore */ }
    if (env.USERNAME === osUser) user = '';
  }
  return { password, user };
}

module.exports = { readConfig };
