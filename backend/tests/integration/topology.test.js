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
  computeLinkKey,
  parseLldpManAddrSuffix,
  runTopologyDiscovery,
  reconcileDiscoveredLinks,
} = require('../../src/services/topology');

async function startLldpSnmpAgent({ username, authKey, privKey, remoteChassisMac, remoteSysName, remotePort, cdpIpBytes, cdpDevId, cdpPort }) {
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
      engineID: '8000B98380AABBCCDDEEFF0011223344',
    },
    () => {}
  );
  await new Promise((r) => setTimeout(r, 50));

  agent.getAuthorizer().addUser({
    name: username,
    level: snmp.SecurityLevel.authPriv,
    authProtocol: snmp.AuthProtocols.sha256,
    authKey,
    privProtocol: snmp.PrivProtocols.aes,
    privKey,
  });

  const mib = agent.getMib();

  // lldpLocPortTable (1.0.8802.1.1.2.1.3.7.1)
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
  mib.addTableRow('lldpLocPortTable', [1, 'HundredGigE0/0/0/1']);

  // lldpRemTable (1.0.8802.1.1.2.1.4.1.1) indexed by (timeMark, localPortNum, remIndex)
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
  mib.addTableRow('lldpRemTable', [0, 1, 1, remoteChassisMac, remotePort, remoteSysName]);

  // cdpCacheTable (1.3.6.1.4.1.9.9.23.1.2.1.1) indexed by (ifIndex, deviceIndex)
  mib.registerProvider({
    name: 'cdpCacheTable',
    type: snmp.MibProviderType.Table,
    oid: '1.3.6.1.4.1.9.9.23.1.2.1.1',
    maxAccess: snmp.MaxAccess['not-accessible'],
    tableColumns: [
      { number: 1, name: 'cdpIfIdx', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 2, name: 'cdpDevIdx', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 4, name: 'cdpCacheAddress', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 6, name: 'cdpCacheDeviceId', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
      { number: 7, name: 'cdpCacheDevicePort', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
    ],
    tableIndex: [{ columnName: 'cdpIfIdx' }, { columnName: 'cdpDevIdx' }],
  });
  mib.addTableRow('cdpCacheTable', [2, 1, Buffer.from(cdpIpBytes), cdpDevId, cdpPort]);

  return { port, close: () => { try { agent.close(); } catch (_e) { /* noop */ } } };
}

describe('T-109 Topology service, LLDP/CDP discovery, 3-cycle aging & API (P-09)', () => {
  let env;
  let sequelize;
  let models;
  let redis;
  let app;
  let adminToken;
  let operatorToken;
  let agent;
  let devA;
  let devB;
  let credId;
  const createdUserIds = [];
  const tag = `t109_${Date.now()}`;

  beforeAll(async () => {
    env = { ...getEnv(), DATA_MODE: 'demo', RATE_LIMIT_LOGIN_MAX: 200 };
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env, { role: 'test-topo' });
    app = createApp({ env, models, redis });

    const hash = await authService.hashPassword('StrongT109!Pass2026');
    for (const role of ['admin', 'operator']) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@noc.test`,
        display_name: `T109 ${role}`,
        password_hash: hash,
        role,
        is_active: true,
      });
      createdUserIds.push(u.id);
      const r = await request(app).post('/api/auth/login').send({ email: u.email, password: 'StrongT109!Pass2026' });
      if (role === 'admin') adminToken = r.body.accessToken || r.body.access_token;
      else operatorToken = r.body.accessToken || r.body.access_token;
    }

    await models.Device.destroy({ where: { ip_address: ['127.0.0.1', '10.250.109.2'] } });

    agent = await startLldpSnmpAgent({
      username: 'noc_lldp',
      authKey: 'AuthLldpKey2026!',
      privKey: 'PrivLldpKey2026!',
      remoteChassisMac: Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x09]),
      remoteSysName: `${tag}-sw-b`,
      remotePort: 'HundredGigE0/0/0/2',
      cdpIpBytes: [10, 250, 109, 99], // unknown neighbor IP -> triggers onUnknownNeighbor hook!
      cdpDevId: `${tag}-unknown-cdp`,
      cdpPort: 'Gi0/1',
    });

    const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
    const cred = await models.CredentialProfile.create({
      name: `${tag}-cred`,
      type: 'snmpv3',
      username: 'noc_lldp',
      security_level: 'authPriv',
      auth_protocol: 'sha256',
      auth_key_enc: encrypt('AuthLldpKey2026!', keyring),
      priv_protocol: 'aes',
      priv_key_enc: encrypt('PrivLldpKey2026!', keyring),
    });
    credId = cred.id;

    devA = await models.Device.create({
      name: `${tag}-rtr-a`,
      ip_address: '127.0.0.1',
      device_type: 'router',
      is_monitored: true,
      snmp_enabled: true,
      snmp_port: agent.port,
      credential_profile_id: cred.id,
      discovery_source: 'manual',
    });
    devB = await models.Device.create({
      name: `${tag}-sw-b`,
      ip_address: '10.250.109.2',
      mac_address: 'DE:AD:BE:EF:01:09',
      device_type: 'switch',
      is_monitored: true,
      discovery_source: 'manual',
    });

    const now = new Date();
    await models.DeviceState.bulkCreate([
      {
        device_id: devA.id,
        status: 'up',
        status_since: now,
        last_rtt_ms: 0.8,
        capabilities: { icmp: 'ok', snmp: 'ok', lldp: 'ok', cdp: 'ok', bgp: 'ok', ospf: 'ok' },
        updated_at: now,
      },
      { device_id: devB.id, status: 'up', status_since: now, last_rtt_ms: 1.2, updated_at: now },
    ]);

    await models.DeviceInterface.bulkCreate([
      { device_id: devA.id, if_index: 1, if_name: 'HundredGigE0/0/0/1', speed_bps: 100_000_000_000, is_uplink: true, poll_class: 'fast', updated_at: now },
      { device_id: devB.id, if_index: 2, if_name: 'HundredGigE0/0/0/2', speed_bps: 100_000_000_000, is_uplink: true, poll_class: 'fast', updated_at: now },
    ]);
  });

  afterAll(async () => {
    if (agent) agent.close();
    if (devA && devB) {
      await models.EventLog.destroy({ where: { device_id: [devA.id, devB.id] } });
      await models.NetworkLink.destroy({ where: { a_device_id: [devA.id, devB.id] } });
      await models.NetworkLink.destroy({ where: { b_device_id: [devA.id, devB.id] } });
      await models.Device.destroy({ where: { id: [devA.id, devB.id] } });
    }
    if (credId) await models.CredentialProfile.destroy({ where: { id: credId } });
    await models.CollectorSource.destroy({ where: { instance_id: `test-${tag}` } });
    if (createdUserIds.length) await models.User.destroy({ where: { id: createdUserIds } });
    if (redis) await redis.quit();
    await closeSequelize();
  });

  it('computes symmetric port-sensitive linkKey and parses LLDP management address suffix', () => {
    const k1 = computeLinkKey({ deviceId: 10, ifId: 1 }, { deviceId: 20, ifId: 2 });
    const k2 = computeLinkKey({ deviceId: 20, ifId: 2 }, { deviceId: 10, ifId: 1 });
    const k3 = computeLinkKey({ deviceId: 10, ifId: 3 }, { deviceId: 20, ifId: 2 });
    expect(k1).toHaveLength(64);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);

    expect(parseLldpManAddrSuffix('0.1.2.1.4.10.20.30.40')).toEqual({
      remKey: '0.1.2',
      ip: '10.20.30.40',
    });
  });

  it('discovers real SNMPv3 LLDP link, fires unknown CDP neighbor hook, and ages stale link down after 3 cycles', async () => {
    const unknownSeen = [];
    const t0 = new Date('2026-12-08T15:00:00.000Z');
    const r1 = await runTopologyDiscovery({
      models,
      redis,
      env,
      now: t0,
      instanceId: `test-${tag}`,
      timeoutMs: 1500,
      retries: 0,
      onUnknownNeighbor: async ({ neighbor }) => {
        unknownSeen.push(neighbor);
        return null;
      },
    });
    expect(r1.walked).toBeGreaterThanOrEqual(1);
    expect(r1.created).toBe(1);
    expect(unknownSeen.some((n) => n.source === 'cdp' && n.remoteIp === '10.250.109.99')).toBe(true);

    const link = await models.NetworkLink.findOne({ where: { a_device_id: devA.id, b_device_id: devB.id }, raw: true });
    expect(link).toBeTruthy();
    expect(link.source).toBe('lldp');
    expect(link.link_class).toBe('backbone_100g');
    expect(link.status).toBe('up');

    // Manual link must NEVER be aged down
    const manualRes = await request(app)
      .post('/api/v1/topology/links')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ a_device_id: devA.id, b_device_id: devB.id, link_class: 'redundant', is_redundant: true, speed_bps: 10_000_000_000 });
    expect(manualRes.status).toBe(201);
    expect(manualRes.body.link.source).toBe('manual');
    const manualId = manualRes.body.link.id;

    // 2 cycles later (120s < 180s staleAfterSec): LLDP link still UP
    await reconcileDiscoveredLinks({
      models,
      redis,
      env,
      discoveries: [],
      staleAfterSec: 180,
      now: new Date(t0.getTime() + 120_000),
    });
    expect((await models.NetworkLink.findByPk(link.id, { raw: true })).status).toBe('up');

    // Past 3 cycles (181s > 180s): LLDP link aged DOWN, manual link stays UP!
    const ageRes = await reconcileDiscoveredLinks({
      models,
      redis,
      env,
      discoveries: [],
      staleAfterSec: 180,
      now: new Date(t0.getTime() + 181_000),
    });
    expect(ageRes.agedDown).toBeGreaterThanOrEqual(1);
    expect((await models.NetworkLink.findByPk(link.id, { raw: true })).status).toBe('down');
    expect((await models.NetworkLink.findByPk(manualId, { raw: true })).status).toBe('up');

    // Verify topology EventLogs were recorded
    const topoEvs = await models.EventLog.count({ where: { device_id: devA.id, source_type: 'topology' } });
    expect(topoEvs).toBeGreaterThanOrEqual(3); // lldp added + manual added + lldp aged down

    // Clean up manual link via DELETE API
    const delDeny = await request(app)
      .delete(`/api/v1/topology/links/${manualId}`)
      .set('Authorization', `Bearer ${operatorToken}`);
    expect(delDeny.status).toBe(403);

    const delOk = await request(app)
      .delete(`/api/v1/topology/links/${manualId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delOk.status).toBe(200);
  });

  it('serves GET /api/v1/topology, /flows, position saves, and guards DEMO /discover', async () => {
    const posRes = await request(app)
      .put(`/api/v1/topology/nodes/${devA.id}/position`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ x: 420.5, y: 180.2 });
    expect(posRes.status).toBe(200);
    expect(posRes.body.saved).toBe(1);

    const mapRes = await request(app)
      .get('/api/v1/topology')
      .set('Authorization', `Bearer ${operatorToken}`);
    expect(mapRes.status).toBe(200);
    expect(mapRes.body.matrix.routing).toBe('BGP/OSPF');
    expect(mapRes.body.bar.nodes_total).toBeGreaterThanOrEqual(2);
    const nodeA = mapRes.body.nodes.find((n) => n.id === devA.id);
    expect(nodeA.position).toEqual({ x: 420.5, y: 180.2 });

    const flowRes = await request(app)
      .get('/api/v1/topology/flows?limit=25')
      .set('Authorization', `Bearer ${operatorToken}`);
    expect(flowRes.status).toBe(200);
    expect(Array.isArray(flowRes.body.items)).toBe(true);

    const discDemo = await request(app)
      .post('/api/v1/topology/discover')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(discDemo.status).toBe(202);
    expect(discDemo.body.simulated).toBe(true);
  });
});
