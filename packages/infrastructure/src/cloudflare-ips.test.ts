import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_IPV4_CIDRS, CLOUDFLARE_IPV6_CIDRS } from './cloudflare-ips';

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

describe('CLOUDFLARE_IPV4_CIDRS', () => {
  it('has the published ranges (at least 10; 15 as of 2026-12)', () => {
    expect(CLOUDFLARE_IPV4_CIDRS.length).toBeGreaterThanOrEqual(10);
  });

  it('holds only well-formed IPv4 CIDRs', () => {
    for (const cidr of CLOUDFLARE_IPV4_CIDRS) {
      const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
      expect(match, cidr).not.toBeNull();
      const [, a, b, c, d, prefix] = match!.map(Number);
      expect([a, b, c, d].every((o) => o >= 0 && o <= 255), cidr).toBe(true);
      expect(prefix >= 8 && prefix <= 32, cidr).toBe(true);
    }
  });

  it('has no host bits set, which an EC2 security group rule would reject at deploy time', () => {
    for (const cidr of CLOUDFLARE_IPV4_CIDRS) {
      const [ip, prefix] = cidr.split('/');
      const hostBits = 32 - Number(prefix);
      expect(ipv4ToInt(ip) % 2 ** hostBits, cidr).toBe(0);
    }
  });

  it('has no duplicates (each becomes one security group rule)', () => {
    expect(new Set(CLOUDFLARE_IPV4_CIDRS).size).toBe(CLOUDFLARE_IPV4_CIDRS.length);
  });

  it('never admits the whole internet', () => {
    expect(CLOUDFLARE_IPV4_CIDRS).not.toContain('0.0.0.0/0');
  });
});

describe('CLOUDFLARE_IPV6_CIDRS', () => {
  it('holds only IPv6 CIDRs, with no duplicates', () => {
    expect(CLOUDFLARE_IPV6_CIDRS.length).toBeGreaterThan(0);
    for (const cidr of CLOUDFLARE_IPV6_CIDRS) {
      expect(cidr, cidr).toMatch(/^[0-9a-f:]+::?(?:[0-9a-f:]*)\/\d{1,3}$/i);
    }
    expect(new Set(CLOUDFLARE_IPV6_CIDRS).size).toBe(CLOUDFLARE_IPV6_CIDRS.length);
    expect(CLOUDFLARE_IPV6_CIDRS).not.toContain('::/0');
  });
});
