'use strict';
// @ts-check

const crypto = require('crypto');
const { Op } = require('sequelize');
const { hashPassword } = require('../src/services/auth');
const { computePolicyChecksum, getDefaultSettings, upsertSettingRow } = require('../src/services/settings');
const { computeLinkKey } = require('../src/services/topology');
const { upsertRollups } = require('../src/services/aggregation');
const { DEFAULT_DEMO_SEED, mulberry32, anchorTime } = require('../src/utils/prng');
const { seedInitial } = require('./initial');

const DEMO_USERS = Object.freeze([
  { username: 'alex.rivera', email: 'alex.rivera@noc.demo', role: 'admin', display_name: 'Alex Rivera', job_title: 'NOC Lead' },
  { username: 'jordan.chen', email: 'jordan.chen@noc.demo', role: 'operator', display_name: 'Jordan Chen', job_title: 'Senior Operator' },
  { username: 'devops.oncall', email: 'devops.oncall@noc.demo', role: 'triage', display_name: 'DevOps On-Call', job_title: 'Escalation Pool' },
  { username: 'viewer', email: 'viewer@noc.demo', role: 'user', display_name: 'Read-Only Viewer', job_title: 'Observer' },
]);

const DEMO_GROUPS = Object.freeze([
  { id: 1, name: 'core-layer', kind: 'layer', label: 'CORE LAYER // DUAL 100GBE MULTI-CHASSIS', sort_order: 1, meta: { ha_sync: 'ACTIVE-ACTIVE', mtu: '9216 (Jumbo)' } },
  { id: 2, name: 'distribution-layer', kind: 'layer', label: 'DISTRIBUTION LAYER', sort_order: 2, meta: { mtu: '9000' } },
  { id: 3, name: 'access-cluster', kind: 'cluster', label: 'ACCESS CLUSTER // CAMPUS WIRELESS (FLOORS 1-3)', sort_order: 3, meta: { down_badge_label: '1 Degraded' } },
  { id: 4, name: 'server-farm', kind: 'cluster', label: 'SERVER FARM // HYPERCONVERGED SAN/VLAN 20', sort_order: 4, meta: { vlan: 'VLAN-20', down_badge_label: 'I/O Isolated' } },
]);

const DEMO_SUBNETS = Object.freeze([
  { id: 1, cidr: '10.0.0.0/24', label: 'Core Backbone' },
  { id: 2, cidr: '10.0.1.0/24', label: 'Distribution Switching' },
  { id: 3, cidr: '10.0.2.0/24', label: 'Server Farm & DB' },
  { id: 4, cidr: '10.0.3.0/24', label: 'SAN / Storage Fabric' },
  { id: 5, cidr: '10.0.4.0/24', label: 'Wireless APs & Access' },
]);

const FIXED_DEMO_DEVICES = Object.freeze([
  {
    id: 1, name: 'Core-Router-01', ip_address: '10.0.0.1', device_type: 'router', vendor: 'Cisco', model: 'Catalyst 8500',
    firmware_version: '17.12.2', mac_address: '00:1A:2B:00:00:01', location: 'Rack A-01', group_id: 1, subnet_id: 1,
    is_key_device: true, rtt: 2.0, topology_meta: { label: 'Core-Router-01' },
  },
  {
    id: 2, name: 'Core-Router-02', ip_address: '10.0.0.2', device_type: 'router', vendor: 'Cisco', model: 'Catalyst 8500',
    firmware_version: '17.12.2', mac_address: '00:1A:2B:00:00:02', location: 'Rack A-02', group_id: 1, subnet_id: 1,
    is_key_device: false, rtt: 2.0, topology_meta: { label: 'Core-Router-02' },
  },
  {
    id: 14, name: 'Edge-Switch-01', ip_address: '10.0.1.13', device_type: 'switch', vendor: 'Juniper', model: 'EX4400',
    firmware_version: '23.4R1', mac_address: '00:1A:2B:00:01:0D', location: 'Rack B-04', group_id: 2, subnet_id: 2,
    is_key_device: false, rtt: 3.0, topology_meta: { label: 'Edge-Switch-01' },
  },
  {
    id: 15, name: 'Edge-Switch-02', ip_address: '10.0.1.14', device_type: 'switch', vendor: 'Juniper', model: 'EX4400',
    firmware_version: '23.4R1', mac_address: '00:1A:2B:00:01:0E', location: 'Rack B-05', group_id: 2, subnet_id: 2,
    is_key_device: true, rtt: 4.0, topology_meta: { label: 'Edge-Switch-02' },
  },
  {
    id: 28, name: 'Backup-NAS-01', ip_address: '10.0.3.40', device_type: 'server', device_subtype: 'storage', vendor: 'Synology', model: 'RackStation',
    firmware_version: '7.2.1', mac_address: '00:11:32:9F:8A:21', location: 'Rack C-02', group_id: 4, subnet_id: 4,
    is_key_device: false, down: true, error_code: 'ERR_TIMEOUT',
    impact_note: 'Nightly automated VM snapshot schedule halted. Failover redundant mirror taking partial replication load.',
    topology_meta: { label: 'Backup-NAS-01' },
  },
  {
    id: 32, name: 'AP-Cluster-Floor2', ip_address: '10.0.4.12', device_type: 'access_point', vendor: 'Aruba', model: 'AP-555',
    firmware_version: '10.5.0', mac_address: '00:1A:2B:00:04:0C', location: 'Zone-F2', group_id: 3, subnet_id: 5,
    is_key_device: false, down: true, error_code: 'UNREACHABLE',
    impact_note: 'Campus Floor 2 east wing wireless clients roaming to adjacent APs.',
    topology_meta: { label: 'AP-01 (Fl 2)' },
  },
  {
    id: 41, name: 'DB-Primary-Cluster', ip_address: '10.0.2.5', device_type: 'server', device_subtype: 'database', vendor: 'Dell', model: 'PowerEdge R750',
    firmware_version: '2.1.5', mac_address: '00:1A:2B:00:02:05', location: 'Rack D-01', group_id: 4, subnet_id: 3,
    is_key_device: true, rtt: 1.0, topology_meta: { label: 'DB-Primary' },
  },
  {
    id: 42, name: 'Web-App-Pool-01', ip_address: '10.0.2.11', device_type: 'server', device_subtype: 'application', vendor: 'Dell', model: 'PowerEdge R650',
    firmware_version: '2.1.5', mac_address: '00:1A:2B:00:02:0B', location: 'Rack D-03', group_id: 4, subnet_id: 3,
    is_key_device: false, rtt: 2.0, topology_meta: { label: 'Web-Pool-01' },
  },
  {
    id: 50, name: 'Firewall-Main-HA', ip_address: '10.0.0.254', device_type: 'firewall', vendor: 'Fortinet', model: 'FortiGate 600E',
    firmware_version: '7.4.3', mac_address: '00:1A:2B:00:00:FE', location: 'Rack A-00', group_id: 1, subnet_id: 1,
    is_key_device: true, rtt: 1.0, topology_meta: { label: 'Firewall-Main (NGFW)' },
  },
]);

const DEMO_CHANNELS = Object.freeze([
  { type: 'email', name: 'Email Dispatch', is_enabled: true, display_target: 'alerts@noc.enterprise.corp', severities: ['critical', 'warning'], is_escalation_target: true, last_status: 'connected' },
  { type: 'slack', name: 'Slack Webhook', is_enabled: true, display_target: '#noc-critical-alerts (Connected)', severities: ['critical', 'warning'], is_escalation_target: false, last_status: 'connected' },
  { type: 'pagerduty', name: 'PagerDuty API', is_enabled: true, display_target: 'Enterprise Core Network', severities: ['critical'], is_escalation_target: true, last_status: 'connected' },
  { type: 'webhook', name: 'Generic Endpoint', is_enabled: true, display_target: 'api.ops.corp/v1/telemetry-hook', severities: ['critical', 'warning', 'info'], is_escalation_target: false, last_status: 'connected' },
]);

function md16(tag) {
  return crypto.createHash('sha256').update(String(tag)).digest().subarray(0, 16);
}

/**
 * Build the deterministic 58-device roster matching SCHEMA §10:
 * 8 routers (1..8), 24 switches (9..27, 51..55), 8 APs (32..39), 18 Servers chip (16 server + 2 firewall: 28..31, 40..50, 56..58).
 */
function buildAll58Devices(rng) {
  const fixedMap = new Map(FIXED_DEMO_DEVICES.map((d) => [d.id, d]));
  const all = [];

  for (let id = 1; id <= 58; id += 1) {
    const fx = fixedMap.get(id);
    if (fx) {
      all.push({
        ...fx,
        serial_number: `NOC-${String(id).padStart(3, '0')}-${Math.floor(rng() * 9000 + 1000)}`,
        uptime_seconds: fx.down ? null : Math.floor((30 + rng() * 150) * 86400),
      });
      continue;
    }

    let device_type = 'server';
    let device_subtype = null;
    let vendor = 'Dell';
    let model = 'PowerEdge R650';
    let firmware_version = '2.1.5';
    let group_id = 4;
    let subnet_id = 3;
    let name = `App-Server-${id}`;
    let ip_address = `10.0.2.${20 + id}`;
    let location = `Rack D-${String((id % 12) + 1).padStart(2, '0')}`;

    if (id >= 3 && id <= 8) {
      device_type = 'router';
      vendor = 'Cisco';
      model = 'Catalyst 8500';
      firmware_version = '17.12.2';
      group_id = 1;
      subnet_id = 1;
      name = `Core-Router-${String(id).padStart(2, '0')}`;
      ip_address = `10.0.0.${id}`;
      location = `Rack A-${String(id).padStart(2, '0')}`;
    } else if ((id >= 9 && id <= 27) || (id >= 51 && id <= 55)) {
      device_type = 'switch';
      vendor = 'Juniper';
      model = 'EX4400';
      // 4 edge switches run slightly older 23.2R1 -> 100% Core, 92% Edge firmware compliance (DV-21)
      firmware_version = id >= 52 ? '23.2R1' : '23.4R1';
      group_id = 2;
      subnet_id = 2;
      const swIdx = id <= 27 ? id - 8 : id - 31;
      name = `Dist-Switch-${String(swIdx).padStart(2, '0')}`;
      ip_address = `10.0.1.${20 + swIdx}`;
      location = `Rack B-${String((swIdx % 10) + 1).padStart(2, '0')}`;
    } else if (id >= 29 && id <= 31) {
      device_type = 'server';
      device_subtype = 'storage';
      vendor = 'Synology';
      model = 'RackStation';
      firmware_version = '7.2.1';
      group_id = 4;
      subnet_id = 4;
      name = `SAN-Storage-0${id - 27}`;
      ip_address = `10.0.3.${12 + id}`;
      location = `Rack C-0${id - 27}`;
    } else if (id >= 33 && id <= 39) {
      device_type = 'access_point';
      vendor = 'Aruba';
      model = 'AP-555';
      firmware_version = '10.5.0';
      group_id = 3;
      subnet_id = 5;
      name = `AP-Campus-${String(id - 31).padStart(2, '0')}`;
      ip_address = `10.0.4.${id - 19}`;
      location = `Zone-F${((id - 32) % 3) + 1}`;
    } else if (id === 49) {
      device_type = 'firewall';
      vendor = 'Fortinet';
      model = 'FortiGate 600E';
      firmware_version = '7.4.3';
      group_id = 1;
      subnet_id = 1;
      name = 'Firewall-Secondary-HA';
      ip_address = '10.0.0.253';
      location = 'Rack A-00';
    } else if (id === 40 || id === 43) {
      device_type = 'server';
      device_subtype = 'database';
      vendor = 'Dell';
      model = 'PowerEdge R750';
      firmware_version = '2.1.5';
      group_id = 4;
      subnet_id = 3;
      name = id === 40 ? 'DB-Replica-01' : 'DB-Analytics-02';
      ip_address = `10.0.2.${id - 20}`;
    } else {
      device_subtype = 'application';
      name = `App-Worker-${String(id).padStart(2, '0')}`;
      ip_address = `10.0.2.${id + 30}`;
    }

    const rtt = Number((1.2 + rng() * 1.3).toFixed(2));
    const hexId = id.toString(16).padStart(2, '0').toUpperCase();
    all.push({
      id,
      name,
      ip_address,
      device_type,
      device_subtype,
      vendor,
      model,
      firmware_version,
      mac_address: `00:1A:2B:10:${String(subnet_id).padStart(2, '0')}:${hexId}`,
      location,
      group_id,
      subnet_id,
      is_key_device: false,
      down: false,
      error_code: null,
      rtt,
      impact_note: null,
      topology_meta: { label: name },
      serial_number: `NOC-${String(id).padStart(3, '0')}-${Math.floor(rng() * 9000 + 1000)}`,
      uptime_seconds: Math.floor((18 + rng() * 160) * 86400),
    });
  }
  return all;
}

/**
 * Build 74 deterministic NetworkLinks (72 up, 2 down to DEV-028 & DEV-032, >= 6 redundant).
 */
function build74Links(anchorDate) {
  const discAt = new Date(anchorDate.getTime() - 42000);
  /** @type {Array<{ a: number, b: number, cls: 'backbone_100g'|'distribution_10g'|'access'|'redundant', speed: number, red: boolean, status: 'up'|'down', src: 'lldp'|'cdp', vlan: string }>} */
  const specs = [];
  const seen = new Set();
  const add = (a, b, cls, speed, red, status, src, vlan) => {
    const key = computeLinkKey({ deviceId: a, ifId: null }, { deviceId: b, ifId: null });
    if (seen.has(key)) return;
    seen.add(key);
    specs.push({ a, b, cls, speed, red, status, src, vlan, key });
  };

  // 1. Two DOWN links to the 2 offline devices (DEV-028 Backup-NAS-01 & DEV-032 AP-Cluster-Floor2)
  add(15, 28, 'access', 10e9, false, 'down', 'lldp', 'VLAN-30');
  add(14, 32, 'access', 2.5e9, false, 'down', 'cdp', 'VLAN-40');

  // 2. Core 100G backbone mesh (12 links)
  add(1, 50, 'backbone_100g', 100e9, false, 'up', 'lldp', 'VLAN-10');
  add(2, 50, 'backbone_100g', 100e9, false, 'up', 'lldp', 'VLAN-10');
  add(1, 2, 'backbone_100g', 100e9, false, 'up', 'lldp', 'VLAN-10');
  for (let r = 3; r <= 8; r += 1) {
    add(((r - 1) % 2) + 1, r, 'backbone_100g', 100e9, false, 'up', 'lldp', 'VLAN-10');
  }
  add(3, 4, 'backbone_100g', 100e9, false, 'up', 'lldp', 'VLAN-10');
  add(5, 6, 'backbone_100g', 100e9, false, 'up', 'lldp', 'VLAN-10');
  add(1, 49, 'backbone_100g', 100e9, false, 'up', 'lldp', 'VLAN-10');

  // 3. Redundant standby dashed links (8 links, >= 6 required)
  add(2, 49, 'redundant', 100e9, true, 'up', 'lldp', 'VLAN-10');
  add(14, 15, 'redundant', 40e9, true, 'up', 'lldp', 'VLAN-10');
  add(2, 14, 'redundant', 10e9, true, 'up', 'cdp', 'VLAN-10');
  add(1, 15, 'redundant', 10e9, true, 'up', 'cdp', 'VLAN-10');
  add(7, 8, 'redundant', 40e9, true, 'up', 'lldp', 'VLAN-10');
  add(9, 10, 'redundant', 10e9, true, 'up', 'lldp', 'VLAN-10');
  add(11, 12, 'redundant', 10e9, true, 'up', 'lldp', 'VLAN-10');
  add(16, 17, 'redundant', 10e9, true, 'up', 'lldp', 'VLAN-10');

  // 4. Distribution 10G uplinks for all 24 switches (24 links)
  const switchIds = [...Array.from({ length: 19 }, (_, i) => i + 9), 51, 52, 53, 54, 55];
  switchIds.forEach((swId, idx) => {
    const coreId = (idx % 8) + 1;
    add(coreId, swId, 'distribution_10g', 10e9, false, 'up', idx % 2 === 0 ? 'lldp' : 'cdp', 'VLAN-10');
  });

  // 5. Access links for remaining 7 UP APs + 15 UP servers (22 links)
  for (let ap = 33; ap <= 39; ap += 1) {
    add(switchIds[ap % switchIds.length], ap, 'access', 2.5e9, false, 'up', 'cdp', 'VLAN-40');
  }
  const upServers = [29, 30, 31, 40, 41, 42, 43, 44, 45, 46, 47, 48, 56, 57, 58];
  upServers.forEach((srvId, idx) => {
    const swId = srvId === 41 || srvId === 42 ? 15 : switchIds[(idx + 3) % switchIds.length];
    add(swId, srvId, 'access', 10e9, false, 'up', 'lldp', 'VLAN-20');
  });

  // 6. Top up remaining inter-switch / dual-homed server links to reach exact 74 total (72 up, 2 down)
  const extraPairs = [
    [14, 41], [14, 42], [9, 29], [10, 30], [11, 31], [12, 40], [13, 43],
    [16, 44], [17, 45], [18, 46], [19, 47], [20, 48], [21, 56], [22, 57], [23, 58],
  ];
  for (const [a, b] of extraPairs) {
    if (specs.length >= 74) break;
    add(a, b, 'access', 10e9, false, 'up', 'lldp', 'VLAN-20');
  }

  return specs.slice(0, 74).map((s, idx) => {
    const minId = Math.min(s.a, s.b);
    const maxId = Math.max(s.a, s.b);
    const aIf =
      minId === 1 && maxId === 50
        ? 1
        : minId === 2 && maxId === 50
          ? 2
          : minId === 14 && maxId === 15
            ? 5
            : null;
    const bIf = maxId === 50 && (minId === 1 || minId === 2) ? 3 : null;
    return {
      id: idx + 1,
      link_key: s.key,
      a_device_id: minId,
      b_device_id: maxId,
      a_interface_id: aIf,
      b_interface_id: bIf,
      link_class: s.cls,
      speed_bps: s.speed,
      is_redundant: s.red,
      vlan: s.vlan,
      status: s.status,
      source: s.src,
      first_seen_at: new Date(anchorDate.getTime() - 30 * 86400 * 1000),
      last_seen_at: discAt,
      updated_at: discAt,
    };
  });
}

/**
 * Full deterministic DEMO dataset seeder (`T-116`, `SCHEMA.md §10`, `R-DATA-03`, `R-DATA-04`).
 * Strictly refuses to execute unless `DATA_MODE === 'demo'`. Idempotent across repeated runs.
 *
 * @param {{ env: any, sequelize: import('sequelize').Sequelize, models: any, log?: any, nowMs?: number }} deps
 */
async function seedDemo({ env, sequelize, models, log, nowMs }) {
  if (env.DATA_MODE !== 'demo') {
    throw new Error(
      `FATAL (R-DATA-04): Refusing to run DEMO seeder when DATA_MODE="${env.DATA_MODE}". DEMO seeding is strictly permitted only with DATA_MODE=demo.`
    );
  }

  await seedInitial({ env, sequelize, models });

  const rng = mulberry32(DEFAULT_DEMO_SEED);
  const demoPassword = env.DEMO_DEFAULT_PASSWORD || 'DemoNoc!2026#Pass';
  const passwordHash = await hashPassword(demoPassword);

  const summary = await sequelize.transaction(async (t) => {
    const existingAnchorRow = await models.SystemSetting.findByPk('meta.demo_anchor', { transaction: t });
    const anchorMs =
      nowMs !== undefined
        ? anchorTime(nowMs)
        : env.DEMO_FREEZE && existingAnchorRow && Number.isFinite(Number(existingAnchorRow.value))
          ? Number(existingAnchorRow.value)
          : anchorTime(Date.now());
    const anchorDate = new Date(anchorMs);

    await upsertSettingRow(sequelize, { key: 'meta.data_mode', value: 'demo', updatedAt: anchorDate }, t);
    await upsertSettingRow(sequelize, { key: 'meta.demo_anchor', value: anchorMs, updatedAt: anchorDate }, t);

    // Purge any ephemeral `@noc.test` accounts created by local integration tests so PG-6 RBAC is deterministic
    await models.User.destroy({ where: { email: { [Op.like]: '%@noc.test' } }, transaction: t });

    // 1. Users (4 @noc.demo roles)
    /** @type {any} */
    let adminUser = null;
    /** @type {any} */
    let operatorUser = null;
    for (const u of DEMO_USERS) {
      const existing = await models.User.findOne({ where: { email: u.email }, transaction: t });
      if (existing) {
        await existing.update(
          { username: u.username, role: u.role, display_name: u.display_name, job_title: u.job_title, password_hash: passwordHash, is_active: true },
          { transaction: t }
        );
        if (u.role === 'admin') adminUser = existing;
        if (u.role === 'operator') operatorUser = existing;
      } else {
        const created = await models.User.create(
          { ...u, password_hash: passwordHash, is_active: true, password_changed_at: anchorDate },
          { transaction: t }
        );
        if (u.role === 'admin') adminUser = created;
        if (u.role === 'operator') operatorUser = created;
      }
    }

    // 2. Notification Channels (4)
    const channelMap = new Map();
    for (const ch of DEMO_CHANNELS) {
      const existing = await models.NotificationChannel.findOne({ where: { name: ch.name }, transaction: t });
      if (existing) {
        await existing.update({ ...ch, last_checked_at: anchorDate }, { transaction: t });
        channelMap.set(ch.type, existing.id);
      } else {
        const created = await models.NotificationChannel.create(
          { ...ch, config_enc: null, last_checked_at: anchorDate, created_by: adminUser.id },
          { transaction: t }
        );
        channelMap.set(ch.type, created.id);
      }
    }

    // 3. Groups (4) & Authorized Subnets (5)
    for (const g of DEMO_GROUPS) {
      await models.DeviceGroup.upsert({ ...g, created_at: anchorDate }, { transaction: t });
    }
    for (const s of DEMO_SUBNETS) {
      await models.MonitoredSubnet.upsert(
        {
          id: s.id,
          cidr: s.cidr,
          label: s.label,
          is_enabled: true,
          discovery_enabled: true,
          authorized_by: adminUser.id,
          authorized_at: anchorDate,
          authorization_note: 'Authorized DEMO topology subnet (non-routed simulation)',
          last_scan_at: new Date(anchorMs - 42000),
          last_sweep_summary: { probed: 58, responded: 56, registered: 0, skipped_known: 58 },
          created_at: anchorDate,
          updated_at: anchorDate,
        },
        { transaction: t }
      );
    }

    // 4. Clean previous DEMO telemetry, events, alerts, links, and seed devices for clean idempotency
    await models.AlertEvent.destroy({ where: {}, transaction: t });
    await models.EventLog.destroy({ where: {}, transaction: t });
    await models.Alert.destroy({ where: {}, transaction: t });
    await models.TrafficFlow.destroy({ where: {}, transaction: t });
    await models.NetworkLink.destroy({ where: {}, transaction: t });
    await models.InterfaceMetric.destroy({ where: {}, transaction: t });
    await models.DeviceMetric.destroy({ where: {}, transaction: t });
    await models.MonitoringCheck.destroy({ where: {}, transaction: t });
    await models.MetricRollup.destroy({ where: {}, transaction: t });
    await models.DeviceInterface.destroy({ where: {}, transaction: t });
    await models.DeviceState.destroy({ where: {}, transaction: t });
    await models.CollectorSource.destroy({ where: {}, transaction: t });
    await models.Device.destroy({ where: { discovery_source: 'seed' }, transaction: t });

    // 5. Insert 58 Devices + DeviceStates
    const devices58 = buildAll58Devices(rng);
    await models.Device.bulkCreate(
      devices58.map((d) => ({
        id: d.id,
        name: d.name,
        hostname: `${d.name.toLowerCase()}.noc.corp`,
        ip_address: d.ip_address,
        device_type: d.device_type,
        device_subtype: d.device_subtype ?? null,
        vendor: d.vendor,
        model: d.model,
        firmware_version: d.firmware_version,
        serial_number: d.serial_number,
        mac_address: d.mac_address,
        location: d.location,
        group_id: d.group_id,
        subnet_id: d.subnet_id,
        is_key_device: Boolean(d.is_key_device),
        is_monitored: true,
        icmp_enabled: true,
        snmp_enabled: !d.down,
        snmp_port: 161,
        impact_note: d.impact_note ?? null,
        topology_meta: d.topology_meta,
        discovery_source: 'seed',
        first_seen_at: new Date(anchorMs - 30 * 86400 * 1000),
        last_seen_at: d.down ? new Date(anchorMs - 600000) : anchorDate,
        created_by: adminUser.id,
        created_at: anchorDate,
        updated_at: anchorDate,
      })),
      { transaction: t }
    );

    await models.DeviceState.bulkCreate(
      devices58.map((d) => ({
        device_id: d.id,
        status: d.down ? 'down' : 'up',
        status_since: d.down ? new Date(anchorMs - (d.id === 28 ? 258000 : 662000)) : new Date(anchorMs - d.uptime_seconds * 1000),
        last_check_at: anchorDate,
        last_success_at: d.down ? new Date(anchorMs - 900000) : anchorDate,
        last_rtt_ms: d.down ? null : d.rtt,
        last_jitter_ms: d.down ? null : 0.14,
        last_loss_pct: d.down ? 100 : 0,
        consecutive_failures: d.down ? 5 : 0,
        error_code: d.error_code ?? null,
        uptime_seconds: d.uptime_seconds,
        uptime_sampled_at: d.down ? null : anchorDate,
        cpu_pct: d.down ? null : Number((14 + rng() * 38).toFixed(1)),
        mem_pct: d.down ? null : Number((32 + rng() * 42).toFixed(1)),
        capabilities: {
          icmp: true,
          snmp: !d.down,
          ifXTable: !d.down,
          lldp: d.device_type !== 'server',
          ...(d.device_type === 'router' ? { bgp: 'ok', ospf: 'ok' } : {}),
        },
        data_source: 'seed',
        updated_at: anchorDate,
      })),
      { transaction: t }
    );

    // 6. Primary & Core Interfaces + 60m InterfaceMetrics (Peak 1.8 Gbps @ T-8m, Current 1.5 Gbps DL / 650 Mbps UL)
    await models.DeviceInterface.bulkCreate(
      [
        { id: 1, device_id: 1, if_index: 1, if_name: 'HundredGigE0/0/0/0', if_alias: 'Core WAN Uplink', if_type: 6, speed_bps: 100_000_000_000, mac_address: '00:1A:2B:00:00:01', admin_status: 'up', oper_status: 'up', is_uplink: true, poll_class: 'fast', counter_bits: 64, updated_at: anchorDate },
        { id: 2, device_id: 2, if_index: 1, if_name: 'HundredGigE0/0/0/1', if_alias: 'Secondary WAN Uplink', if_type: 6, speed_bps: 100_000_000_000, mac_address: '00:1A:2B:00:00:02', admin_status: 'up', oper_status: 'up', is_uplink: true, poll_class: 'fast', counter_bits: 64, updated_at: anchorDate },
        { id: 3, device_id: 50, if_index: 1, if_name: 'port1', if_alias: 'NGFW Perimeter Trunk', if_type: 6, speed_bps: 100_000_000_000, mac_address: '00:1A:2B:00:00:FE', admin_status: 'up', oper_status: 'up', is_uplink: true, poll_class: 'fast', counter_bits: 64, updated_at: anchorDate },
        { id: 4, device_id: 15, if_index: 8, if_name: 'Gi0/8', if_alias: 'Backup-NAS-01 Access', if_type: 6, speed_bps: 10_000_000_000, mac_address: '00:1A:2B:00:01:0E', admin_status: 'up', oper_status: 'down', is_uplink: false, poll_class: 'normal', counter_bits: 64, updated_at: anchorDate },
        { id: 5, device_id: 14, if_index: 1, if_name: 'FortyGigE0/1/0', if_alias: 'Distribution Interconnect', if_type: 6, speed_bps: 40_000_000_000, mac_address: '00:1A:2B:00:01:0D', admin_status: 'up', oper_status: 'up', is_uplink: false, poll_class: 'fast', counter_bits: 64, updated_at: anchorDate },
      ],
      { transaction: t }
    );

    const ifMetrics = [];
    for (let m = 59; m >= 0; m -= 1) {
      const ts = new Date(anchorMs - m * 60000);
      const wave = Math.sin((60 - m) / 7) * 140_000_000;
      const noise = (rng() - 0.5) * 90_000_000;
      let inBps = Math.round(1_320_000_000 + wave + noise);
      let outBps = Math.round(640_000_000 + wave * 0.35 + noise * 0.4);
      if (m === 8) {
        inBps = 1_800_000_000; // Exact 1.8 Gbps peak at T-8 min
        outBps = 790_000_000;
      } else if (m === 0) {
        inBps = 1_500_000_000; // Current 1.5 Gbps DL
        outBps = 650_000_000; // Current 650 Mbps UL
      } else {
        inBps = Math.min(1_720_000_000, Math.max(980_000_000, inBps));
        outBps = Math.min(780_000_000, Math.max(480_000_000, outBps));
      }
      ifMetrics.push({
        interface_id: 1,
        in_bps: inBps,
        out_bps: outBps,
        in_pps: Math.round(inBps / 9200),
        out_pps: Math.round(outBps / 8400),
        in_errors: 0,
        out_errors: 0,
        in_discards: 0,
        out_discards: 0,
        oper_status: 'up',
        interval_ms: 60000,
        collected_at: ts,
        data_source: 'seed',
      });
    }
    // Add fabric throughput metrics on DEV-002, DEV-050 & Distribution DEV-014 (24.8 Gbps -> TP-03)
    ifMetrics.push(
      { interface_id: 2, in_bps: 920_000_000, out_bps: 410_000_000, in_pps: 98000, out_pps: 46000, in_errors: 0, out_errors: 0, in_discards: 0, out_discards: 0, oper_status: 'up', interval_ms: 60000, collected_at: anchorDate, data_source: 'seed' },
      { interface_id: 3, in_bps: 1_450_000_000, out_bps: 630_000_000, in_pps: 152000, out_pps: 72000, in_errors: 0, out_errors: 0, in_discards: 0, out_discards: 0, oper_status: 'up', interval_ms: 60000, collected_at: anchorDate, data_source: 'seed' },
      { interface_id: 5, in_bps: 24_800_000_000, out_bps: 11_200_000_000, in_pps: 2680000, out_pps: 1210000, in_errors: 0, out_errors: 0, in_discards: 0, out_discards: 0, oper_status: 'up', interval_ms: 60000, collected_at: anchorDate, data_source: 'seed' }
    );
    await models.InterfaceMetric.bulkCreate(ifMetrics, { transaction: t });

    // 7. DeviceMetrics: BGP 14/14 (Core-Router-01=8/8, Core-Router-02=6/6), TCP retrans 0.02%, Dual PSU (54/58 redundant), wireless clients
    const devMetrics = [
      { device_id: 1, metric: 'bgp_peers_up', value: 8, unit: 'count', collected_at: anchorDate, data_source: 'seed' },
      { device_id: 1, metric: 'bgp_peers_total', value: 8, unit: 'count', collected_at: anchorDate, data_source: 'seed' },
      { device_id: 2, metric: 'bgp_peers_up', value: 6, unit: 'count', collected_at: anchorDate, data_source: 'seed' },
      { device_id: 2, metric: 'bgp_peers_total', value: 6, unit: 'count', collected_at: anchorDate, data_source: 'seed' },
      { device_id: 1, metric: 'tcp_retrans_pct', value: 0.02, unit: 'pct', collected_at: anchorDate, data_source: 'seed' },
      { device_id: 41, metric: 'tcp_retrans_pct', value: 0.02, unit: 'pct', collected_at: anchorDate, data_source: 'seed' },
      { device_id: 42, metric: 'tcp_retrans_pct', value: 0.02, unit: 'pct', collected_at: anchorDate, data_source: 'seed' },
    ];
    for (const d of devices58) {
      devMetrics.push({
        device_id: d.id,
        metric: 'psu_redundant',
        value: d.id <= 54 ? 1 : 0,
        unit: 'bool',
        collected_at: anchorDate,
        data_source: 'seed',
      });
      if (d.device_type === 'access_point' && !d.down) {
        devMetrics.push({
          device_id: d.id,
          metric: 'wireless_clients',
          value: Math.floor(18 + rng() * 34),
          unit: 'count',
          collected_at: anchorDate,
          data_source: 'seed',
        });
      }
    }
    await models.DeviceMetric.bulkCreate(devMetrics, { transaction: t });

    // 8. MonitoringChecks: last 15 minutes across 58 devices -> Mean RTT ~1.82 ms, jitter ~0.14 ms, packet loss ~0.001%
    const checks = [];
    for (let m = 14; m >= 0; m -= 1) {
      const ts = new Date(anchorMs - m * 60000);
      for (const d of devices58) {
        if (d.down) {
          checks.push({
            device_id: d.id,
            check_type: 'icmp',
            status: 'down',
            latency_ms: null,
            jitter_ms: null,
            packet_loss_pct: 100,
            probes_sent: 3,
            probes_lost: 3,
            error_code: d.error_code,
            collected_at: ts,
            ingested_at: ts,
            collector_id: 'demo-seed',
            data_source: 'seed',
          });
        } else {
          // 1 transient lost probe across ~840 UP checks (~25,200 probes if 30 sent on m=0..14 -> ~0.001%)
          const sent = m < 5 ? 60 : 3;
          const lost = m === 2 && d.id === 14 ? 1 : 0;
          checks.push({
            device_id: d.id,
            check_type: 'icmp',
            status: 'up',
            latency_ms: Number((d.rtt + (rng() - 0.5) * 0.16).toFixed(2)),
            jitter_ms: Number((0.12 + rng() * 0.04).toFixed(2)),
            packet_loss_pct: lost > 0 ? Number(((lost / sent) * 100).toFixed(3)) : 0,
            probes_sent: sent,
            probes_lost: lost,
            error_code: null,
            collected_at: ts,
            ingested_at: ts,
            collector_id: 'demo-seed',
            data_source: 'seed',
          });
        }
      }
    }
    await models.MonitoringCheck.bulkCreate(checks, { transaction: t });

    // 9. NetworkLinks (74 total: 72 up, 2 down, >= 6 redundant)
    const links74 = build74Links(anchorDate);
    await models.NetworkLink.bulkCreate(links74, { transaction: t });

    // 10. Alerts: 29 open (4 critical across 4 distinct devices [28,32,15,14], 14 warning, 11 info) + Resolved history (MTTR 24h=765s, baseline=930s) + 12h spike peak=8 @ T-2h28m
    const rules = await models.AlertRule.findAll({ transaction: t, raw: true });
    const ruleByType = Object.fromEntries(rules.map((r) => [r.rule_type, r.id]));
    const downRuleId = ruleByType.device_down || rules[0]?.id || null;
    const latRuleId = ruleByType.high_latency || downRuleId;
    const errRuleId = ruleByType.interface_errors || latRuleId;

    const openAlerts = [
      {
        id: 4019, rule_id: downRuleId, device_id: 28, severity: 'critical', priority: 'P1',
        title: 'Automated Heartbeat Probe failure', message: 'Ping unreachable (No response)',
        status: 'open', triggered_at: new Date(anchorMs - 258000), last_seen_at: anchorDate,
        dedup_key: 'demo:dev:28:down', active_key: 'demo:dev:28:down',
        probes: { icmp: '100% loss (5/5 failed)', tcp: 'Connection Refused', upstream_port: 'Link Status: DOWN' },
        topology_parent: 'Edge-Switch-02 : Port Gi0/8', service_scope: 'SAN Storage Fabric',
        sla_due_at: new Date(anchorMs - 258000 + 15 * 60000), resolved: false, created_at: new Date(anchorMs - 258000), updated_at: anchorDate,
      },
      {
        id: 4018, rule_id: downRuleId, device_id: 32, severity: 'critical', priority: 'P1',
        title: 'PoE Switch port link down', message: 'PoE Switch port link down',
        status: 'open', triggered_at: new Date(anchorMs - 662000), last_seen_at: anchorDate,
        dedup_key: 'demo:dev:32:down', active_key: 'demo:dev:32:down',
        probes: { icmp: '100% loss (5/5 failed)', tcp: 'Timeout', upstream_port: 'Link Status: DOWN' },
        topology_parent: 'Edge-Switch-01 : Port Gi0/4', service_scope: 'Campus Wireless Floor 2',
        sla_due_at: new Date(anchorMs - 662000 + 15 * 60000), resolved: false, created_at: new Date(anchorMs - 662000), updated_at: anchorDate,
      },
      {
        id: 4015, rule_id: latRuleId, device_id: 41, severity: 'warning', priority: 'P2',
        title: 'High query latency spike', message: 'High query latency spike: pool contention',
        status: 'open', triggered_at: new Date(anchorMs - 1490000), last_seen_at: anchorDate,
        dedup_key: 'demo:dev:41:lat', active_key: 'demo:dev:41:lat',
        probes: { icmp: '1.2ms (0% loss)', tcp: '5432 Open (128ms)', upstream_port: 'Link Status: UP' },
        topology_parent: 'Edge-Switch-02 : Port Te0/1', service_scope: 'Primary Database Cluster',
        sla_due_at: new Date(anchorMs - 1490000 + 60 * 60000), resolved: false, created_at: new Date(anchorMs - 1490000), updated_at: anchorDate,
      },
      {
        id: 4012, rule_id: errRuleId, device_id: 15, severity: 'warning', priority: 'P2',
        title: 'RX error threshold exceeded', message: 'RX error threshold exceeded on Gi0/12',
        status: 'open', triggered_at: new Date(anchorMs - 2290000), last_seen_at: anchorDate,
        dedup_key: 'demo:dev:15:rxerr', active_key: 'demo:dev:15:rxerr',
        probes: { icmp: '4.0ms (0% loss)', tcp: '22 Open', upstream_port: 'Link Status: UP' },
        topology_parent: 'Core-Router-02 : Port Hu0/0/2', service_scope: 'Distribution Switching',
        sla_due_at: new Date(anchorMs - 2290000 + 60 * 60000), resolved: false, created_at: new Date(anchorMs - 2290000), updated_at: anchorDate,
      },
      {
        id: 4009, rule_id: errRuleId, device_id: 2, severity: 'warning', priority: 'P2',
        title: 'OSPF retransmission limit', message: 'OSPF retransmission limit reached on Area 0',
        status: 'open', triggered_at: new Date(anchorMs - 3134000), last_seen_at: anchorDate,
        dedup_key: 'demo:dev:2:ospf', active_key: 'demo:dev:2:ospf',
        probes: { icmp: '2.0ms (0% loss)', tcp: '179 Open', upstream_port: 'Link Status: UP' },
        topology_parent: 'Firewall-Main-HA : Port1', service_scope: 'Core Routing Backbone',
        sla_due_at: new Date(anchorMs - 3134000 + 60 * 60000), resolved: false, created_at: new Date(anchorMs - 3134000), updated_at: anchorDate,
      },
      {
        id: 3998, rule_id: null, device_id: 50, severity: 'info', priority: 'P3',
        title: 'Configuration backup completed', message: 'Configuration backup completed to vault',
        status: 'acknowledged', acknowledged_by: operatorUser.id, acknowledged_at: new Date(anchorMs - 4000000),
        triggered_at: new Date(anchorMs - 4320000), last_seen_at: anchorDate,
        dedup_key: 'demo:dev:50:cfg', active_key: 'demo:dev:50:cfg',
        probes: null, topology_parent: 'Core-Router-01 : Port Hu0/0/0', service_scope: 'Perimeter Security',
        sla_due_at: null, resolved: false, created_at: new Date(anchorMs - 4320000), updated_at: anchorDate,
      },
      {
        id: 3992, rule_id: null, device_id: 42, severity: 'info', priority: 'P3',
        title: 'Auto-scale worker spawned', message: 'Auto-scale worker spawned (+2 replicas)',
        status: 'acknowledged', acknowledged_by: operatorUser.id, acknowledged_at: new Date(anchorMs - 5900000),
        triggered_at: new Date(anchorMs - 6300000), last_seen_at: anchorDate,
        dedup_key: 'demo:dev:42:scale', active_key: 'demo:dev:42:scale',
        probes: null, topology_parent: 'Edge-Switch-02 : Port Te0/2', service_scope: 'Web Application Tier',
        sla_due_at: null, resolved: false, created_at: new Date(anchorMs - 6300000), updated_at: anchorDate,
      },
    ];

    // Remaining 22 open alerts: 2 critical (targeting Edge-Switch-02 id=15 & Edge-Switch-01 id=14 -> 4 distinct critical devices!), 11 warning, 9 info
    const genSpecs = [
      { id: 3991, dev: 15, sev: 'critical', pri: 'P1', title: 'Link down toward Backup-NAS-01', msg: 'Interface Gi0/8 operational state dropped to DOWN', ageSec: 7100, ack: true },
      { id: 3990, dev: 14, sev: 'critical', pri: 'P1', title: 'PoE port power fault', msg: 'PoE controller fault on Gi0/4 supplying Zone-F2', ageSec: 7400, ack: true },
      ...Array.from({ length: 11 }, (_, i) => ({
        id: 3989 - i,
        dev: 9 + (i % 12),
        sev: 'warning',
        pri: 'P2',
        title: i % 2 === 0 ? 'Interface Utilization High' : 'High CPU Utilization',
        msg: i % 2 === 0 ? `Uplink utilization above 72% threshold` : `Control plane CPU burst above 82%`,
        ageSec: 7800 + i * 1650,
        ack: true,
      })),
      ...Array.from({ length: 9 }, (_, i) => ({
        id: 3978 - i,
        dev: 33 + (i % 7),
        sev: 'info',
        pri: 'P3',
        title: 'NTP Stratum Sync Advisory',
        msg: 'Client roam & NTP drift resynchronized within tolerance',
        ageSec: 9200 + i * 1900,
        ack: true,
      })),
    ];
    for (const g of genSpecs) {
      const trig = new Date(anchorMs - g.ageSec * 1000);
      openAlerts.push({
        id: g.id,
        rule_id: g.sev === 'info' ? null : latRuleId,
        device_id: g.dev,
        severity: /** @type {any} */ (g.sev),
        priority: /** @type {any} */ (g.pri),
        title: g.title,
        message: g.msg,
        status: g.ack ? 'acknowledged' : 'open',
        acknowledged_by: g.ack ? operatorUser.id : null,
        acknowledged_at: g.ack ? new Date(trig.getTime() + 180000) : null,
        triggered_at: trig,
        last_seen_at: anchorDate,
        dedup_key: `demo:gen:${g.id}`,
        active_key: `demo:gen:${g.id}`,
        probes: null,
        topology_parent: 'Core-Router-01 : Port Hu0/0/1',
        service_scope: 'Core Switching Fabric',
        sla_due_at: null,
        resolved: false,
        created_at: trig,
        updated_at: anchorDate,
      });
    }

    // Resolved history:
    // - 8 resolved in last 24h in the peak 15-min bucket at T-2h28m ("WAN Congestion"), durations averaging exact 765s (12m 45s)
    //   plus 2 resolved within the last 45m (765s each -> average stays exact 765s!) so delta_1h = +3!
    const spikeBucketStartMs = Math.floor((anchorMs - (2 * 3600 + 28 * 60) * 1000) / 900000) * 900000;
    const resolvedAlerts = [];
    const dur24Pairs = [735, 795, 740, 790, 750, 780, 760, 770, 765, 765]; // mean of 10 = exact 765 s
    for (let i = 0; i < 10; i += 1) {
      const inSpike = i < 8;
      const trigMs = inSpike ? spikeBucketStartMs + i * 45000 : anchorMs - (52 - i * 2) * 60000;
      const durSec = dur24Pairs[i];
      const resMs = trigMs + durSec * 1000;
      const sev = i < 2 ? 'critical' : i < 6 ? 'warning' : 'info';
      resolvedAlerts.push({
        id: 3900 + i,
        rule_id: latRuleId,
        device_id: (i % 8) + 1,
        severity: sev,
        priority: sev === 'critical' ? 'P1' : sev === 'warning' ? 'P2' : 'P3',
        title: inSpike ? 'WAN Congestion' : 'Transient Packet Burst',
        message: inSpike ? 'WAN Congestion burst detected on backbone trunk' : 'Transient queue burst cleared',
        status: 'resolved',
        resolved_by: operatorUser.id,
        resolved_at: new Date(resMs),
        triggered_at: new Date(trigMs),
        last_seen_at: new Date(resMs),
        dedup_key: `demo:hist24:${i}`,
        active_key: null,
        probes: null,
        topology_parent: null,
        service_scope: 'WAN Backbone',
        sla_due_at: null,
        resolved: true,
        created_at: new Date(trigMs),
        updated_at: new Date(resMs),
      });
    }

    // - 12 resolved in days 2..30, durations averaging exact 930s (15m 30s)
    const durBasePairs = [900, 960, 910, 950, 920, 940, 925, 935, 915, 945, 930, 930]; // mean of 12 = exact 930 s
    for (let i = 0; i < 12; i += 1) {
      const trigMs = anchorMs - (3 + i * 2) * 86400 * 1000;
      const durSec = durBasePairs[i];
      const resMs = trigMs + durSec * 1000;
      resolvedAlerts.push({
        id: 3850 + i,
        rule_id: latRuleId,
        device_id: (i % 15) + 1,
        severity: i % 3 === 0 ? 'critical' : 'warning',
        priority: i % 3 === 0 ? 'P1' : 'P2',
        title: 'Historical Baseline Incident',
        message: 'Baseline latency excursion resolved by route convergence',
        status: 'resolved',
        resolved_by: adminUser.id,
        resolved_at: new Date(resMs),
        triggered_at: new Date(trigMs),
        last_seen_at: new Date(resMs),
        dedup_key: `demo:hist30:${i}`,
        active_key: null,
        probes: null,
        topology_parent: null,
        service_scope: 'Core Network',
        sla_due_at: null,
        resolved: true,
        created_at: new Date(trigMs),
        updated_at: new Date(resMs),
      });
    }

    await models.Alert.bulkCreate([...openAlerts, ...resolvedAlerts], { transaction: t });

    // Seed AlertEvents timeline for ALT-4019 & ALT-4018
    await models.AlertEvent.bulkCreate(
      [
        {
          alert_id: 4019,
          event_type: 'detected',
          detail: { message: 'Automated detection probe agent #04 flagged unreachability' },
          created_at: new Date(anchorMs - 258000),
        },
        {
          alert_id: 4019,
          event_type: 'notified',
          channel_id: channelMap.get('pagerduty') || null,
          detail: { target: 'PagerDuty (On-Call SRE) & #noc-critical' },
          delivery_key: 'demo:alt4019:pd',
          created_at: new Date(anchorMs - 230000),
        },
        {
          alert_id: 4018,
          event_type: 'detected',
          detail: { message: 'PoE port heartbeat timeout on AP-Cluster-Floor2' },
          created_at: new Date(anchorMs - 662000),
        },
      ],
      { transaction: t }
    );

    // 11. EventLogs: 630 persisted in last 24h (4 critical, 18 warning, 608 info), 8 fixed showcase rows at top
    const fixedEvents = [
      {
        id: 9042, device_id: 28, alert_id: 4019, severity: 'critical', source_type: 'syslog', event_class: 'reachability',
        hostname: 'backup-nas-01.noc.corp', source_ip: '10.0.3.40', app_name: 'daemon', trace_id: null,
        occurred_at: new Date(anchorMs - 3000),
        message: 'Connection timeout: ping unreachable (5/5 probes lost)',
        raw_payload: {
          timestamp: new Date(anchorMs - 3000).toISOString(),
          facility: 'daemon',
          severity: 'CRIT',
          host: 'backup-nas-01.noc.corp',
          ip: '10.0.3.40',
          port: 443,
          error: 'ETIMEDOUT',
          retries: 5,
          probe_protocol: 'TCP-SYN',
          trace_id: 'tr-88902-991c',
        },
      },
      {
        id: 8114, device_id: 15, alert_id: 4012, severity: 'warning', source_type: 'syslog', event_class: 'interface',
        hostname: 'edge-switch-02.noc.corp', source_ip: '10.0.1.14', app_name: 'ifmgr', trace_id: null,
        occurred_at: new Date(anchorMs - 6000),
        message: 'Interface GigabitEthernet0/12 rx error threshold exceeded (CRC=42)',
        raw_payload: { facility: 'local4', severity: 'WARN', interface: 'Gi0/12', crc_errors: 42 },
      },
      {
        id: 1022, device_id: 1, alert_id: null, severity: 'info', source_type: 'syslog', event_class: 'bgp',
        hostname: 'core-router-01.noc.corp', source_ip: '10.0.0.1', app_name: 'bgpd', trace_id: null,
        occurred_at: new Date(anchorMs - 10000),
        message: 'BGP neighbor 192.168.100.1 state confirmed Established (uptime 42d)',
        raw_payload: { facility: 'daemon', severity: 'INFO', peer: '192.168.100.1', asn: 64512 },
      },
      {
        id: 9031, device_id: 32, alert_id: 4018, severity: 'critical', source_type: 'monitor', event_class: 'reachability',
        hostname: 'ap-cluster-floor2.noc.corp', source_ip: '10.0.4.12', app_name: 'icmp-poller', trace_id: null,
        occurred_at: new Date(anchorMs - 23000),
        message: 'Heartbeat lost: POE switch port power fault on Zone-F2 access point',
        raw_payload: { probe: 'icmp', loss_pct: 100, consecutive_failures: 5 },
      },
      {
        id: 7049, device_id: 41, alert_id: 4015, severity: 'warning', source_type: 'application', event_class: 'latency',
        hostname: 'db-primary-cluster.noc.corp', source_ip: '10.0.2.5', app_name: 'mysqld-monitor', trace_id: null,
        occurred_at: new Date(anchorMs - 30000),
        message: 'High query latency spike: pool connection wait > 120ms',
        raw_payload: { pool_active: 94, p95_query_ms: 128.4 },
      },
      {
        id: 1100, device_id: 50, alert_id: 3998, severity: 'info', source_type: 'syslog', event_class: 'security',
        hostname: 'firewall-main-ha.noc.corp', source_ip: '10.0.0.254', app_name: 'iked', trace_id: null,
        occurred_at: new Date(anchorMs - 43000),
        message: 'VPN tunnel ipsec-gw-eu-west keepalive nominal (ESP SA active)',
        raw_payload: { tunnel: 'ipsec-gw-eu-west', dpd_rtt_ms: 18 },
      },
      {
        id: 3012, device_id: 42, alert_id: 3992, severity: 'info', source_type: 'application', event_class: 'system',
        hostname: 'web-app-pool-01.noc.corp', source_ip: '10.0.2.11', app_name: 'noc-health', trace_id: null,
        occurred_at: new Date(anchorMs - 50000),
        message: 'Health probe HTTP GET /healthz 200 OK (4ms)',
        raw_payload: { status_code: 200, latency_ms: 4 },
      },
      {
        id: 8092, device_id: 2, alert_id: 4009, severity: 'warning', source_type: 'syslog', event_class: 'ospf',
        hostname: 'core-router-02.noc.corp', source_ip: '10.0.0.2', app_name: 'ospfd', trace_id: null,
        occurred_at: new Date(anchorMs - 65000),
        message: 'OSPF LSA retransmission count reached warning threshold on Area 0',
        raw_payload: { area: '0.0.0.0', retrans_count: 14 },
      },
    ];

    // Remaining 622 events: 2 critical, 15 warning, 605 info -> total 630 (4 critical, 18 warning, 608 info)
    const infoTemplates = [
      ['syslog', 'bgp', 'BGP keepalive received from peer AS64512'],
      ['syslog', 'interface', 'LLDP neighbor TLV refreshed on trunk interface'],
      ['monitor', 'reachability', 'ICMP heartbeat cycle nominal (0% packet loss)'],
      ['application', 'system', 'Telemetry rollup bucket committed cleanly'],
      ['topology', 'lldp', 'Topology adjacency verified via SNMPv3 LLDP-MIB'],
    ];
    const generatedEvents = [];
    for (let i = 0; i < 622; i += 1) {
      const id = 2000 + i;
      const sev = i < 2 ? 'critical' : i < 17 ? 'warning' : 'info';
      const dev = devices58[i % devices58.length];
      const ageMs = 120000 + Math.floor((i / 622) * (23.4 * 3600 * 1000));
      const occAt = new Date(anchorMs - ageMs);
      const tpl = infoTemplates[i % infoTemplates.length];
      const msg =
        sev === 'critical'
          ? `Critical link loss transition detected on ${dev.name}`
          : sev === 'warning'
            ? `Elevated queue utilization warning on ${dev.name} (${Math.floor(72 + rng() * 15)}%)`
            : `${tpl[2]} (${dev.name})`;

      generatedEvents.push({
        id,
        device_id: dev.id,
        alert_id: null,
        source_type: sev === 'critical' ? 'alert_engine' : tpl[0],
        severity: sev,
        syslog_facility: 3,
        syslog_severity: sev === 'critical' ? 2 : sev === 'warning' ? 4 : 6,
        hostname: `${dev.name.toLowerCase()}.noc.corp`,
        source_ip: dev.ip_address,
        app_name: tpl[0] === 'application' ? 'noc-worker' : 'syslogd',
        event_class: tpl[1],
        message: msg,
        raw_payload: { host: dev.name, ip: dev.ip_address, seq: i },
        trace_id: null,
        occurrence_count: 1,
        occurred_at: occAt,
        ingested_at: occAt,
        dedup_hash: md16(`demo:evt:${id}`),
        data_source: 'seed',
      });
    }

    await models.EventLog.bulkCreate(
      [
        ...fixedEvents.map((e) => ({
          ...e,
          syslog_facility: 3,
          syslog_severity: e.severity === 'critical' ? 2 : e.severity === 'warning' ? 4 : 6,
          occurrence_count: 1,
          ingested_at: e.occurred_at,
          dedup_hash: md16(`demo:fixed:${e.id}`),
          data_source: 'seed',
        })),
        ...generatedEvents,
      ],
      { transaction: t }
    );

    // 12. Sample TrafficFlows (24 records for PG-3 UA-7 NetFlow Diagnostics drawer)
    const flows = Array.from({ length: 24 }, (_, idx) => {
      const fTs = new Date(anchorMs - idx * 30000);
      const srcDev = devices58[idx % 8];
      const dstDev = devices58[40 + (idx % 10)];
      return {
        exporter_ip: '10.0.0.1',
        exporter_device_id: 1,
        flow_type: idx % 3 === 0 ? 'ipfix' : 'netflow_v9',
        src_ip: srcDev.ip_address,
        dst_ip: dstDev.ip_address,
        src_port: 443,
        dst_port: 49152 + idx,
        protocol: idx % 4 === 0 ? 17 : 6,
        bytes: Math.floor((1.2 + rng() * 8.5) * 1024 * 1024),
        packets: Math.floor(900 + rng() * 6200),
        tcp_flags: 24,
        input_if_index: 1,
        output_if_index: 2,
        sampling_rate: 1,
        flow_start: new Date(fTs.getTime() - 15000),
        flow_end: fTs,
        received_at: fTs,
        dedup_hash: md16(`demo:flow:${idx}`),
      };
    });
    await models.TrafficFlow.bulkCreate(flows, { transaction: t });

    // 13. CollectorSources heartbeats (syslog 1,420 msgs/sec, 99.8% clean buffer; topology 42s ago via CDP/LLDP)
    await models.CollectorSource.bulkCreate(
      [
        { collector_type: 'icmp', instance_id: 'demo-icmp-1', status: 'running', last_heartbeat_at: anchorDate, last_data_at: anchorDate, stats: { devices: 58 } },
        { collector_type: 'snmp', instance_id: 'demo-snmp-1', status: 'running', last_heartbeat_at: anchorDate, last_data_at: anchorDate, stats: { devices: 56 } },
        { collector_type: 'syslog', instance_id: 'demo-syslog-1', status: 'running', last_heartbeat_at: anchorDate, last_data_at: anchorDate, stats: { rawIngestRatePerSec: 1420, bufferPct: 0.2 } },
        { collector_type: 'netflow', instance_id: 'demo-flow-1', status: 'running', last_heartbeat_at: anchorDate, last_data_at: anchorDate, stats: { flows: 24 } },
        { collector_type: 'topology', instance_id: 'demo-topo-1', status: 'running', last_heartbeat_at: anchorDate, last_data_at: new Date(anchorMs - 42000), config: { protocol: 'CDP/LLDP' }, stats: { links: 74 } },
      ],
      { transaction: t }
    );

    // 14. Apply DEMO settings snapshot & re-sign HMAC policy checksum
    const demoOverrides = {
      'alerting.sensitivity': 'aggressive',
      'logs.anonymize': false, // Keep real demo IPs visible on first load matching DESIGN PNGs; toggleable in PG-6
      'retention.hot_days': 90,
      'security.mfa_enforced': true,
      'sla.p1_escalation_min': 15,
      'sla.p2_escalation_min': 60,
      'sla.auto_escalate': true,
      'overview.bandwidth_interface_id': 1,
      'firmware.baselines': {
        'Cisco Catalyst 8500': '17.12.2',
        'Juniper EX4400': '23.4R1',
        'Fortinet FortiGate 600E': '7.4.3',
        'Dell PowerEdge R750': '2.1.5',
        'Dell PowerEdge R650': '2.1.5',
        'Aruba AP-555': '10.5.0',
        'Synology RackStation': '7.2.1',
      },
    };
    for (const [k, v] of Object.entries(demoOverrides)) {
      await upsertSettingRow(sequelize, { key: k, value: v, updatedAt: anchorDate }, t);
    }
    await upsertSettingRow(sequelize, { key: 'storage.demo_used_bytes', value: Math.round(1.42 * 1024 ** 4), updatedAt: anchorDate }, t);
    await upsertSettingRow(sequelize, { key: 'demo.alert_spike_cause', value: 'WAN Congestion', updatedAt: anchorDate }, t);

    const revRow = await models.SystemSetting.findByPk('config.revision', { transaction: t });
    const rev = revRow && Number.isFinite(Number(revRow.value)) ? Number(revRow.value) : 1;
    const allRows = await models.SystemSetting.findAll({ transaction: t });
    const sMap = new Map(allRows.map((r) => [r.setting_key, r.value]));
    const defaults = getDefaultSettings();
    const effective = {};
    for (const k of Object.keys(defaults)) {
      effective[k] = sMap.has(k) ? sMap.get(k) : defaults[k];
    }
    const checksum = computePolicyChecksum(env, rev, effective);
    await upsertSettingRow(sequelize, { key: 'meta.policy_checksum', value: checksum, updatedAt: anchorDate }, t);

    return {
      mode: 'demo',
      anchor: anchorDate.toISOString(),
      anchorMs,
      users: DEMO_USERS.length,
      groups: DEMO_GROUPS.length,
      subnets: DEMO_SUBNETS.length,
      devices: devices58.length,
      links: links74.length,
      open_alerts: openAlerts.length,
      events_24h: fixedEvents.length + generatedEvents.length,
      channels: DEMO_CHANNELS.length,
    };
  });

  // 15. Seed MetricRollups across 1m (6h), 5m (24h), 1h (7d), 1d (30d) for instant range switching
  const rollups = [];
  const anchorMs = summary.anchorMs;
  const rngRoll = mulberry32(DEFAULT_DEMO_SEED ^ 0x9e3779b9);

  // 1m bandwidth rollups (last 6h = 360 buckets; peak 1.8 Gbps at T-8m, current 1.5 Gbps DL / 650 Mbps UL)
  const base1m = Math.floor(anchorMs / 60000) * 60000;
  for (let i = 359; i >= 0; i -= 1) {
    const bStart = new Date(base1m - i * 60000);
    const wave = Math.sin((360 - i) / 14) * 160_000_000;
    const noise = (rngRoll() - 0.5) * 80_000_000;
    let dl = Math.round(1_320_000_000 + wave + noise);
    let ul = Math.round(640_000_000 + wave * 0.35 + noise * 0.4);
    if (i === 8) { dl = 1_800_000_000; ul = 790_000_000; }
    else if (i === 0) { dl = 1_500_000_000; ul = 650_000_000; }
    else { dl = Math.min(1_720_000_000, Math.max(960_000_000, dl)); ul = Math.min(780_000_000, Math.max(480_000_000, ul)); }
    rollups.push(
      { scope: 'interface', scope_id: 1, metric: 'interface.in_bps', resolution: '1m', bucket_start: bStart, avg: dl, min: dl * 0.94, max: dl, p95: dl, sum: dl, count: 1 },
      { scope: 'interface', scope_id: 1, metric: 'interface.out_bps', resolution: '1m', bucket_start: bStart, avg: ul, min: ul * 0.94, max: ul, p95: ul, sum: ul, count: 1 }
    );
  }

  // 5m bandwidth + network.health rollups (last 24h = 288 buckets)
  const base5m = Math.floor(anchorMs / 300000) * 300000;
  for (let i = 287; i >= 0; i -= 1) {
    const bStart = new Date(base5m - i * 300000);
    const dl = i === 1 ? 1_800_000_000 : Math.round(1_310_000_000 + Math.sin(i / 8) * 180_000_000);
    const ul = Math.round(645_000_000 + Math.sin(i / 8) * 70_000_000);
    rollups.push(
      { scope: 'interface', scope_id: 1, metric: 'interface.in_bps', resolution: '5m', bucket_start: bStart, avg: dl, min: dl * 0.9, max: dl, p95: dl, sum: dl, count: 5 },
      { scope: 'interface', scope_id: 1, metric: 'interface.out_bps', resolution: '5m', bucket_start: bStart, avg: ul, min: ul * 0.9, max: ul, p95: ul, sum: ul, count: 5 }
    );
    if (i <= 24) {
      const h = i >= 11 ? 96.8 : 97.0;
      rollups.push({ scope: 'network', scope_id: 0, metric: 'network.health', resolution: '5m', bucket_start: bStart, avg: h, min: h, max: h, p95: h, sum: h, count: 1 });
    }
  }

  // 1h bandwidth + 30d availability (99.998%) + devices_up sparkbars (last 7d = 168 buckets)
  const base1h = Math.floor(anchorMs / 3600000) * 3600000;
  for (let i = 167; i >= 0; i -= 1) {
    const bStart = new Date(base1h - i * 3600000);
    const dl = Math.round(1_300_000_000 + Math.sin(i / 4) * 210_000_000);
    const ul = Math.round(640_000_000 + Math.sin(i / 4) * 85_000_000);
    rollups.push(
      { scope: 'interface', scope_id: 1, metric: 'interface.in_bps', resolution: '1h', bucket_start: bStart, avg: dl, min: dl * 0.85, max: 1_800_000_000, p95: dl * 1.1, sum: dl, count: 12 },
      { scope: 'interface', scope_id: 1, metric: 'interface.out_bps', resolution: '1h', bucket_start: bStart, avg: ul, min: ul * 0.85, max: 790_000_000, p95: ul * 1.1, sum: ul, count: 12 },
      { scope: 'network', scope_id: 0, metric: 'network.availability', resolution: '1h', bucket_start: bStart, avg: 99.998, min: 99.995, max: 100, p95: 100, sum: 99.998, count: 1 }
    );
    if (i < 6) {
      const upCnt = i === 5 ? 55 : 56;
      rollups.push({ scope: 'network', scope_id: 0, metric: 'network.devices_up', resolution: '1h', bucket_start: bStart, avg: upCnt, min: upCnt, max: upCnt, p95: upCnt, sum: upCnt, count: 1 });
    }
  }

  // 1d bandwidth rollups (last 30d = 30 buckets)
  const base1d = Math.floor(anchorMs / 86400000) * 86400000;
  for (let i = 29; i >= 0; i -= 1) {
    const bStart = new Date(base1d - i * 86400000);
    const dl = Math.round(1_290_000_000 + Math.sin(i / 3) * 160_000_000);
    const ul = Math.round(635_000_000 + Math.sin(i / 3) * 65_000_000);
    rollups.push(
      { scope: 'interface', scope_id: 1, metric: 'interface.in_bps', resolution: '1d', bucket_start: bStart, avg: dl, min: dl * 0.8, max: 1_800_000_000, p95: dl * 1.1, sum: dl, count: 24 },
      { scope: 'interface', scope_id: 1, metric: 'interface.out_bps', resolution: '1d', bucket_start: bStart, avg: ul, min: ul * 0.8, max: 790_000_000, p95: ul * 1.1, sum: ul, count: 24 }
    );
  }

  await upsertRollups(sequelize, rollups, new Date(anchorMs));

  const cleanSummary = {
    mode: summary.mode,
    anchor: summary.anchor,
    users: summary.users,
    groups: summary.groups,
    subnets: summary.subnets,
    devices: summary.devices,
    links: summary.links,
    open_alerts: summary.open_alerts,
    events_24h: summary.events_24h,
    channels: summary.channels,
  };
  if (log) log.info(cleanSummary, 'Complete 58-device DEMO dataset seeded');
  return cleanSummary;
}

module.exports = {
  DEMO_USERS,
  DEMO_GROUPS,
  DEMO_SUBNETS,
  FIXED_DEMO_DEVICES,
  DEMO_CHANNELS,
  buildAll58Devices,
  build74Links,
  seedDemo,
};
