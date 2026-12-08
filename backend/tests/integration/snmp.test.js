'use strict';

const dgram = require('dgram');
const path = require('path');
const snmp = require('net-snmp');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const { getEnv } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, modeKey } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { parseKeyring, encrypt } = require('../../src/utils/crypto');
const {
  OIDS,
  toBigInt,
  formatMacAddress,
  inferVendorFromIdentity,
  inferDeviceTypeFromIdentity,
  probeCapabilities,
  discoverInterfaces,
  pollSnmpCounters,
  pollDeviceMetrics,
  withV3Session,
  getAsync,
  decryptCredentialProfile,
  getSnmpStats,
} = require('../../src/collectors/snmp');

/**
 * Convert unsigned BigInt to big-endian minimal Counter64 Buffer accepted by net-snmp.
 * @param {bigint} n
 */
function u64Buf(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n), 0);
  return b;
}

/**
 * Spin up an authentic local RFC-3414 UDP SNMPv3 agent (authPriv SHA-256 + AES) on an ephemeral port.
 */
async function startTestSnmpV3Agent(opts = {}) {
  const username = opts.username || 'noc_v3_test';
  const authKey = opts.authKey || 'AuthSecretKey2026!';
  const privKey = opts.privKey || 'PrivSecretKey2026!';
  const boundPort =
    opts.port ||
    (await new Promise((resolve, reject) => {
      const s = dgram.createSocket('udp4');
      s.once('error', reject);
      s.bind(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    }));

  const agent = snmp.createAgent(
    {
      port: boundPort,
      address: '127.0.0.1',
      transport: 'udp4',
      disableAuthorization: false,
      accessControlModelType: snmp.AccessControlModelType.None,
      engineID: '8000B983800102030405060708090A0B',
    },
    (err) => {
      if (err) {
        // Expected on intentionally bad auth credentials during wrong-key tests
      }
    }
  );

  await new Promise((resolve) => setTimeout(resolve, 60));

  agent.getAuthorizer().addUser({
    name: username,
    level: snmp.SecurityLevel.authPriv,
    authProtocol: snmp.AuthProtocols.sha256,
    authKey,
    privProtocol: snmp.PrivProtocols.aes,
    privKey,
  });

  const mib = agent.getMib();

  const addScalar = (name, oid, scalarType, val) => {
    mib.registerProvider({
      name,
      type: snmp.MibProviderType.Scalar,
      oid,
      scalarType,
      maxAccess: snmp.MaxAccess['read-only'],
    });
    mib.setScalarValue(name, val);
  };

  addScalar('sysDescr', '1.3.6.1.2.1.1.1', snmp.ObjectType.OctetString, 'Cisco IOS XR Software, ASR 9000 Series, Version 7.9.1');
  addScalar('sysObjectID', '1.3.6.1.2.1.1.2', snmp.ObjectType.OID, '1.3.6.1.4.1.9.1.1017');
  addScalar('sysUpTime', '1.3.6.1.2.1.1.3', snmp.ObjectType.TimeTicks, 8640000); // 86400s = 1 day
  addScalar('sysName', '1.3.6.1.2.1.1.5', snmp.ObjectType.OctetString, 'core-rtr-v3.test.internal');
  addScalar('sysLocation', '1.3.6.1.2.1.1.6', snmp.ObjectType.OctetString, 'DC1-Rack-A01');
  addScalar('sysServices', '1.3.6.1.2.1.1.7', snmp.ObjectType.Integer, 6);

  // ENTITY-MIB table
  mib.registerProvider({
    name: 'entPhysicalTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.47.1.1.1.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'entPhysicalIndex', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 10, name: 'entPhysicalSoftwareRev', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 11, name: 'entPhysicalSerialNum', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 12, name: 'entPhysicalMfgName', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 13, name: 'entPhysicalModelName', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'entPhysicalIndex' }],
  });
  mib.addTableRow('entPhysicalTable', [1, '7.9.1', 'FOC2419TEST', 'Cisco', 'ASR-9901']);

  // IF-MIB ifTable
  mib.registerProvider({
    name: 'ifTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.2.2.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'ifIndex', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 2, name: 'ifDescr', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 3, name: 'ifType', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 5, name: 'ifSpeed', type: snmp.ObjectType.Gauge32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 6, name: 'ifPhysAddress', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 7, name: 'ifAdminStatus', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 8, name: 'ifOperStatus', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 10, name: 'ifInOctets', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 11, name: 'ifInUcastPkts', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 13, name: 'ifInDiscards', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 14, name: 'ifInErrors', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 16, name: 'ifOutOctets', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 17, name: 'ifOutUcastPkts', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 19, name: 'ifOutDiscards', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 20, name: 'ifOutErrors', type: snmp.ObjectType.Counter32, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'ifIndex' }],
  });
  // ifIndex 1: 100G uplink (fast, 64-bit)
  mib.addTableRow('ifTable', [1, 'HundredGigE0/0/0/0', 6, 4294967295, Buffer.from([0xaa, 0xbb, 0xcc, 0x01, 0x02, 0x03]), 1, 1, 1000, 10, 2, 1, 2000, 20, 0, 0]);
  // ifIndex 2: 1G access (normal, 32-bit fallback by omitting from ifXTable HC counters? Here we add 32-bit test row #4)
  mib.addTableRow('ifTable', [2, 'GigabitEthernet0/0/0/1', 6, 1000000000, Buffer.from([0xaa, 0xbb, 0xcc, 0x01, 0x02, 0x04]), 1, 1, 4294967000, 500, 0, 0, 100000, 200, 1, 2]);
  // ifIndex 3: loopback (off)
  mib.addTableRow('ifTable', [3, 'Loopback0', 24, 0, Buffer.alloc(0), 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  // ifIndex 4: admin down (off)
  mib.addTableRow('ifTable', [4, 'GigabitEthernet0/0/0/2', 6, 1000000000, Buffer.from([0xaa, 0xbb, 0xcc, 0x01, 0x02, 0x05]), 2, 2, 0, 0, 0, 0, 0, 0, 0, 0]);

  // IF-MIB ifXTable (only ifIndex 1 gets HC 64-bit; ifIndex 2 stays 32-bit so we test both paths!)
  mib.registerProvider({
    name: 'ifXTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.31.1.1.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'ifName', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 6, name: 'ifHCInOctets', type: snmp.ObjectType.Counter64, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 7, name: 'ifHCInUcastPkts', type: snmp.ObjectType.Counter64, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 10, name: 'ifHCOutOctets', type: snmp.ObjectType.Counter64, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 11, name: 'ifHCOutUcastPkts', type: snmp.ObjectType.Counter64, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 15, name: 'ifHighSpeed', type: snmp.ObjectType.Gauge32, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 18, name: 'ifAlias', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'ifIndex', foreign: 'ifTable' }],
  });
  mib.addTableRow('ifXTable', [1, 'HundredGigE0/0/0/0', u64Buf(10_000_000_000n), u64Buf(5_000_000n), u64Buf(8_000_000_000n), u64Buf(4_000_000n), 100000, 'ISP-A Primary Uplink']);

  // HOST-RESOURCES-MIB CPU (2 cores: 30% & 50% -> avg 40%)
  mib.registerProvider({
    name: 'hrProcessorTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.25.3.3.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'hrProcIdx', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 2, name: 'hrProcessorLoad', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'hrProcIdx' }],
  });
  mib.addTableRow('hrProcessorTable', [1, 30]);
  mib.addTableRow('hrProcessorTable', [2, 50]);

  // HOST-RESOURCES-MIB Memory (RAM = 640 / 1000 = 64%)
  mib.registerProvider({
    name: 'hrStorageTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.25.2.3.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'hrStorageIndex', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 2, name: 'hrStorageType', type: snmp.ObjectType.OID, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 3, name: 'hrStorageDescr', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 4, name: 'hrStorageAllocationUnits', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 5, name: 'hrStorageSize', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 6, name: 'hrStorageUsed', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'hrStorageIndex' }],
  });
  mib.addTableRow('hrStorageTable', [1, OIDS.hrStorageRamType, 'Physical memory', 4096, 1000, 640]);

  // TCP-MIB
  addScalar('tcpOutSegs', '1.3.6.1.2.1.6.11', snmp.ObjectType.Counter32, 100000);
  addScalar('tcpRetransSegs', '1.3.6.1.2.1.6.12', snmp.ObjectType.Counter32, 100);

  // BGP4-MIB (3 peers: 2 established [6], 1 active [3])
  mib.registerProvider({
    name: 'bgpPeerTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.15.3.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'bgpIdx', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 2, name: 'bgpPeerState', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'bgpIdx' }],
  });
  mib.addTableRow('bgpPeerTable', [1, 6]);
  mib.addTableRow('bgpPeerTable', [2, 6]);
  mib.addTableRow('bgpPeerTable', [3, 3]);

  // OSPF-MIB (2 neighbors: both full [8])
  mib.registerProvider({
    name: 'ospfNbrTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.14.10.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'ospfIdx', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 6, name: 'ospfNbrState', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'ospfIdx' }],
  });
  mib.addTableRow('ospfNbrTable', [1, 8]);
  mib.addTableRow('ospfNbrTable', [2, 8]);

  // Note: LLDP & CDP intentionally NOT registered so capability probe proves `unsupported`!

  return {
    agent,
    mib,
    port: boundPort,
    username,
    authKey,
    privKey,
    close: () => {
      try {
        agent.close();
      } catch (_e) {
        // already closed
      }
    },
  };
}

describe('T-104 SNMPv3 collector and capability probe (P-05, P-06, P-30)', () => {
  let env;
  let sequelize;
  let models;
  let redis;
  let agentHandle;
  const createdDeviceIds = [];
  const createdCredIds = [];

  beforeAll(async () => {
    env = getEnv({ ...process.env, DATA_MODE: 'demo' });
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env, { role: 'test-snmp' });
    agentHandle = await startTestSnmpV3Agent();
  });

  afterAll(async () => {
    if (agentHandle) agentHandle.close();
    if (createdDeviceIds.length > 0) {
      await models.Device.destroy({ where: { id: createdDeviceIds } });
    }
    if (createdCredIds.length > 0) {
      await models.CredentialProfile.destroy({ where: { id: createdCredIds } });
    }
    if (redis) {
      const keys = await redis.keys(modeKey(env.DATA_MODE, 'snmp', '*'));
      if (keys.length) await redis.del(keys);
      await redis.quit();
    }
    await closeSequelize();
  });

  it('unit-verifies identity/type/MAC/Counter64 helper functions', () => {
    expect(toBigInt(u64Buf(123456789012345n))).toBe(123456789012345n);
    expect(toBigInt(Buffer.alloc(0))).toBe(0n);
    expect(formatMacAddress(Buffer.from([0x00, 0x1a, 0x2b, 0x3c, 0x4d, 0x5e]))).toBe('00:1A:2B:3C:4D:5E');
    expect(formatMacAddress(Buffer.alloc(6))).toBeNull();
    expect(inferVendorFromIdentity('1.3.6.1.4.1.9.1.1017', '').vendor).toBe('Cisco');
    expect(inferVendorFromIdentity(null, 'Arista Networks EOS 4.30').vendor).toBe('Arista');
    expect(inferDeviceTypeFromIdentity({ sysDescr: 'FortiGate-600F v7.4' }).device_type).toBe('firewall');
    expect(inferDeviceTypeFromIdentity({ sysDescr: 'Cisco IOS XR ASR 9000' }).device_type).toBe('router');
    expect(inferDeviceTypeFromIdentity({ sysDescr: 'Arista EOS DCS-7280' }).device_type).toBe('switch');
    expect(inferDeviceTypeFromIdentity({ sysDescr: 'UniFi UAP-AC-Pro' }).device_type).toBe('access_point');
    const amb = inferDeviceTypeFromIdentity({ sysDescr: 'Linux host 6.8 x86_64' });
    expect(amb.device_type).toBe('server');
    expect(amb.note).toMatch(/Defaulted device_type to server/i);
  });

  it('probes real RFC-3414 SNMPv3 agent: updates identity, classifies ok vs unsupported vs not_configured', async () => {
    const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
    const cred = await models.CredentialProfile.create({
      name: `t104-good-${Date.now()}`,
      type: 'snmpv3',
      username: agentHandle.username,
      security_level: 'authPriv',
      auth_protocol: 'sha256',
      auth_key_enc: encrypt(agentHandle.authKey, keyring),
      priv_protocol: 'aes',
      priv_key_enc: encrypt(agentHandle.privKey, keyring),
    });
    createdCredIds.push(cred.id);

    const dev = await models.Device.create({
      name: `t104-rtr-${Date.now()}`,
      ip_address: '127.0.0.1',
      device_type: 'router',
      is_monitored: true,
      icmp_enabled: true,
      snmp_enabled: true,
      snmp_port: agentHandle.port,
      credential_profile_id: cred.id,
      discovery_source: 'manual',
    });
    createdDeviceIds.push(dev.id);
    await models.DeviceState.create({ device_id: dev.id, status: 'up', status_since: new Date(), updated_at: new Date() });

    const res = await probeCapabilities({ models, env, device: dev.get({ plain: true }), timeoutMs: 1500, retries: 0 });
    expect(res.ok).toBe(true);
    expect(res.capabilities.snmp).toBe('ok');
    expect(res.capabilities.icmp).toBe('ok');
    expect(res.capabilities.cpu).toBe('ok');
    expect(res.capabilities.memory).toBe('ok');
    expect(res.capabilities.tcp).toBe('ok');
    expect(res.capabilities.bgp).toBe('ok');
    expect(res.capabilities.ospf).toBe('ok');
    expect(res.capabilities.lldp).toBe('unsupported');
    expect(res.capabilities.cdp).toBe('unsupported');
    expect(res.capabilities.flows).toBe('not_configured');

    const refreshed = await models.Device.findByPk(dev.id, { raw: true });
    expect(refreshed.hostname).toBe('core-rtr-v3.test.internal');
    expect(refreshed.vendor).toBe('Cisco');
    expect(refreshed.model).toBe('ASR-9901');
    expect(refreshed.firmware_version).toBe('7.9.1');
    expect(refreshed.serial_number).toBe('FOC2419TEST');

    const state = await models.DeviceState.findByPk(dev.id, { raw: true });
    expect(Number(state.uptime_seconds)).toBe(86400);

    // Discovers interfaces with proper poll_class & counter_bits
    const disc = await discoverInterfaces({ models, env, device: refreshed, timeoutMs: 1500, retries: 0 });
    expect(disc.discovered).toBe(4);
    const byIdx = new Map(disc.interfaces.map((i) => [i.if_index, i]));
    expect(byIdx.get(1).poll_class).toBe('fast');
    expect(byIdx.get(1).counter_bits).toBe(64);
    expect(byIdx.get(1).speed_bps).toBe(100_000_000_000);
    expect(byIdx.get(2).poll_class).toBe('normal');
    expect(byIdx.get(2).counter_bits).toBe(32);
    expect(byIdx.get(3).poll_class).toBe('off');
    expect(byIdx.get(4).poll_class).toBe('off');

    // Poll 1: baseline only (no fake 0 row written)
    const t0 = new Date('2026-12-08T12:00:00.000Z');
    const p1 = await pollSnmpCounters({ models, redis, env, device: refreshed, pollClass: 'all', now: t0, timeoutMs: 1500, retries: 0 });
    expect(p1.polled).toBe(2);
    expect(p1.written).toBe(0);
    expect(p1.skipped).toBe(2);

    // Advance agent counters for +10s interval:
    // ifIndex 1 (64-bit): +125,000,000 B in = 100 Mbps, +62,500,000 B out = 50 Mbps, +100,000 pkts in = 10,000 pps, +50,000 pkts out = 5,000 pps, +3 inErr, +2 inDisc
    agentHandle.mib.setTableSingleCell('ifXTable', 6, [1], u64Buf(10_125_000_000n));
    agentHandle.mib.setTableSingleCell('ifXTable', 10, [1], u64Buf(8_062_500_000n));
    agentHandle.mib.setTableSingleCell('ifXTable', 7, [1], u64Buf(5_100_000n));
    agentHandle.mib.setTableSingleCell('ifXTable', 11, [1], u64Buf(4_050_000n));
    agentHandle.mib.setTableSingleCell('ifTable', 14, [1], 4);
    agentHandle.mib.setTableSingleCell('ifTable', 13, [1], 4);

    // ifIndex 2 (32-bit wrap!): 4294967000 -> 1000 => delta = 1296 B in 10s => 1037 bps
    agentHandle.mib.setTableSingleCell('ifTable', 10, [2], 1000);
    agentHandle.mib.setTableSingleCell('ifTable', 16, [2], 101000); // +1000 B => 800 bps
    agentHandle.mib.setTableSingleCell('ifTable', 11, [2], 600); // +100 pkts => 10 pps
    agentHandle.mib.setTableSingleCell('ifTable', 17, [2], 250); // +50 pkts => 5 pps

    const t1 = new Date('2026-12-08T12:00:10.000Z');
    const p2 = await pollSnmpCounters({ models, redis, env, device: refreshed, pollClass: 'all', now: t1, timeoutMs: 1500, retries: 0 });
    expect(p2.written).toBe(2);
    expect(p2.dropped).toBe(0);

    const m1 = p2.samples.find((s) => s.interface_id === byIdx.get(1).id);
    expect(m1.in_bps).toBe(100_000_000);
    expect(m1.out_bps).toBe(50_000_000);
    expect(m1.in_pps).toBe(10_000);
    expect(m1.out_pps).toBe(5_000);
    expect(m1.in_errors).toBe(3);
    expect(m1.in_discards).toBe(2);

    const m2 = p2.samples.find((s) => s.interface_id === byIdx.get(2).id);
    expect(m2.in_bps).toBe(1037); // 32-bit wrap handled cleanly
    expect(m2.out_bps).toBe(800);
    expect(m2.in_pps).toBe(10);
    expect(m2.out_pps).toBe(5);

    // Poll 3: 64-bit counter reset on ifIndex 1 -> dropped cleanly (no fake spike)
    agentHandle.mib.setTableSingleCell('ifXTable', 6, [1], u64Buf(500n));
    const t2 = new Date('2026-12-08T12:00:20.000Z');
    const p3 = await pollSnmpCounters({ models, redis, env, device: refreshed, pollClass: 'fast', now: t2, timeoutMs: 1500, retries: 0 });
    expect(p3.written).toBe(0);
    expect(p3.dropped).toBe(1);

    // Device metrics: first poll sets TCP baseline; second poll computes tcp_retrans_pct
    const dm1 = await pollDeviceMetrics({ models, redis, env, device: refreshed, now: t0, timeoutMs: 1500, retries: 0 });
    expect(dm1.metrics.cpu_pct).toBe(40);
    expect(dm1.metrics.mem_pct).toBe(64);
    expect(dm1.metrics.bgp_peers_up).toBe(2);
    expect(dm1.metrics.bgp_peers_total).toBe(3);
    expect(dm1.metrics.ospf_neighbors_full).toBe(2);
    expect(dm1.metrics.ospf_neighbors_total).toBe(2);

    agentHandle.mib.setScalarValue('tcpOutSegs', 110000); // +10,000
    agentHandle.mib.setScalarValue('tcpRetransSegs', 150); // +50 => 0.5%
    const dm2 = await pollDeviceMetrics({ models, redis, env, device: refreshed, now: t1, timeoutMs: 1500, retries: 0 });
    expect(dm2.metrics.tcp_retrans_pct).toBe(0.5);

    const stateAfter = await models.DeviceState.findByPk(dev.id, { raw: true });
    expect(stateAfter.cpu_pct).toBe(40);
    expect(stateAfter.mem_pct).toBe(64);
  }, 30000);

  it('handles wrong credentials and missing SNMP config honestly without crashing or leaking sessions', async () => {
    const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
    const badCred = await models.CredentialProfile.create({
      name: `t104-bad-${Date.now()}`,
      type: 'snmpv3',
      username: agentHandle.username,
      security_level: 'authPriv',
      auth_protocol: 'sha256',
      auth_key_enc: encrypt('WRONG-AUTH-KEY-9999!', keyring),
      priv_protocol: 'aes',
      priv_key_enc: encrypt('WRONG-PRIV-KEY-9999!', keyring),
    });
    createdCredIds.push(badCred.id);

    const devBad = await models.Device.create({
      name: `t104-bad-dev-${Date.now()}`,
      ip_address: '127.0.0.2',
      device_type: 'server',
      is_monitored: true,
      icmp_enabled: false,
      snmp_enabled: true,
      snmp_port: agentHandle.port,
      credential_profile_id: badCred.id,
      discovery_source: 'manual',
    });
    createdDeviceIds.push(devBad.id);

    // Point target at 127.0.0.1 for real UDP rejection while keeping unique DB ip_address
    const badRes = await probeCapabilities({
      models,
      env,
      device: { ...devBad.get({ plain: true }), ip_address: '127.0.0.1' },
      timeoutMs: 350,
      retries: 0,
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.capabilities.snmp).toBe('error');
    expect(badRes.capabilities.icmp).toBe('not_configured');

    // Device with snmp_enabled=false -> not_configured
    const noSnmpRes = await probeCapabilities({
      models,
      env,
      device: { ...devBad.get({ plain: true }), snmp_enabled: false },
    });
    expect(noSnmpRes.ok).toBe(false);
    expect(noSnmpRes.capabilities.snmp).toBe('not_configured');

    // Session & UDP socket leak check: 50 rapid real SNMPv3 sessions (45 valid + 5 bad auth) open & close symmetrically
    const before = getSnmpStats();
    const goodCredRow = await models.CredentialProfile.findByPk(createdCredIds[0], { raw: true });
    const goodCred = decryptCredentialProfile(goodCredRow, env);
    const badDecrypted = decryptCredentialProfile(badCred.get({ plain: true }), env);
    const activeBefore = typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : 0;
    for (let i = 0; i < 45; i += 1) {
      await withV3Session(
        { ip_address: '127.0.0.1', snmp_port: agentHandle.port },
        goodCred,
        (session) => getAsync(session, [OIDS.sysDescr], 1500),
        { timeoutMs: 500, retries: 0 }
      );
    }
    for (let i = 0; i < 5; i += 1) {
      await withV3Session(
        { ip_address: '127.0.0.1', snmp_port: agentHandle.port },
        badDecrypted,
        (session) => getAsync(session, [OIDS.sysDescr], 400),
        { timeoutMs: 250, retries: 0 }
      ).catch(() => null);
    }
    const after = getSnmpStats();
    expect(after.sessionsOpened - before.sessionsOpened).toBe(50);
    expect(after.sessionsClosed - before.sessionsClosed).toBe(50);
    expect(after.sessionsOpened).toBe(after.sessionsClosed);
    if (typeof process._getActiveHandles === 'function') {
      await new Promise((r) => setTimeout(r, 50));
      const activeAfter = process._getActiveHandles().length;
      expect(activeAfter).toBeLessThanOrEqual(activeBefore + 2);
    }
  }, 30000);
});
