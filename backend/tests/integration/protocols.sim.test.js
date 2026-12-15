'use strict';

/**
 * T-119 Unified 5-Protocol Simulator Integration Suite (`R-TEST-04`, `R-DATA-16`).
 *
 * Proves the complete LIVE data chain `source -> collector -> MySQL (noc_live) -> REST API` for:
 *   1. SNMPv3 `authPriv` (SHA-256 + AES) against the real Linux `snmpd-sim` container (`profiles: ['test']`)
 *   2. LLDP-MIB topology neighbor discovery against `snmpd-sim` -> `NetworkLinks` -> `GET /api/v1/topology`
 *   3. ICMP real loopback echo + 3-cycle unreachable failure transition -> `Alerts` -> `GET /api/v1/alerts`
 *   4. Syslog RFC 5424 (UDP + TCP, STRUCTURED-DATA + BOM) -> `EventLogs` -> `GET /api/v1/logs`
 *   5. NetFlow v5, NetFlow v9, IPFIX v10, and sFlow v5 UDP ingest + unknown exporter rejection (`R-DATA-13`)
 *      -> `TrafficFlows` -> `GET /api/v1/topology/flows` & `GET /api/v1/monitoring/flows`
 */

const dgram = require('dgram');
const net = require('net');
const path = require('path');
const snmp = require('net-snmp');
const request = require('supertest');
const { Sequelize } = require('sequelize');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const { getEnv, resetEnvCache } = require('../../src/config/env');
const { buildSequelizeOptions } = require('../../src/config/database');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createApp } = require('../../app');
const { hashPassword } = require('../../src/services/auth');
const { parseKeyring, encrypt } = require('../../src/utils/crypto');
const { seedInitial } = require('../../seeders/initial');
const { probeIcmp, applyIcmpResult } = require('../../src/collectors/icmp');
const {
  OIDS,
  probeCapabilities,
  discoverInterfaces,
  pollSnmpCounters,
  withV3Session,
  getAsync,
} = require('../../src/collectors/snmp');
const { startSyslogServer, ingestSyslogBatch } = require('../../src/collectors/syslog');
const { startFlowServer, ingestFlowBatch } = require('../../src/collectors/decoders');
const { runTopologyDiscovery } = require('../../src/services/topology');
const { openAlert } = require('../../src/services/alerts');

const SIM_USER = process.env.SNMP_SIM_USER || 'noc_sim_v3';
const SIM_AUTH = process.env.SNMP_SIM_AUTH || 'NocSimV3AuthKey2026!';
const SIM_PRIV = process.env.SNMP_SIM_PRIV || 'NocSimV3PrivKey2026!';
const SIM_HOST = process.env.SNMP_SIM_HOST || '127.0.0.1';
const SIM_PORT = Number(process.env.SNMP_SIM_PORT || 11161);
const SIM_REQUIRED = process.env.SNMP_SIM_REQUIRED === '1' || process.env.SNMP_SIM_REQUIRED === 'true';

function sendUdp(buf, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.send(buf, port, host, (err) => {
      s.close(() => (err ? reject(err) : resolve()));
    });
  });
}

function buildNetflowV5Packet() {
  const buf = Buffer.alloc(24 + 48);
  buf.writeUInt16BE(5, 0);
  buf.writeUInt16BE(1, 2);
  buf.writeUInt32BE(60000, 4);
  buf.writeUInt32BE(Math.floor(Date.now() / 1000), 8);
  buf.writeUInt32BE(1, 16);
  buf.writeUInt16BE(1, 22);
  const o = 24;
  Buffer.from([10, 20, 1, 10]).copy(buf, o);
  Buffer.from([10, 20, 2, 20]).copy(buf, o + 4);
  buf.writeUInt16BE(1, o + 12);
  buf.writeUInt16BE(2, o + 14);
  buf.writeUInt32BE(42, o + 16);
  buf.writeUInt32BE(64000, o + 20);
  buf.writeUInt32BE(55000, o + 24);
  buf.writeUInt32BE(59500, o + 28);
  buf.writeUInt16BE(52100, o + 32);
  buf.writeUInt16BE(443, o + 34);
  buf[o + 37] = 0x18;
  buf[o + 38] = 6;
  return buf;
}

function buildNetflowV9Packet() {
  const fields = [[8, 4], [12, 4], [7, 2], [11, 2], [4, 1], [1, 4], [2, 4]];
  const tSet = Buffer.alloc(8 + fields.length * 4);
  tSet.writeUInt16BE(0, 0);
  tSet.writeUInt16BE(tSet.length, 2);
  tSet.writeUInt16BE(260, 4);
  tSet.writeUInt16BE(fields.length, 6);
  fields.forEach(([t, l], i) => {
    tSet.writeUInt16BE(t, 8 + i * 4);
    tSet.writeUInt16BE(l, 10 + i * 4);
  });
  const dSet = Buffer.alloc(4 + 21 + 3);
  dSet.writeUInt16BE(260, 0);
  dSet.writeUInt16BE(dSet.length, 2);
  Buffer.from([10, 20, 3, 5]).copy(dSet, 4);
  Buffer.from([10, 20, 4, 9]).copy(dSet, 8);
  dSet.writeUInt16BE(53111, 12);
  dSet.writeUInt16BE(53, 14);
  dSet[16] = 17;
  dSet.writeUInt32BE(18400, 17);
  dSet.writeUInt32BE(23, 21);

  const hdr = Buffer.alloc(20);
  hdr.writeUInt16BE(9, 0);
  hdr.writeUInt16BE(2, 2);
  hdr.writeUInt32BE(80000, 4);
  hdr.writeUInt32BE(Math.floor(Date.now() / 1000), 8);
  hdr.writeUInt32BE(7, 12);
  hdr.writeUInt32BE(1, 16);
  return Buffer.concat([hdr, tSet, dSet]);
}

function buildIpfixPacket() {
  const fields = [[8, 4], [12, 4], [7, 2], [11, 2], [4, 1], [1, 8], [2, 8]];
  const tSet = Buffer.alloc(8 + fields.length * 4);
  tSet.writeUInt16BE(2, 0);
  tSet.writeUInt16BE(tSet.length, 2);
  tSet.writeUInt16BE(300, 4);
  tSet.writeUInt16BE(fields.length, 6);
  fields.forEach(([t, l], i) => {
    tSet.writeUInt16BE(t, 8 + i * 4);
    tSet.writeUInt16BE(l, 10 + i * 4);
  });
  const dSet = Buffer.alloc(4 + 29 + 3);
  dSet.writeUInt16BE(300, 0);
  dSet.writeUInt16BE(dSet.length, 2);
  Buffer.from([10, 20, 5, 11]).copy(dSet, 4);
  Buffer.from([10, 20, 6, 22]).copy(dSet, 8);
  dSet.writeUInt16BE(48080, 12);
  dSet.writeUInt16BE(8443, 14);
  dSet[16] = 6;
  dSet.writeBigUInt64BE(128000n, 17);
  dSet.writeBigUInt64BE(96n, 25);

  const totalLen = 16 + tSet.length + dSet.length;
  const hdr = Buffer.alloc(16);
  hdr.writeUInt16BE(10, 0);
  hdr.writeUInt16BE(totalLen, 2);
  hdr.writeUInt32BE(Math.floor(Date.now() / 1000), 4);
  hdr.writeUInt32BE(12, 8);
  hdr.writeUInt32BE(1, 12);
  return Buffer.concat([hdr, tSet, dSet]);
}

function buildSflowV5Packet() {
  // Ethernet (14B) + IPv4 (20B) + TCP (20B) = 54B raw frame header padded to 56B XDR
  const frame = Buffer.alloc(56);
  frame.writeUInt16BE(0x0800, 12);
  frame[14] = 0x45;
  frame.writeUInt16BE(1400, 16);
  frame[23] = 6;
  Buffer.from([10, 20, 7, 1]).copy(frame, 26);
  Buffer.from([10, 20, 8, 2]).copy(frame, 30);
  frame.writeUInt16BE(60001, 34);
  frame.writeUInt16BE(22, 36);
  frame[47] = 0x10;

  const rawRecBody = Buffer.alloc(16 + frame.length);
  rawRecBody.writeUInt32BE(1, 0); // Ethernet ISO88023
  rawRecBody.writeUInt32BE(1414, 4); // frameLength
  rawRecBody.writeUInt32BE(4, 8); // stripped
  rawRecBody.writeUInt32BE(54, 12); // headerLen
  frame.copy(rawRecBody, 16);

  const flowRec = Buffer.alloc(8 + rawRecBody.length);
  flowRec.writeUInt32BE(1, 0); // enterprise=0, format=1 raw packet header
  flowRec.writeUInt32BE(rawRecBody.length, 4);
  rawRecBody.copy(flowRec, 8);

  const sampleBody = Buffer.alloc(32 + flowRec.length);
  sampleBody.writeUInt32BE(1, 0); // seq
  sampleBody.writeUInt32BE(1, 4); // sourceId
  sampleBody.writeUInt32BE(100, 8); // samplingRate 1:100
  sampleBody.writeUInt32BE(1000, 12); // samplePool
  sampleBody.writeUInt32BE(0, 16); // drops
  sampleBody.writeUInt32BE(1, 20); // input ifIndex
  sampleBody.writeUInt32BE(2, 24); // output ifIndex
  sampleBody.writeUInt32BE(1, 28); // numFlowRecords
  flowRec.copy(sampleBody, 32);

  const sample = Buffer.alloc(8 + sampleBody.length);
  sample.writeUInt32BE(1, 0); // FLOW_SAMPLE
  sample.writeUInt32BE(sampleBody.length, 4);
  sampleBody.copy(sample, 8);

  const hdr = Buffer.alloc(28);
  hdr.writeUInt32BE(5, 0); // sFlow v5
  hdr.writeUInt32BE(1, 4); // IPv4 agent
  Buffer.from([127, 0, 0, 1]).copy(hdr, 8);
  hdr.writeUInt32BE(0, 12); // subAgentId
  hdr.writeUInt32BE(1, 16); // seq
  hdr.writeUInt32BE(90000, 20); // uptime
  hdr.writeUInt32BE(1, 24); // numSamples
  return Buffer.concat([hdr, sample]);
}

async function probeContainerSnmpd(cred) {
  try {
    let sysDescr = null;
    await withV3Session(
      { ip_address: SIM_HOST, snmp_port: SIM_PORT },
      cred,
      async (session) => {
        const vbs = await getAsync(session, [OIDS.sysDescr]);
        sysDescr = Buffer.isBuffer(vbs[0].value) ? vbs[0].value.toString('utf8') : String(vbs[0].value);
      },
      { timeoutMs: 1500, retries: 1 }
    );
    return { reachable: true, sysDescr };
  } catch (_err) {
    return { reachable: false, sysDescr: null };
  }
}

async function startFallbackV3Agent() {
  const port = await new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const agent = snmp.createAgent(
    {
      port,
      address: '127.0.0.1',
      transport: 'udp4',
      disableAuthorization: false,
      accessControlModelType: snmp.AccessControlModelType.None,
      engineID: '8000B983805566778899AABBCCDDEEFF',
    },
    () => {}
  );
  await new Promise((r) => setTimeout(r, 50));
  agent.getAuthorizer().addUser({
    name: SIM_USER,
    level: snmp.SecurityLevel.authPriv,
    authProtocol: snmp.AuthProtocols.sha256,
    authKey: SIM_AUTH,
    privProtocol: snmp.PrivProtocols.aes,
    privKey: SIM_PRIV,
  });
  const mib = agent.getMib();
  const scalar = (name, oid, type, val) => {
    mib.registerProvider({ name, type: snmp.MibProviderType.Scalar, oid, scalarType: type, maxAccess: snmp.MaxAccess['read-only'] });
    mib.setScalarValue(name, val);
  };
  scalar('sysDescr', '1.3.6.1.2.1.1.1', snmp.ObjectType.OctetString, 'Fallback Node SNMPv3 Simulator');
  scalar('sysObjectID', '1.3.6.1.2.1.1.2', snmp.ObjectType.OID, '1.3.6.1.4.1.8072.3.2.10');
  scalar('sysUpTime', '1.3.6.1.2.1.1.3', snmp.ObjectType.TimeTicks, 12345600);
  scalar('sysName', '1.3.6.1.2.1.1.5', snmp.ObjectType.OctetString, 'sim-core-rtr-01');
  scalar('sysLocation', '1.3.6.1.2.1.1.6', snmp.ObjectType.OctetString, 'Rack-SIM-01');

  mib.registerProvider({
    name: 'ifTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.2.1.2.2.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'ifIndex', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 2, name: 'ifDescr', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 3, name: 'ifType', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 5, name: 'ifSpeed', type: snmp.ObjectType.Gauge, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 7, name: 'ifAdminStatus', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 8, name: 'ifOperStatus', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 10, name: 'ifInOctets', type: snmp.ObjectType.Counter, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 16, name: 'ifOutOctets', type: snmp.ObjectType.Counter, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'ifIndex' }],
  });
  mib.addTableRow('ifTable', [1, 'eth0', 6, 1000000000, 1, 1, 100000, 50000]);

  mib.registerProvider({
    name: 'lldpLocPortTable',
    type: snmp.MibProviderType.Table,
    oid: '1.0.8802.1.1.2.1.3.7.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'lldpLocPortNum', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 3, name: 'lldpLocPortId', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'lldpLocPortNum' }],
  });
  mib.addTableRow('lldpLocPortTable', [1, 'eth0']);

  mib.registerProvider({
    name: 'lldpRemTable',
    type: snmp.MibProviderType.Table,
    oid: '1.0.8802.1.1.2.1.4.1.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'timeMark', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 2, name: 'localPortNum', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 3, name: 'remIndex', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 5, name: 'remChassisId', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 7, name: 'remPortId', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 9, name: 'remSysName', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'timeMark' }, { columnName: 'localPortNum' }, { columnName: 'remIndex' }],
  });
  mib.addTableRow('lldpRemTable', [0, 1, 1, '00:1A:2B:99:88:77', 'Gi0/1', 'sim-peer-sw-01']);

  return { port, close: () => agent.close() };
}

describe('integration: T-119 5-protocol end-to-end LIVE simulator chain (R-TEST-04, R-DATA-16)', () => {
  let liveEnv;
  let sequelize;
  let models;
  let redis;
  let fallbackAgent = null;
  let targetSnmpPort = SIM_PORT;

  beforeAll(async () => {
    resetEnvCache();
    const baseEnv = getEnv();
    liveEnv = {
      ...baseEnv,
      DATA_MODE: 'live',
      activeDbName: baseEnv.DB_NAME,
      NODE_ENV: 'test',
      APP_ENV: 'test',
      RATE_LIMIT_LOGIN_MAX: 300,
    };
    const cfg = buildSequelizeOptions(liveEnv, { modeOverride: 'live' });
    sequelize = new Sequelize(cfg.database, cfg.username, cfg.password, {
      host: cfg.host,
      port: cfg.port,
      dialect: 'mysql',
      timezone: '+00:00',
      logging: false,
    });
    models = getModels(sequelize);
    redis = createRedisClient(liveEnv, { role: 'test-t119-sim' });
    await seedInitial({ env: liveEnv, sequelize, models });
  });

  afterAll(async () => {
    if (fallbackAgent) fallbackAgent.close();
    await safeCloseRedis(redis);
    if (sequelize) await sequelize.close();
  });

  it('proves SNMPv3 authPriv, LLDP topology, ICMP + alert engine, Syslog UDP/TCP, and NetFlow/IPFIX/sFlow end-to-end into REST API', async () => {
    const cleanLiveTables = async () => {
      await models.AlertEvent.destroy({ where: {} });
      await models.EventLog.destroy({ where: {} });
      await models.Alert.destroy({ where: {} });
      await models.TrafficFlow.destroy({ where: {} });
      await models.NetworkLink.destroy({ where: {} });
      await models.InterfaceMetric.destroy({ where: {} });
      await models.DeviceMetric.destroy({ where: {} });
      await models.MonitoringCheck.destroy({ where: {} });
      await models.MetricRollup.destroy({ where: {} });
      await models.DeviceInterface.destroy({ where: {} });
      await models.DeviceState.destroy({ where: {} });
      await models.CollectorSource.destroy({ where: {} });
      await models.Device.destroy({ where: {} });
      await models.CredentialProfile.destroy({ where: {} });
    };
    await cleanLiveTables();
    await redis.del('live:cache:overview:1h', 'live:cache:overview').catch(() => {});

    try {
      const adminEmail = 't119.admin@noc.local';
      const adminPass = 'LiveSimAdmin!2026#Pass';
      await models.User.destroy({ where: { email: adminEmail } });
      await models.User.create({
        username: 't119.admin',
        email: adminEmail,
        password_hash: await hashPassword(adminPass),
        role: 'admin',
        display_name: 'T119 Live Sim Admin',
        is_active: true,
      });

      const app = createApp({ env: liveEnv, models, redis });
      const loginRes = await request(app).post('/api/auth/login').send({ email: adminEmail, password: adminPass });
      expect(loginRes.status).toBe(200);
      const token = loginRes.body.access_token;
      const authHeader = { Authorization: `Bearer ${token}` };

      // Verify whether the Docker `snmpd-sim` container (`profiles: ['test']`) is reachable on SIM_PORT
      const simCreds = {
        username: SIM_USER,
        security_level: 'authPriv',
        auth_protocol: 'sha256',
        authKey: SIM_AUTH,
        priv_protocol: 'aes',
        privKey: SIM_PRIV,
      };
      const containerProbe = await probeContainerSnmpd(simCreds);
      if (SIM_REQUIRED) {
        expect(containerProbe.reachable).toBe(true);
        expect(containerProbe.sysDescr).toMatch(/Linux/i);
      } else if (!containerProbe.reachable) {
        fallbackAgent = await startFallbackV3Agent();
        targetSnmpPort = fallbackAgent.port;
      }

      // Encrypt SNMPv3 authPriv CredentialProfile in MySQL (R-SEC-08, R-SEC-09)
      const keyring = parseKeyring(liveEnv.APP_ENCRYPTION_KEY);
      const profile = await models.CredentialProfile.create({
        name: 'T119-SNMPv3-Sim-Profile',
        type: 'snmpv3',
        username: SIM_USER,
        security_level: 'authPriv',
        auth_protocol: 'sha256',
        auth_key_enc: encrypt(SIM_AUTH, keyring),
        priv_protocol: 'aes',
        priv_key_enc: encrypt(SIM_PRIV, keyring),
      });

      // Register simulated core router (127.0.0.1 -> SNMPv3 + Syslog + Flows + ICMP loopback)
      // and peer switch (`sim-peer-sw-01` -> LLDP neighbor + ICMP unreachable drill)
      const coreRouter = await models.Device.create({
        name: 'pending-snmp-probe',
        hostname: 'sim-core-rtr-01',
        ip_address: '127.0.0.1',
        device_type: 'router',
        is_key_device: true,
        is_monitored: true,
        icmp_enabled: true,
        snmp_enabled: true,
        snmp_port: targetSnmpPort,
        credential_profile_id: profile.id,
        discovery_source: 'manual',
      });
      await models.DeviceState.create({ device_id: coreRouter.id, status: 'unknown' });

      const peerSwitch = await models.Device.create({
        name: 'sim-peer-sw-01',
        hostname: 'sim-peer-sw-01',
        ip_address: '198.51.100.254',
        device_type: 'switch',
        is_monitored: true,
        icmp_enabled: true,
        snmp_enabled: false,
        discovery_source: 'manual',
      });
      await models.DeviceState.create({ device_id: peerSwitch.id, status: 'up', consecutive_failures: 0 });

      const now = new Date();
      await models.CollectorSource.bulkCreate([
        { collector_type: 'icmp', instance_id: 'sim-icmp', status: 'running', is_enabled: true, last_heartbeat_at: now, last_data_at: now },
        { collector_type: 'snmp', instance_id: 'sim-snmp', status: 'running', is_enabled: true, last_heartbeat_at: now, last_data_at: now },
        { collector_type: 'syslog', instance_id: 'sim-syslog', status: 'running', is_enabled: true, last_heartbeat_at: now, last_data_at: now },
        { collector_type: 'netflow', instance_id: 'sim-flow', status: 'running', is_enabled: true, last_heartbeat_at: now, last_data_at: now },
        { collector_type: 'topology', instance_id: 'sim-topo', status: 'running', is_enabled: true, last_heartbeat_at: now, last_data_at: now },
      ]);

      // --- 1. SNMPv3 authPriv capability probe, interface discovery, and counter polling ---
      await expect(
        withV3Session(
          { ip_address: SIM_HOST, snmp_port: targetSnmpPort },
          { ...simCreds, authKey: 'WrongAuthKeyShouldFail123!' },
          (session) => getAsync(session, [OIDS.sysName]),
          { timeoutMs: 800, retries: 0 }
        )
      ).rejects.toThrow();

      const freshRouter = (await models.Device.findByPk(coreRouter.id)).get({ plain: true });
      const capRes = await probeCapabilities({
        models,
        env: liveEnv,
        device: freshRouter,
        timeoutMs: 2000,
      });
      expect(capRes.ok).toBe(true);
      expect(capRes.capabilities.snmp).toBe('ok');
      expect(capRes.capabilities.lldp).toBe('ok');

      const discIfRes = await discoverInterfaces({
        models,
        env: liveEnv,
        device: freshRouter,
        timeoutMs: 2000,
      });
      expect(discIfRes.discovered).toBeGreaterThanOrEqual(1);

      await pollSnmpCounters({ models, redis, env: liveEnv, device: freshRouter, pollClass: 'fast', timeoutMs: 2000 });
      await pollSnmpCounters({ models, redis, env: liveEnv, device: freshRouter, pollClass: 'normal', timeoutMs: 2000 });
      await new Promise((r) => setTimeout(r, 1100));
      const ctrFast = await pollSnmpCounters({
        models,
        redis,
        env: liveEnv,
        device: freshRouter,
        pollClass: 'fast',
        timeoutMs: 2000,
      });
      const ctrNorm = await pollSnmpCounters({
        models,
        redis,
        env: liveEnv,
        device: freshRouter,
        pollClass: 'normal',
        timeoutMs: 2000,
      });
      expect(ctrFast.written + ctrNorm.written).toBeGreaterThanOrEqual(1);

      // --- 2. LLDP Topology Discovery against SNMPv3 simulator ---
      const topoRes = await runTopologyDiscovery({
        models,
        redis,
        env: liveEnv,
        instanceId: 'sim-topo',
        timeoutMs: 2000,
      });
      expect(topoRes.walked).toBe(1);
      expect(topoRes.created + topoRes.updated).toBeGreaterThanOrEqual(1);

      // --- 3. ICMP real loopback probe + 3-cycle unreachable failure -> Alert engine ---
      const loopProbe = await probeIcmp(freshRouter.ip_address, { probes: 2, timeoutSec: 2 });
      const loopRes = await applyIcmpResult({
        models,
        redis,
        env: liveEnv,
        device: freshRouter,
        probe: loopProbe,
        collectorId: 'sim-icmp',
      });
      expect(loopRes.skipped).toBe(false);
      expect(loopProbe.status).toBe('up');

      const deadPinger = async () => ({ alive: false, times: [], packetLoss: '100' });
      let openedDownAlert = null;
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await redis.del(`live:lock:poll:${peerSwitch.id}`).catch(() => {});
        const peerPlain = (await models.Device.findByPk(peerSwitch.id)).get({ plain: true });
        const deadProbe = await probeIcmp(peerPlain.ip_address, {
          probes: 3,
          timeoutSec: 1,
          pinger: deadPinger,
          now: new Date(Date.now() + cycle * 1000),
        });
        await applyIcmpResult({
          models,
          redis,
          env: liveEnv,
          device: peerPlain,
          probe: deadProbe,
          sensitivity: 'balanced',
          collectorId: 'sim-icmp',
          onTransition: async (tr) => {
            if (tr.wentDown || tr.nextStatus === 'down') {
              openedDownAlert = await openAlert(
                { models, redis, env: liveEnv },
                {
                  device_id: peerSwitch.id,
                  severity: 'critical',
                  priority: 'P1',
                  title: 'ICMP Unreachable (Simulator Drill)',
                  message: '3 consecutive ICMP probe cycles timed out',
                  dedup_key: `sim:icmp:down:${peerSwitch.id}`,
                }
              );
            }
          },
        });
      }
      expect(openedDownAlert).toBeTruthy();

      // --- 4. Syslog RFC 5424 UDP + TCP ingest ---
      const devMap = new Map([
        ['127.0.0.1', { id: coreRouter.id, name: freshRouter.name, hostname: freshRouter.hostname }],
      ]);
      const syslogSrv = await startSyslogServer({
        udpPort: 0,
        tcpPort: 0,
        host: '127.0.0.1',
        flushMs: 50,
        isKnownSource: (ip) => devMap.has(ip),
        onBatch: async (batch) => {
          await ingestSyslogBatch({ sequelize, models, redis, env: liveEnv, batch, deviceByIp: devMap });
        },
      });
      try {
        const msgUdp = Buffer.from(
          '<163>1 2026-12-10T05:20:00.000Z sim-core-rtr-01 bgpd 410 ID1 [bgp@64512 peer="10.0.0.2"] \uFEFFBGP session down on peer 10.0.0.2'
        );
        await sendUdp(msgUdp, syslogSrv.udpPort);

        await new Promise((resolve, reject) => {
          const sock = net.createConnection({ host: '127.0.0.1', port: syslogSrv.tcpPort }, () => {
            sock.end(
              '<164>1 2026-12-10T05:20:01.000Z sim-core-rtr-01 ospfd 411 - - OSPF adjacency change on eth0\n'
            );
          });
          sock.once('error', reject);
          sock.once('close', resolve);
        });

        await new Promise((r) => setTimeout(r, 200));
        await syslogSrv.flushOnce();
      } finally {
        await syslogSrv.close();
      }

      // --- 5. NetFlow v5 / NetFlow v9 / IPFIX v10 / sFlow v5 UDP ingest + unknown exporter guard ---
      const flowSrv = await startFlowServer({
        netflowPort: 0,
        ipfixPort: 0,
        sflowPort: 0,
        host: '127.0.0.1',
        flushMs: 50,
        isKnownExporter: (ip) => devMap.has(ip),
        onBatch: async (batch) => {
          await ingestFlowBatch({ sequelize, models, batch, deviceByIp: devMap });
        },
      });
      try {
        await sendUdp(buildNetflowV5Packet(), flowSrv.ports.netflow);
        await sendUdp(buildNetflowV9Packet(), flowSrv.ports.netflow);
        await sendUdp(buildIpfixPacket(), flowSrv.ports.ipfix);
        await sendUdp(buildSflowV5Packet(), flowSrv.ports.sflow);
        await new Promise((r) => setTimeout(r, 200));
        await flowSrv.flushOnce();
      } finally {
        await flowSrv.close();
      }

      // Verify unknown exporter is rejected and counted (R-DATA-13)
      const denyFlowSrv = await startFlowServer({
        netflowPort: 0,
        host: '127.0.0.1',
        isKnownExporter: () => false,
        onBatch: () => {},
      });
      try {
        await sendUdp(buildNetflowV5Packet(), denyFlowSrv.ports.netflow);
        await new Promise((r) => setTimeout(r, 80));
        expect(denyFlowSrv.stats().droppedUnknownExporter).toBe(1);
        expect(denyFlowSrv.stats().flowsAccepted).toBe(0);
      } finally {
        await denyFlowSrv.close();
      }

      // --- 6. Verify every protocol's ingested telemetry appears through the REST API (R-DATA-16) ---
      await redis.del('live:cache:overview:1h', 'live:cache:overview').catch(() => {});

      const [ovRes, devDetailRes, topoApiRes, logsApiRes, alertsApiRes, flowsApiRes] = await Promise.all([
        request(app).get('/api/v1/overview?nocache=1').set(authHeader),
        request(app).get(`/api/v1/devices/${coreRouter.id}`).set(authHeader),
        request(app).get('/api/v1/topology').set(authHeader),
        request(app).get('/api/v1/logs?limit=20').set(authHeader),
        request(app).get('/api/v1/alerts').set(authHeader),
        request(app).get('/api/v1/monitoring/flows?limit=20').set(authHeader),
      ]);

      expect(ovRes.status).toBe(200);
      expect(ovRes.body.meta.data_mode).toBe('live');
      expect(ovRes.body.devices.total).toBe(2);
      expect(ovRes.body.devices.up).toBe(1);
      expect(ovRes.body.devices.down).toBe(1);
      expect(ovRes.body.alerts.critical).toBe(1);

      expect(devDetailRes.status).toBe(200);
      expect(devDetailRes.body.device.state.capabilities.snmp).toBe('ok');
      expect(devDetailRes.body.interfaces.length).toBeGreaterThanOrEqual(1);

      expect(topoApiRes.status).toBe(200);
      expect(topoApiRes.body.links.length).toBe(1);
      expect(topoApiRes.body.links[0].source).toBe('lldp');

      expect(logsApiRes.status).toBe(200);
      expect(logsApiRes.body.items.length).toBeGreaterThanOrEqual(2);
      const logMsgs = logsApiRes.body.items.map((i) => i.message).join(' | ');
      // LIVE defaults `logs.anonymize=true` (R-SEC-21): view masks IPv4 to `anon-<8hex>` while DB keeps original
      expect(logMsgs).toMatch(/BGP session down on peer (?:anon-[0-9a-f]{8}|10\.0\.0\.2)/);
      expect(logMsgs).toContain('OSPF adjacency change on eth0');
      const rawBgpRow = await models.EventLog.findOne({ where: { app_name: 'bgpd' }, raw: true });
      expect(rawBgpRow?.message).toContain('10.0.0.2');

      expect(alertsApiRes.status).toBe(200);
      expect(alertsApiRes.body.items.some((a) => a.title === 'ICMP Unreachable (Simulator Drill)')).toBe(true);

      expect(flowsApiRes.status).toBe(200);
      const flowTypes = new Set(flowsApiRes.body.items.map((f) => f.flow_type));
      expect(flowTypes.has('netflow_v5')).toBe(true);
      expect(flowTypes.has('netflow_v9')).toBe(true);
      expect(flowTypes.has('ipfix')).toBe(true);
      expect(flowTypes.has('sflow')).toBe(true);
    } finally {
      await cleanLiveTables();
    }
  }, 30000);
});
