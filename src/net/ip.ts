import net from 'node:net';
import type http from 'node:http';

const MAPPED_V4_PREFIX = '::ffff:';

const hexPairToDotted = (tail: string): string | null => {
  const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (!match) return null;
  const high = Number.parseInt(match[1]!, 16);
  const low = Number.parseInt(match[2]!, 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
};

const stripIpv6ZoneId = (ip: string): string => {
  const pctIdx = ip.indexOf('%');
  if (pctIdx === -1) return ip;
  const candidate = ip.slice(0, pctIdx);
  const zone = ip.slice(pctIdx + 1);
  if (!zone || zone.includes('/')) return ip;
  return net.isIP(candidate) === 6 ? candidate : ip;
};

// The suffix of a mapped address is only rewritten when it really is IPv4: slicing blindly
// turned the equally valid ::ffff:7f00:1 into "7f00:1", which is no address at all.
export const normalizeIp = (ip: string): string => {
  const trimmed = stripIpv6ZoneId(ip.trim());
  if (!trimmed.toLowerCase().startsWith(MAPPED_V4_PREFIX)) {
    return trimmed;
  }

  const rest = trimmed.slice(MAPPED_V4_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  const address = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const prefixSuffix = slashIdx === -1 ? '' : rest.slice(slashIdx);

  if (net.isIP(address) === 4) return address + prefixSuffix;
  const dotted = hexPairToDotted(address);
  return dotted === null ? trimmed : dotted + prefixSuffix;
};

const ipv4ToBigInt = (ip: string): bigint | null => {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let res = 0n;
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    res = (res << 8n) | BigInt(num);
  }
  return res;
};

const ipv6ToBigInt = (raw: string): bigint | null => {
  let ip = stripIpv6ZoneId(raw);
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Part = ip.slice(lastColon + 1);
    const v4Num = ipv4ToBigInt(ipv4Part);
    if (v4Num === null) return null;
    const v6Prefix = ip.slice(0, lastColon + 1);
    const highPart = ((v4Num >> 16n) & 0xffffn).toString(16);
    const lowPart = (v4Num & 0xffffn).toString(16);
    ip = `${v6Prefix}${highPart}:${lowPart}`;
  }

  const doubleColonIdx = ip.indexOf('::');
  let segments: string[] = [];

  if (doubleColonIdx !== -1) {
    const leftStr = ip.slice(0, doubleColonIdx);
    const rightStr = ip.slice(doubleColonIdx + 2);
    const left = leftStr ? leftStr.split(':') : [];
    const right = rightStr ? rightStr.split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    segments = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    segments = ip.split(':');
  }

  if (segments.length !== 8) return null;

  let res = 0n;
  for (const seg of segments) {
    if (!seg || seg.length > 4) return null;
    const num = Number.parseInt(seg, 16);
    if (Number.isNaN(num) || num < 0 || num > 0xffff) return null;
    res = (res << 16n) | BigInt(num);
  }
  return res;
};

const parsePrefix = (prefixStr: string | null, maxBits: number): number | null => {
  if (prefixStr === null) return maxBits;
  if (!/^\d{1,3}$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  return prefix >= 0 && prefix <= maxBits ? prefix : null;
};

interface ParsedSubnet {
  family: 'ipv4' | 'ipv6';
  network: bigint;
  mask: bigint;
}

const buildSubnet = (family: 'ipv4' | 'ipv6', ipNum: bigint, prefix: number): ParsedSubnet => {
  const bits = family === 'ipv4' ? 32 : 128;
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
  return { family, network: ipNum & mask, mask };
};

const parseMappedSubnet = (entry: string): ParsedSubnet | null | undefined => {
  if (!entry.toLowerCase().startsWith(MAPPED_V4_PREFIX)) return undefined;

  const rest = entry.slice(MAPPED_V4_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  const address = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const prefixStr = slashIdx === -1 ? null : rest.slice(slashIdx + 1).trim();

  const dotted = net.isIP(address) === 4 ? address : hexPairToDotted(address);
  if (dotted === null) return undefined;

  const ipNum = ipv4ToBigInt(dotted);
  if (ipNum === null) return null;

  const prefix = parsePrefix(prefixStr, 128);
  // /96 is the whole IPv4 space.
  if (prefix === null || prefix < 96) return null;
  return buildSubnet('ipv4', ipNum, prefix - 96);
};

const parseSubnet = (entry: string): ParsedSubnet | null => {
  const raw = entry.trim();
  if (!raw || raw.includes('%')) return null;

  const mapped = parseMappedSubnet(raw);
  if (mapped !== undefined) return mapped;

  const clean = normalizeIp(raw);
  if (!clean) return null;

  const slashIdx = clean.indexOf('/');
  const ipStr = slashIdx !== -1 ? clean.slice(0, slashIdx).trim() : clean;
  const prefixStr = slashIdx !== -1 ? clean.slice(slashIdx + 1).trim() : null;

  const ipFamily = net.isIP(ipStr);
  if (ipFamily === 0) return null;

  if (ipFamily === 4) {
    const ipNum = ipv4ToBigInt(ipStr);
    if (ipNum === null) return null;
    const prefix = parsePrefix(prefixStr, 32);
    if (prefix === null) return null;
    return buildSubnet('ipv4', ipNum, prefix);
  }

  if (ipFamily === 6) {
    const ipNum = ipv6ToBigInt(ipStr);
    if (ipNum === null) return null;
    const prefix = parsePrefix(prefixStr, 128);
    if (prefix === null) return null;
    return buildSubnet('ipv6', ipNum, prefix);
  }

  return null;
};

const isIpInSubnet = (clientIp: string, subnet: ParsedSubnet): boolean => {
  const norm = normalizeIp(clientIp);
  const family = net.isIP(norm);
  if (family === 4 && subnet.family === 'ipv4') {
    const ipNum = ipv4ToBigInt(norm);
    if (ipNum === null) return false;
    return (ipNum & subnet.mask) === subnet.network;
  }
  if (family === 6 && subnet.family === 'ipv6') {
    const ipNum = ipv6ToBigInt(norm);
    if (ipNum === null) return false;
    return (ipNum & subnet.mask) === subnet.network;
  }
  return false;
};

export const isValidIpRange = (entry: string): boolean => parseSubnet(entry) !== null;

export const isIpAllowed = (clientIp: string, allowedRanges?: string[]): boolean => {
  if (!allowedRanges || allowedRanges.length === 0) {
    return true; // Off by default: allow all
  }

  const norm = normalizeIp(clientIp);
  if (net.isIP(norm) === 0) {
    return false;
  }

  for (const raw of allowedRanges) {
    if (!raw || !raw.trim()) continue;
    const subnet = parseSubnet(raw);
    if (subnet && isIpInSubnet(norm, subnet)) {
      return true;
    }
  }

  return false;
};

/** Loopback only: a private-range peer is not a proxy, it is another host that can forge headers. */
const DEFAULT_TRUSTED_PROXY_RANGES = ['127.0.0.0/8', '::1/128'];

export const isLoopbackIp = (ip: string): boolean => {
  const norm = normalizeIp(ip);
  return isIpAllowed(norm, DEFAULT_TRUSTED_PROXY_RANGES);
};

const isTrustedProxyPeer = (peerIp: string, customProxyRanges?: string[]): boolean => {
  const ranges =
    customProxyRanges && customProxyRanges.length > 0
      ? customProxyRanges
      : DEFAULT_TRUSTED_PROXY_RANGES;
  return isIpAllowed(peerIp, ranges);
};

// SECURITY: proxy headers are ignored unless the direct peer socket is a trusted proxy or loopback.
// Only the configured header is honoured: a generic reverse proxy forwards a client-sent
// CF-Connecting-IP / X-Real-IP verbatim, so trusting them whenever any proxy is in front lets a
// remote caller name itself inside ALLOWED_IP_RANGES.
export const extractClientIp = (
  req: http.IncomingMessage,
  trustedProxies: boolean = false,
  trustedProxyRanges?: string[],
  trustedProxyHeader: 'xff' | 'cf-connecting-ip' | 'x-real-ip' = 'xff'
): string => {
  const peerIp = normalizeIp(req.socket?.remoteAddress ?? '');

  if (trustedProxies && isTrustedProxyPeer(peerIp, trustedProxyRanges)) {
    if (trustedProxyHeader === 'xff') {
      // X-Forwarded-For is walked from the RIGHT, skipping trusted hops: a client prefix cannot name itself.
      const xForwardedFor = req.headers['x-forwarded-for'];
      if (typeof xForwardedFor === 'string' && xForwardedFor.trim()) {
        const hops = xForwardedFor
          .split(',')
          .map((h) => normalizeIp(h.trim()))
          .filter((h) => net.isIP(h) !== 0);
        for (let i = hops.length - 1; i >= 0; i--) {
          if (!isTrustedProxyPeer(hops[i]!, trustedProxyRanges)) return hops[i]!;
        }
      }
      return peerIp;
    }

    const raw = req.headers[trustedProxyHeader];
    if (typeof raw === 'string' && raw.trim()) {
      const norm = normalizeIp(raw.trim());
      if (net.isIP(norm) !== 0) return norm;
    }
  }

  return peerIp;
};
