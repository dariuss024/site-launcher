'use strict';
// Slows down password guessing, per visitor address:
//   5 wrong passwords in a row  -> locked for 1 minute
//   then 1 more wrong password  -> locked for 5 minutes (and again for every wrong one after that)
// While locked, nothing is accepted, not even the right password. A correct password clears the count,
// and so does a quiet hour.
// Kept in memory: it restarts with the server (on Vercel each running copy keeps its own count).

const FIRST_LIMIT = 5;
const FIRST_LOCK_MS = 60 * 1000;
const NEXT_LOCK_MS = 5 * 60 * 1000;
const FORGET_AFTER_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 5000;

function createLockout(now = Date.now) {
  const entries = new Map(); // address -> { fails, locks, until, last }

  function live(key) {
    const e = entries.get(key);
    if (!e) return null;
    if (e.until <= now() && now() - e.last > FORGET_AFTER_MS) { entries.delete(key); return null; }
    return e;
  }
  function prune() {
    if (entries.size < MAX_ENTRIES) return;
    for (const [k, e] of entries) if (e.until <= now() && now() - e.last > FORGET_AFTER_MS) entries.delete(k);
    while (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value); // oldest first
  }

  return {
    // Milliseconds left on a lock (0 = free to try).
    wait(key) {
      const e = live(key);
      return e && e.until > now() ? e.until - now() : 0;
    },
    // Record a wrong password. Returns the lock it caused in ms (0 = none yet).
    fail(key) {
      let e = live(key);
      if (!e) { prune(); e = { fails: 0, locks: 0, until: 0, last: 0 }; entries.set(key, e); }
      e.last = now();
      e.fails += 1;
      const limit = e.locks === 0 ? FIRST_LIMIT : 1; // after the first lock, one wrong password is enough
      if (e.fails < limit) return 0;
      e.fails = 0;
      e.until = now() + (e.locks === 0 ? FIRST_LOCK_MS : NEXT_LOCK_MS);
      e.locks += 1;
      return e.until - now();
    },
    // A correct password: start fresh.
    clear(key) { entries.delete(key); },
  };
}

module.exports = { createLockout, FIRST_LIMIT, FIRST_LOCK_MS, NEXT_LOCK_MS };
