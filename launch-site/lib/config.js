'use strict';
// Reads the sign-in setting from environment variables.
//   PASSWORD   the entry password (required on Vercel). Several: PASSWORD=one,two,three
// The older name ACCESS_PASSWORD still works. There are no usernames.

// "one,two,three" -> ['one','two','three']. Commas (or new lines) separate passwords, so a
// password itself cannot contain a comma.
function parsePasswords(value) {
  const out = [];
  for (const p of String(value || '').split(/[,\n]/)) {
    const t = p.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

function readConfig(env = process.env) {
  return { password: env.PASSWORD || env.ACCESS_PASSWORD || '' }; // raw; may hold several passwords
}

module.exports = { readConfig, parsePasswords };
