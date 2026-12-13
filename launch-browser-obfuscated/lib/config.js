'use strict';
// Reads the sign-in setting from environment variables.
//   PASSWORD   the entry password (required on Vercel)
// The older name ACCESS_PASSWORD still works. There are no usernames.

function readConfig(env = process.env) {
  return { password: env.PASSWORD || env.ACCESS_PASSWORD || '' };
}

module.exports = { readConfig };
