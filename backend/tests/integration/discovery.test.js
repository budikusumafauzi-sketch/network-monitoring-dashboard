'use strict';

const dgram = require('dgram');
const path = require('path');
const request = require('supertest');
const snmp = require('net-snmp');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const { getEnv } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createApp } = require('../../app');
const authService = require('../../src/services/auth');
const { parseKeyring, encrypt } = require('../../src/utils/crypto');
const {
  sweepSubnet,
  checkSubnetSweepEligibility,
  registerUnknownNeighborIfAuthorized,
  readSubnetSweepIntervalMin,
  getDiscoveryStats,
} = require('../../src/services/discovery');

async function startSimSnmpV3Host({ sysName, sysDescr, sysObjectId, username, authKey, privKey, engineHex }) {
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
      engineID: engineHex,
    },
    () => {}
  );
  await new Promise((r) => setTimeout(r, 40));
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
    mib.registerProvider({ name, type: snmp.MibProviderType.Scalar, oid, scalarType, maxAccess: snmp.MaxAccess['read-only'] });
    mib.setScalarValue(name, val);
  };
  addScalar('sysDescr', '1.3.6.1.2.1.1.1', snmp.ObjectType.OctetString, sysDescr);
  addScalar('sysObjectID', '1.3.6.1.2.1.1.2', snmp.ObjectType.OID, sysObjectId);
  addScalar('sysUpTime', '1.3.6.1.2.1.1.3', snmp.ObjectType.TimeTicks, 360000);
  addScalar('sysName', '1.3.6.1.2.1.1.5', snmp.ObjectType.OctetString, sysName);
  addScalar('sysServices', '1.3.6.1.2.1.1.7', snmp.ObjectType.Integer, 6);
  return { port, close: () => { try { agent.close(); } catch (_e) { /* noop */ } } };
}

describe('T-121 Subnet discovery and device auto-registration (owner G0 FEEDBACK)', () => {
  let env;
  let sequelize;
  let models;
  let redis;
  let app;
  let adminUser;
  let adminToken;
  let operatorToken;
  let credProfile;
  const agents = [];
  const createdSubnetIds = [];
  const createdUserIds = [];
  const tag = `t121_${Date.now()}`;

  const CIDR = '10.240.121.0/28'; // 14 usable hosts: .1 .. .14
  const SNMP_HOSTS = [
    { ip: '10.240.121.2', sysName: `${tag}-core-rtr`, sysDescr: 'Cisco IOS XR Software, ASR 9000 Series', sysObjectId: '1.3.6.1.4.1.9.1.1017', expectType: 'router' },
    { ip: '10.240.121.3', sysName: `${tag}-edge-sw`, sysDescr: 'Arista Networks EOS DCS-7280SR', sysObjectId: '1.3.6.1.4.1.30065.1.1', expectType: 'switch' },
    { ip: '10.240.121.4', sysName: `${tag}-fw-ha`, sysDescr: 'FortiGate-600F v7.4.2 firewall', sysObjectId: '1.3.6.1.4.1.12356.101.1', expectType: 'firewall' },
  ];
  const PING_ONLY_HOSTS = ['10.240.121.5', '10.240.121.6'];
  const LLDP_IN_SUBNET = '10.240.121.11';
  const LLDP_OUTSIDE = '10.241.99.55';
  const portByIp = new Map();

  beforeAll(async () => {
    env = { ...getEnv(), DATA_MODE: 'demo', RATE_LIMIT_LOGIN_MAX: 200 };
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env, { role: 'test-disc' });

    const triggered = [];
    app = createApp({
      env,
      models,
      redis,
      onSubnetEnabled: async (id, reason) => triggered.push({ id, reason }),
    });

    // Clean any leftovers from previous aborted runs
    await models.Device.destroy({
      where: {
        ip_address: [
          ...SNMP_HOSTS.map((h) => h.ip),
          ...PING_ONLY_HOSTS,
          LLDP_IN_SUBNET,
          LLDP_OUTSIDE,
        ],
      },
    });
    await models.MonitoredSubnet.destroy({
      where: { cidr: [CIDR, '10.240.122.0/28', '10.240.123.0/28'] },
    });

    const hash = await authService.hashPassword('StrongT121!Pass2026');
    for (const role of ['admin', 'operator']) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@noc.test`,
        display_name: `T121 ${role}`,
        password_hash: hash,
        role,
        is_active: true,
      });
      createdUserIds.push(u.id);
      const r = await request(app).post('/api/auth/login').send({ email: u.email, password: 'StrongT121!Pass2026' });
      if (role === 'admin') {
        adminUser = u;
        adminToken = r.body.accessToken || r.body.access_token;
      } else {
        operatorToken = r.body.accessToken || r.body.access_token;
      }
    }

    const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
    credProfile = await models.CredentialProfile.create({
      name: `${tag}-snmpv3`,
      type: 'snmpv3',
      username: 'noc_disc_v3',
      security_level: 'authPriv',
      auth_protocol: 'sha256',
      auth_key_enc: encrypt('DiscAuthSecret2026!', keyring),
      priv_protocol: 'aes',
      priv_key_enc: encrypt('DiscPrivSecret2026!', keyring),
    });

    // Boot 3 authentic RFC-3414 UDP SNMPv3 agents on ephemeral ports
    for (let i = 0; i < SNMP_HOSTS.length; i += 1) {
      const h = SNMP_HOSTS[i];
      const a = await startSimSnmpV3Host({
        sysName: h.sysName,
        sysDescr: h.sysDescr,
        sysObjectId: h.sysObjectId,
        username: 'noc_disc_v3',
        authKey: 'DiscAuthSecret2026!',
        privKey: 'DiscPrivSecret2026!',
        engineHex: `8000B98380121000000000000000000${i + 1}`,
      });
      agents.push(a);
      portByIp.set(h.ip, a.port);
    }
  });

  afterAll(async () => {
    for (const a of agents) a.close();
    const allTestIps = [...SNMP_HOSTS.map((h) => h.ip), ...PING_ONLY_HOSTS, LLDP_IN_SUBNET, LLDP_OUTSIDE];
    const devs = await models.Device.findAll({ where: { ip_address: allTestIps }, attributes: ['id'], raw: true });
    if (devs.length) {
      await models.EventLog.destroy({ where: { device_id: devs.map((d) => d.id) } });
      await models.Device.destroy({ where: { id: devs.map((d) => d.id) } });
    }
    if (createdSubnetIds.length) await models.MonitoredSubnet.destroy({ where: { id: createdSubnetIds } });
    if (credProfile) await models.CredentialProfile.destroy({ where: { id: credProfile.id } });
    await models.CollectorSource.destroy({ where: { instance_id: `test-${tag}` } });
    if (createdUserIds.length) await models.User.destroy({ where: { id: createdUserIds } });
    if (redis) await redis.quit();
    await closeSequelize();
  });

  it('registers 3 SNMPv3 + 2 ping-only hosts on /28 once, 0 on re-run, and never auto-deletes', async () => {
    // Setting default verified
    const sweepMin = await readSubnetSweepIntervalMin(models);
    expect(sweepMin).toBe(60);

    // Create authorized /28 subnet with credential_profile_id via API
    const subRes = await request(app)
      .post('/api/v1/subnets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        cidr: CIDR,
        label: `${tag} Simulator Lab`,
        is_enabled: true,
        discovery_enabled: true,
        authorized: true,
        authorization_note: 'Authorized test simulator lab /28 sweep',
        credential_profile_id: credProfile.id,
      });
    expect(subRes.status).toBe(201);
    const subnetId = subRes.body.id || subRes.body.subnet?.id;
    expect(subnetId).toBeGreaterThan(0);
    createdSubnetIds.push(subnetId);
    expect(subRes.body.credential_profile_id ?? subRes.body.subnet?.credential_profile_id).toBe(credProfile.id);

    const aliveSet = new Set([...SNMP_HOSTS.map((h) => h.ip), ...PING_ONLY_HOSTS]);
    const probedRun1 = [];
    const simPinger = async (ip) => {
      probedRun1.push(ip);
      if (aliveSet.has(ip)) return { alive: true, times: [1.4], packetLoss: '0' };
      return { alive: false, times: [], packetLoss: '100', output: 'Request timed out' };
    };
    const snmpTargetResolver = (ip) => (portByIp.has(ip) ? { ip_address: '127.0.0.1', snmp_port: portByIp.get(ip) } : null);

    // Run 1: 14 usable hosts probed -> 5 respond -> 5 registered (3 SNMPv3 + 2 ICMP-only)
    const r1 = await sweepSubnet({
      models,
      redis,
      env,
      subnetId,
      pinger: simPinger,
      snmpTargetResolver,
      concurrency: 10,
      maxPerSec: 50,
      discoverIfs: false,
      allowSimulatorInDemo: true,
      instanceId: `test-${tag}`,
    });
    expect(r1.skipped).toBe(false);
    expect(r1.total_hosts).toBe(14);
    expect(r1.probed).toBe(14);
    expect(r1.responded).toBe(5);
    expect(r1.registered).toBe(5);
    expect(r1.registered_snmp).toBe(3);
    expect(r1.registered_icmp_only).toBe(2);

    // Verify all 5 created devices (attributes, conservative type inference, ICMP-only note)
    for (const h of SNMP_HOSTS) {
      const d = await models.Device.findOne({ where: { ip_address: h.ip }, raw: true });
      expect(d).toBeTruthy();
      expect(d.discovery_source).toBe('discovered');
      expect(Boolean(d.is_monitored)).toBe(true);
      expect(Boolean(d.snmp_enabled)).toBe(true);
      expect(d.name).toBe(h.sysName);
      expect(d.device_type).toBe(h.expectType);
      expect(d.credential_profile_id).toBe(credProfile.id);
    }
    for (const ip of PING_ONLY_HOSTS) {
      const d = await models.Device.findOne({ where: { ip_address: ip }, raw: true });
      expect(d).toBeTruthy();
      expect(d.discovery_source).toBe('discovered');
      expect(Boolean(d.is_monitored)).toBe(true);
      expect(Boolean(d.snmp_enabled)).toBe(false);
      expect(d.name).toBe(ip);
      expect(d.device_type).toBe('server');
      expect(d.description).toMatch(/Defaulted device_type to server/i);
    }

    // Verify subnet last_scan_at & last_sweep_summary persisted
    const subAfter = await models.MonitoredSubnet.findByPk(subnetId, { raw: true });
    expect(subAfter.last_scan_at).toBeTruthy();
    expect(subAfter.last_sweep_summary.registered).toBe(5);

    // Run 2 (idempotent re-run; even if a previously registered host stops answering, NEVER auto-delete!)
    aliveSet.delete(PING_ONLY_HOSTS[0]);
    const probedRun2 = [];
    const r2 = await sweepSubnet({
      models,
      redis,
      env,
      subnetId,
      pinger: async (ip) => {
        probedRun2.push(ip);
        return { alive: aliveSet.has(ip), times: aliveSet.has(ip) ? [1.2] : [], packetLoss: aliveSet.has(ip) ? '0' : '100' };
      },
      snmpTargetResolver,
      concurrency: 10,
      maxPerSec: 50,
      discoverIfs: false,
      allowSimulatorInDemo: true,
      instanceId: `test-${tag}`,
    });
    expect(r2.skipped_known).toBe(5);
    expect(r2.probed).toBe(9); // Only the 9 unknown IPs probed!
    expect(r2.registered).toBe(0);
    // Offline host must STILL exist (never auto-delete)
    expect(await models.Device.findOne({ where: { ip_address: PING_ONLY_HOSTS[0] }, raw: true })).toBeTruthy();
    expect(getDiscoveryStats().devicesRegistered).toBeGreaterThanOrEqual(5);
  }, 20000);

  it('sends ZERO probes to disabled, discovery-disabled, unauthorized, /21, or unguarded DEMO subnets', async () => {
    let probeCalls = 0;
    const countingPinger = async () => {
      probeCalls += 1;
      return { alive: false, times: [], packetLoss: '100' };
    };

    // 1. Disabled subnet
    const disabledSub = await models.MonitoredSubnet.create({
      cidr: '10.240.122.0/28',
      label: `${tag} disabled`,
      is_enabled: false,
      discovery_enabled: true,
      authorized_by: adminUser.id,
      authorized_at: new Date(),
      authorization_note: 'Disabled subnet',
    });
    createdSubnetIds.push(disabledSub.id);
    const resDis = await sweepSubnet({ models, env, subnetId: disabledSub.id, pinger: countingPinger, allowSimulatorInDemo: true });
    expect(resDis.skipped).toBe(true);
    expect(resDis.reason).toBe('disabled');

    // 2. discovery_enabled = false
    const noDiscSub = await models.MonitoredSubnet.create({
      cidr: '10.240.123.0/28',
      label: `${tag} no-disc`,
      is_enabled: true,
      discovery_enabled: false,
      authorized_by: adminUser.id,
      authorized_at: new Date(),
      authorization_note: 'No discovery',
    });
    createdSubnetIds.push(noDiscSub.id);
    const resNoDisc = await sweepSubnet({ models, env, subnetId: noDiscSub.id, pinger: countingPinger, allowSimulatorInDemo: true });
    expect(resNoDisc.skipped).toBe(true);
    expect(resNoDisc.reason).toBe('discovery_disabled');

    // 3. Unauthorized synthetic rows (missing authorized_by / missing note / too wide /21)
    const resUnauth = await sweepSubnet({
      models,
      env,
      subnet: { id: 0, cidr: '10.240.124.0/28', is_enabled: true, discovery_enabled: true, authorized_by: null, authorized_at: null, authorization_note: null },
      pinger: countingPinger,
      allowSimulatorInDemo: true,
    });
    expect(resUnauth.skipped).toBe(true);
    expect(resUnauth.reason).toBe('unauthorized');

    expect(
      checkSubnetSweepEligibility({
        cidr: '10.240.0.0/21',
        is_enabled: true,
        discovery_enabled: true,
        authorized_by: 1,
        authorized_at: new Date(),
        authorization_note: 'Too wide',
      })
    ).toEqual({ allowed: false, reason: 'cidr_too_wide' });

    // 4. Default DEMO mode executes ZERO real sweeps (R-DATA-04)
    const resDemo = await sweepSubnet({ models, env, subnetId: createdSubnetIds[0], pinger: countingPinger });
    expect(resDemo.skipped).toBe(true);
    expect(resDemo.reason).toBe('demo_mode_disabled');

    expect(probeCalls).toBe(0);

    // 5. API manual trigger checks RBAC, eligibility, and DEMO guard
    const denyOp = await request(app)
      .post(`/api/v1/subnets/${createdSubnetIds[0]}/discover`)
      .set('Authorization', `Bearer ${operatorToken}`);
    expect(denyOp.status).toBe(403);

    const inelig = await request(app)
      .post(`/api/v1/subnets/${disabledSub.id}/discover`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(inelig.status).toBe(409);

    const demoTrig = await request(app)
      .post(`/api/v1/subnets/${createdSubnetIds[0]}/discover`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(demoTrig.status).toBe(202);
    expect(demoTrig.body.simulated).toBe(true);
  });

  it('auto-registers unknown LLDP/CDP neighbors ONLY when inside an enabled authorized subnet', async () => {
    const inside = await registerUnknownNeighborIfAuthorized(
      { models, redis, env, allowSimulatorInDemo: true, snmpTargetResolver: () => null },
      { neighbor: { source: 'lldp', remoteIp: LLDP_IN_SUBNET, remoteSysName: `${tag}-lldp-in` } }
    );
    expect(inside).toBeTruthy();
    expect(inside.ip_address).toBe(LLDP_IN_SUBNET);
    expect(inside.discovery_source).toBe('discovered');

    const outside = await registerUnknownNeighborIfAuthorized(
      { models, redis, env, allowSimulatorInDemo: true, snmpTargetResolver: () => null },
      { neighbor: { source: 'cdp', remoteIp: LLDP_OUTSIDE, remoteSysName: `${tag}-cdp-out` } }
    );
    expect(outside).toBeNull();
    expect(await models.Device.findOne({ where: { ip_address: LLDP_OUTSIDE }, raw: true })).toBeNull();
  });
});
