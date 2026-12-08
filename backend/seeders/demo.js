'use strict';
// @ts-check

const { hashPassword } = require('../src/services/auth');
const { computePolicyChecksum, getDefaultSettings, upsertSettingRow } = require('../src/services/settings');
const { DEFAULT_DEMO_SEED, mulberry32, anchorTime } = require('../src/utils/prng');
const { seedInitial } = require('./initial');

const DEMO_USERS = Object.freeze([
  {
    username: 'alex.rivera',
    email: 'alex.rivera@noc.demo',
    role: 'admin',
    display_name: 'Alex Rivera',
    job_title: 'NOC Lead',
  },
  {
    username: 'jordan.chen',
    email: 'jordan.chen@noc.demo',
    role: 'operator',
    display_name: 'Jordan Chen',
    job_title: 'Senior Operator',
  },
  {
    username: 'devops.oncall',
    email: 'devops.oncall@noc.demo',
    role: 'triage',
    display_name: 'DevOps On-Call',
    job_title: 'Escalation Pool',
  },
  {
    username: 'viewer',
    email: 'viewer@noc.demo',
    role: 'user',
    display_name: 'Read-Only Viewer',
    job_title: 'Observer',
  },
]);

const DEMO_GROUPS = Object.freeze([
  {
    id: 1,
    name: 'core-layer',
    kind: 'layer',
    label: 'CORE LAYER // DUAL 100GBE MULTI-CHASSIS',
    sort_order: 1,
    meta: { ha_sync: 'ACTIVE-ACTIVE', mtu: 9216 },
  },
  {
    id: 2,
    name: 'distribution-layer',
    kind: 'layer',
    label: 'DISTRIBUTION LAYER',
    sort_order: 2,
    meta: { mtu: 9000 },
  },
  {
    id: 3,
    name: 'access-cluster',
    kind: 'cluster',
    label: 'ACCESS CLUSTER // CAMPUS WIRELESS (FLOORS 1-3)',
    sort_order: 3,
    meta: { down_badge_label: '1 Degraded' },
  },
  {
    id: 4,
    name: 'server-farm',
    kind: 'cluster',
    label: 'SERVER FARM // HYPERCONVERGED SAN/VLAN 20',
    sort_order: 4,
    meta: { vlan: 'VLAN-20', down_badge_label: 'I/O Isolated' },
  },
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
    id: 1,
    name: 'Core-Router-01',
    ip_address: '10.0.0.1',
    device_type: 'router',
    vendor: 'Cisco',
    model: 'Catalyst 8500',
    firmware_version: '17.12.2',
    mac_address: '00:1a:2b:00:00:01',
    location: 'Rack A-01',
    group_id: 1,
    subnet_id: 1,
    is_key_device: true,
    topology_meta: { label: 'Core-Router-01', x: 260, y: 80 },
  },
  {
    id: 2,
    name: 'Core-Router-02',
    ip_address: '10.0.0.2',
    device_type: 'router',
    vendor: 'Cisco',
    model: 'Catalyst 8500',
    firmware_version: '17.12.2',
    mac_address: '00:1a:2b:00:00:02',
    location: 'Rack A-02',
    group_id: 1,
    subnet_id: 1,
    is_key_device: false,
    topology_meta: { label: 'Core-Router-02', x: 640, y: 80 },
  },
  {
    id: 14,
    name: 'Edge-Switch-01',
    ip_address: '10.0.1.13',
    device_type: 'switch',
    vendor: 'Juniper',
    model: 'EX4400',
    firmware_version: '23.4R1',
    mac_address: '00:1a:2b:00:01:0d',
    location: 'Rack B-04',
    group_id: 2,
    subnet_id: 2,
    is_key_device: false,
    topology_meta: { label: 'Edge-Switch-01', x: 240, y: 270 },
  },
  {
    id: 15,
    name: 'Edge-Switch-02',
    ip_address: '10.0.1.14',
    device_type: 'switch',
    vendor: 'Juniper',
    model: 'EX4400',
    firmware_version: '23.4R1',
    mac_address: '00:1a:2b:00:01:0e',
    location: 'Rack B-05',
    group_id: 2,
    subnet_id: 2,
    is_key_device: true,
    topology_meta: { label: 'Edge-Switch-02', x: 660, y: 270 },
  },
  {
    id: 28,
    name: 'Backup-NAS-01',
    ip_address: '10.0.3.40',
    device_type: 'server',
    device_subtype: 'storage',
    vendor: 'Synology',
    model: 'RackStation',
    firmware_version: '7.2.1',
    mac_address: '00:1a:2b:00:03:28',
    location: 'Rack C-02',
    group_id: 4,
    subnet_id: 4,
    is_key_device: false,
    impact_note: 'Nightly automated VM snapshot schedule halted; secondary replication standby active.',
    topology_meta: { label: 'Backup-NAS-01', x: 820, y: 460 },
  },
  {
    id: 32,
    name: 'AP-Cluster-Floor2',
    ip_address: '10.0.4.12',
    device_type: 'access_point',
    vendor: 'Aruba',
    model: 'AP-555',
    firmware_version: '10.5.0',
    mac_address: '00:1a:2b:00:04:0c',
    location: 'Zone-F2',
    group_id: 3,
    subnet_id: 5,
    is_key_device: false,
    impact_note: 'Campus Floor 2 east wing wireless clients roaming to adjacent APs.',
    topology_meta: { label: 'AP-01 (Fl 2)', x: 160, y: 460 },
  },
  {
    id: 41,
    name: 'DB-Primary-Cluster',
    ip_address: '10.0.2.5',
    device_type: 'server',
    device_subtype: 'database',
    vendor: 'Dell',
    model: 'PowerEdge R750',
    firmware_version: '2.1.5',
    mac_address: '00:1a:2b:00:02:05',
    location: 'Rack D-01',
    group_id: 4,
    subnet_id: 3,
    is_key_device: true,
    topology_meta: { label: 'DB-Primary', x: 520, y: 460 },
  },
  {
    id: 42,
    name: 'Web-App-Pool-01',
    ip_address: '10.0.2.11',
    device_type: 'server',
    device_subtype: 'application',
    vendor: 'Dell',
    model: 'PowerEdge R650',
    firmware_version: '2.1.5',
    mac_address: '00:1a:2b:00:02:0b',
    location: 'Rack D-03',
    group_id: 4,
    subnet_id: 3,
    is_key_device: false,
    topology_meta: { label: 'Web-Pool-01', x: 670, y: 460 },
  },
  {
    id: 50,
    name: 'Firewall-Main-HA',
    ip_address: '10.0.0.254',
    device_type: 'firewall',
    vendor: 'Fortinet',
    model: 'FortiGate 600E',
    firmware_version: '7.4.3',
    mac_address: '00:1a:2b:00:00:fe',
    location: 'Rack A-00',
    group_id: 1,
    subnet_id: 1,
    is_key_device: true,
    topology_meta: { label: 'Firewall-Main (NGFW)', x: 450, y: 150 },
  },
]);

const DEMO_CHANNELS = Object.freeze([
  {
    type: 'email',
    name: 'Email Dispatch',
    is_enabled: true,
    display_target: 'alerts@noc.enterprise.corp',
    severities: ['critical', 'warning'],
    is_escalation_target: true,
    last_status: 'connected',
  },
  {
    type: 'slack',
    name: 'Slack Webhook',
    is_enabled: true,
    display_target: '#noc-critical-alerts',
    severities: ['critical', 'warning'],
    is_escalation_target: false,
    last_status: 'connected',
  },
  {
    type: 'pagerduty',
    name: 'PagerDuty API',
    is_enabled: true,
    display_target: 'Enterprise Core Network',
    severities: ['critical'],
    is_escalation_target: true,
    last_status: 'connected',
  },
  {
    type: 'webhook',
    name: 'Generic Endpoint',
    is_enabled: false,
    display_target: 'api.ops.corp/v1/telemetry-hook',
    severities: ['critical', 'warning', 'info'],
    is_escalation_target: false,
    last_status: 'unknown',
  },
]);

/**
 * Idempotent, deterministic DEMO seeder framework (T-018, expanded to full 58 devices +
 * telemetry/events/alerts in P1 T-116). STRICTLY refuses unless `DATA_MODE === 'demo'` (R-DATA-04).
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

  // Deterministic PRNG primed with SCHEMA §10 fixed seed (expanded in T-116)
  const rng = mulberry32(DEFAULT_DEMO_SEED);
  const demoPassword = env.DEMO_DEFAULT_PASSWORD || 'DemoNoc!2026#Pass';
  const passwordHash = await hashPassword(demoPassword);

  const summary = await sequelize.transaction(async (t) => {
    const existingAnchorRow = await models.SystemSetting.findByPk('meta.demo_anchor', {
      transaction: t,
    });
    const anchorMs =
      env.DEMO_FREEZE && existingAnchorRow && Number.isFinite(Number(existingAnchorRow.value))
        ? Number(existingAnchorRow.value)
        : anchorTime(nowMs ?? Date.now());
    const anchorDate = new Date(anchorMs);

    await upsertSettingRow(sequelize, { key: 'meta.data_mode', value: 'demo', updatedAt: anchorDate }, t);
    await upsertSettingRow(sequelize, { key: 'meta.demo_anchor', value: anchorMs, updatedAt: anchorDate }, t);

    // Apply DEMO design settings snapshot (SCHEMA §10) and re-sign HMAC checksum
    const demoOverrides = {
      'alerting.sensitivity': 'aggressive',
      'logs.anonymize': true,
      'retention.hot_days': 90,
      'sla.p1_escalation_min': 15,
      'sla.p2_escalation_min': 60,
      'sla.auto_escalate': true,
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

    // Demo-only metadata overrides (never used in LIVE)
    await upsertSettingRow(
      sequelize,
      { key: 'storage.demo_used_bytes', value: Math.round(1.42 * 1024 ** 4), updatedAt: anchorDate },
      t
    );

    // Idempotent upsert of the 4 @noc.demo accounts
    /** @type {any} */
    let adminUser = null;
    for (const u of DEMO_USERS) {
      const existing = await models.User.findOne({ where: { email: u.email }, transaction: t });
      if (existing) {
        await existing.update(
          {
            username: u.username,
            role: u.role,
            display_name: u.display_name,
            job_title: u.job_title,
            password_hash: passwordHash,
            is_active: true,
          },
          { transaction: t }
        );
        if (u.role === 'admin') adminUser = existing;
      } else {
        const created = await models.User.create(
          {
            ...u,
            password_hash: passwordHash,
            is_active: true,
            password_changed_at: anchorDate,
          },
          { transaction: t }
        );
        if (u.role === 'admin') adminUser = created;
      }
    }

    // Idempotent upsert of the 4 DeviceGroups
    for (const g of DEMO_GROUPS) {
      await models.DeviceGroup.upsert(
        { ...g, created_at: anchorDate },
        { transaction: t }
      );
    }

    // Idempotent upsert of the 5 MonitoredSubnets (with recorded authorization, R-SEC-18)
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
          created_at: anchorDate,
          updated_at: anchorDate,
        },
        { transaction: t }
      );
    }

    // Remove previously seeded skeleton devices cleanly and re-insert with fixed IDs
    await models.Device.destroy({ where: { discovery_source: 'seed' }, transaction: t });
    for (const d of FIXED_DEMO_DEVICES) {
      const serialNum = `NOC-${String(d.id).padStart(3, '0')}-${Math.floor(rng() * 9000 + 1000)}`;
      await models.Device.create(
        {
          id: d.id,
          name: d.name,
          hostname: `${d.name.toLowerCase()}.noc.corp`,
          ip_address: d.ip_address,
          device_type: d.device_type,
          device_subtype: d.device_subtype ?? null,
          vendor: d.vendor,
          model: d.model,
          firmware_version: d.firmware_version,
          serial_number: serialNum,
          mac_address: d.mac_address,
          location: d.location,
          group_id: d.group_id,
          subnet_id: d.subnet_id,
          is_key_device: d.is_key_device,
          is_monitored: true,
          icmp_enabled: true,
          snmp_enabled: true,
          snmp_port: 161,
          impact_note: d.impact_note ?? null,
          topology_meta: d.topology_meta,
          discovery_source: 'seed',
          first_seen_at: new Date(anchorMs - 30 * 86400 * 1000),
          last_seen_at: anchorDate,
          created_by: adminUser.id,
          created_at: anchorDate,
          updated_at: anchorDate,
        },
        { transaction: t }
      );
    }

    // Idempotent upsert of the 4 NotificationChannels (non-secret display targets only)
    for (const ch of DEMO_CHANNELS) {
      const existing = await models.NotificationChannel.findOne({
        where: { name: ch.name },
        transaction: t,
      });
      if (existing) {
        await existing.update({ ...ch, last_checked_at: anchorDate }, { transaction: t });
      } else {
        await models.NotificationChannel.create(
          {
            ...ch,
            config_enc: null,
            last_checked_at: anchorDate,
            created_by: adminUser.id,
          },
          { transaction: t }
        );
      }
    }

    return {
      mode: 'demo',
      anchor: anchorDate.toISOString(),
      users: DEMO_USERS.length,
      groups: DEMO_GROUPS.length,
      subnets: DEMO_SUBNETS.length,
      devices: FIXED_DEMO_DEVICES.length,
      channels: DEMO_CHANNELS.length,
    };
  });

  if (log) log.info(summary, 'DEMO skeleton seed complete (full 58-device dataset added in T-116)');
  return summary;
}

module.exports = {
  DEMO_USERS,
  DEMO_GROUPS,
  DEMO_SUBNETS,
  FIXED_DEMO_DEVICES,
  DEMO_CHANNELS,
  seedDemo,
};
