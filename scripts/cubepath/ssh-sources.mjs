import { isIP, SocketAddress } from 'node:net';

export function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

export function expandIpv6Groups(raw) {
  const ip = raw.toLowerCase();
  const mappedMatch = ip.match(/^(.*):(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  let working = ip;
  if (mappedMatch) {
    const octets = parseIpv4Octets(mappedMatch[2]);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${mappedMatch[1]}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

export function isSafeUnicast(ip, { publicOnly = false } = {}) {
  if (ip.includes('%')) return false;
  if (isIP(ip) === 4) {
    const [a, b] = parseIpv4Octets(ip);
    if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) return false;
    const privateOrShared = a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
    return !publicOnly || !privateOrShared;
  }
  const groups = expandIpv6Groups(ip);
  // The zero /64 includes loopback, the unspecified address and IPv4-mapped addresses.
  if (!groups || groups.slice(0, 4).every(n => n === 0)) return false;
  const first = groups[0];
  if ((first & 0xffc0) === 0xfe80 || first >= 0xff00) return false;
  return !publicOnly || (first & 0xfe00) !== 0xfc00;
}

// Mask host bits before comparing operator input with provider, UFW and nft output.
function networkAddress(host, family, prefix) {
  if (family === 4) {
    const octets = parseIpv4Octets(host);
    // IPv4 sources are restricted to /24 through /32.
    octets[3] &= 0xff << (32 - prefix);
    return octets.join('.');
  }
  const groups = expandIpv6Groups(host);
  const address = groups.map((word, i) => {
    const bits = Math.max(0, Math.min(16, prefix - i * 16));
    return (word & (0xffff << (16 - bits))).toString(16);
  }).join(':');
  return new SocketAddress({ family: 'ipv6', address }).address;
}

export function validateAllowedSshCidr(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid --allow-ssh-from entry: expected IP or CIDR string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\s;'"`$\\]/.test(trimmed)) {
    throw new Error(`Invalid --allow-ssh-from entry "${trimmed}": disallowed characters.`);
  }
  const slashIdx = trimmed.indexOf('/');
  const host = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const prefixRaw = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : null;
  const family = isIP(host);
  if (family === 0) {
    throw new Error(`Invalid --allow-ssh-from entry "${trimmed}": expected literal IPv4 or IPv6 address or CIDR.`);
  }
  const width = family === 4 ? 32 : 128;
  const minimum = family === 4 ? 24 : 64;
  const prefix = prefixRaw === null ? width : Number(prefixRaw);
  if ((prefixRaw !== null && !/^\d+$/.test(prefixRaw)) || prefix < minimum || prefix > width) {
    throw new Error(`Invalid --allow-ssh-from IPv${family} prefix "${trimmed}": expected /${minimum}../${width}.`);
  }
  if (host.includes('%')) throw new Error('Scoped IPv6 is invalid for --allow-ssh-from.');
  const network = networkAddress(host, family, prefix);
  if (!isSafeUnicast(network)) {
    throw new Error(`Refusing unsafe --allow-ssh-from address "${trimmed}".`);
  }
  return `${network}/${prefix}`;
}

export function validateAllowedSshSources(rawSources) {
  const list = Array.isArray(rawSources) ? rawSources : [rawSources];
  const cidrs = [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string') {
      throw new Error('Invalid --allow-ssh-from value: expected string.');
    }
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const cidr = validateAllowedSshCidr(trimmed);
      if (!seen.has(cidr)) {
        seen.add(cidr);
        cidrs.push(cidr);
      }
    }
  }
  if (cidrs.length === 0) {
    throw new Error('At least one operator IP/CIDR is required via --allow-ssh-from (e.g. 203.0.113.10/32).');
  }
  return cidrs;
}

export function sshSourceIssues(backend, actual, expected) {
  const issues = [];
  const observed = new Set(actual);
  if (!observed.size) issues.push(`${backend} has no operator-IP-scoped TCP/22 allow rule`);
  if (expected) {
    const wanted = new Set(validateAllowedSshSources(expected));
    const unexpected = [...observed].filter(cidr => !wanted.has(cidr));
    const missing = [...wanted].filter(cidr => !observed.has(cidr));
    if (unexpected.length) issues.push(`${backend} allows SSH from unexpected CIDR(s): ${unexpected.join(', ')}`);
    if (missing.length) issues.push(`${backend} is missing SSH CIDR(s): ${missing.join(', ')}`);
  }
  return issues;
}
