'use strict';

const {
  csvCell,
  ipv4ToInt,
  intToIpv4,
  parseIpv4Cidr,
  isIpInCidr,
  expandIpv4Hosts,
  rateBps,
  ratePps,
  computeJitterMs,
  computeNetworkHealth,
  computeAvailabilityPct,
} = require('../../src/utils/metrics');

describe('unit: metrics, CSV neutralization, CIDR helpers & formulas (R-TEST-02, R-DATA-10, R-SEC-18/26)', () => {
  it('neutralizes CSV formula injection prefixes and escapes quotes (R-SEC-26)', () => {
    expect(csvCell('=cmd|\' /C calc\'!A0')).toBe('"\'=cmd|\' /C calc\'!A0"');
    expect(csvCell('+1+2')).toBe('"\'+1+2"');
    expect(csvCell('-2+3')).toBe('"\'-2+3"');
    expect(csvCell('@SUM(A1:A2)')).toBe('"\'@SUM(A1:A2)"');
    expect(csvCell('\t123')).toBe('"\'\t123"');
    expect(csvCell('Core "Main" Router')).toBe('"Core ""Main"" Router"');
    expect(csvCell(null)).toBe('""');
    expect(csvCell(42)).toBe('"42"');
  });

  it('parses, checks membership, and expands IPv4 CIDRs enforcing /22 cap (R-SEC-18)', () => {
    expect(ipv4ToInt('10.0.0.1')).toBe(167772161);
    expect(intToIpv4(167772161)).toBe('10.0.0.1');
    expect(ipv4ToInt('10.0.0.256')).toBeNull();
    expect(ipv4ToInt('010.0.0.1')).toBeNull();

    const p = parseIpv4Cidr('10.0.4.19/28');
    expect(p).toMatchObject({ cidr: '10.0.4.16/28', prefix: 28, size: 16 });
    expect(parseIpv4Cidr('not-a-cidr')).toBeNull();
    expect(parseIpv4Cidr('10.0.0.0/33')).toBeNull();

    expect(isIpInCidr('10.0.4.17', '10.0.4.16/28')).toBe(true);
    expect(isIpInCidr('10.0.4.32', '10.0.4.16/28')).toBe(false);

    const hosts28 = expandIpv4Hosts('10.0.4.16/28');
    expect(hosts28).toHaveLength(14);
    expect(hosts28[0]).toBe('10.0.4.17');
    expect(hosts28[13]).toBe('10.0.4.30');

    expect(expandIpv4Hosts('192.0.2.5/32')).toEqual(['192.0.2.5']);
    expect(expandIpv4Hosts('192.0.2.4/31')).toEqual(['192.0.2.4', '192.0.2.5']);
    expect(expandIpv4Hosts('10.0.0.0/22')).toHaveLength(1022);
    expect(() => expandIpv4Hosts('10.0.0.0/21')).toThrow(/\/22/);
  });

  it.each([
    ['first sample (no prev)', null, { octets: 1000n, ts: 1000 }, {}, null],
    ['normal 64-bit delta (10 Mbps)', { octets: 1_000_000n, ts: 0 }, { octets: 2_250_000n, ts: 1000 }, { bits: 64, speedBps: 100_000_000 }, 10_000_000],
    ['32-bit counter wrap', { octets: 2n ** 32n - 100n, ts: 0 }, { octets: 900n, ts: 1000 }, { bits: 32, speedBps: 100_000_000 }, 8000],
    ['64-bit counter reset -> null', { octets: 50_000n, ts: 0 }, { octets: 100n, ts: 1000 }, { bits: 64 }, null],
    ['dt = 0 -> null', { octets: 100n, ts: 5000 }, { octets: 200n, ts: 5000 }, { bits: 64 }, null],
    ['negative dt -> null', { octets: 100n, ts: 6000 }, { octets: 200n, ts: 5000 }, { bits: 64 }, null],
    ['impossible rate >110% speed -> null', { octets: 0n, ts: 0 }, { octets: 20_000_000n, ts: 1000 }, { bits: 64, speedBps: 100_000_000 }, null],
    ['rate at 105% speed -> kept', { octets: 0n, ts: 0 }, { octets: 13_125_000n, ts: 1000 }, { bits: 64, speedBps: 100_000_000 }, 105_000_000],
  ])('rateBps: %s', (_label, prev, curr, opt, expected) => {
    expect(rateBps(prev, curr, opt)).toBe(expected);
  });

  it('computes ratePps including wrap, reset, and ceiling guards', () => {
    expect(ratePps({ packets: 100n, ts: 0 }, { packets: 600n, ts: 2000 })).toBe(250);
    expect(ratePps({ packets: 2n ** 32n - 5n, ts: 0 }, { packets: 5n, ts: 1000 }, { bits: 32 })).toBe(10);
    expect(ratePps({ packets: 500n, ts: 0 }, { packets: 10n, ts: 1000 }, { bits: 64 })).toBeNull();
    expect(ratePps({ packets: 0n, ts: 0 }, { packets: 5_000_000n, ts: 1000 }, { bits: 64, speedBps: 100_000_000 })).toBeNull();
  });

  it('computes jitter, availability, and composite Network Health (DESIGN §8.1)', () => {
    expect(computeJitterMs([])).toBeNull();
    expect(computeJitterMs([2.5])).toBe(0);
    expect(computeJitterMs([1, 3, 2])).toBe(1.5);

    expect(computeAvailabilityPct(0, 0)).toBeNull();
    expect(computeAvailabilityPct(56, 58)).toBe(96.55);

    expect(computeNetworkHealth({ devicesUp: 0, devicesTotal: 0 })).toBeNull();
    // DEMO target: 56/58 devices up, 72/74 links up, RTT 1.8 ms, loss 0.001% -> ~97.0%
    const demoHealth = computeNetworkHealth({
      devicesUp: 56,
      devicesTotal: 58,
      linksUp: 72,
      linksTotal: 74,
      meanRttMs: 1.8,
      meanLossPct: 0.001,
    });
    expect(demoHealth).toBeGreaterThanOrEqual(96.5);
    expect(demoHealth).toBeLessThanOrEqual(97.5);
    // Devices only (no links/quality yet): re-normalizes weight cleanly
    expect(computeNetworkHealth({ devicesUp: 10, devicesTotal: 10 })).toBe(100);
  });
});
