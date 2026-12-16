'use strict';
// SSRF protection: a server that fetches arbitrary URLs must never be allowed to
// reach loopback, private networks, or cloud metadata endpoints.

const dns = require('node:dns');
const net = require('node:net');

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, includes cloud metadata 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
]) blocked.addSubnet(addr, prefix, 'ipv6');

function isBlockedAddress(address) {
  const family = net.isIPv6(address) ? 'ipv6' : 'ipv4';
  return blocked.check(address, family);
}

/** True if a URL host is an IP literal that points somewhere forbidden. */
function isBlockedLiteral(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(host) !== 0 && isBlockedAddress(host);
}

/**
 * Drop-in `lookup` for http(s).request. Validates the address that is actually
 * connected to, which also defeats DNS-rebinding tricks.
 */
function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const allowed = addresses.filter((a) => !isBlockedAddress(a.address));
    if (!allowed.length) {
      const e = new Error('Blocked address');
      e.code = 'EBLOCKED';
      return callback(e);
    }
    if (options && options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

module.exports = { isBlockedAddress, isBlockedLiteral, guardedLookup };
