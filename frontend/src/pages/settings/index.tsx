import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import { apiErrorMessage, formatBytes, getInitials, pushToast } from '../../lib/format';
import { useAuth } from '../../app/AuthContext';
import { Button, DataStateChip, Icon, Skeleton } from '../../components/ui/primitives';
import { SegmentedControl, Toggle } from '../../components/ui/overlays';
import {
  AddDiscoveryTargetModal,
  AuditTrailDrawer,
  ChannelModal,
  MfaCredentialsModal,
  UserModal,
  type ChannelItem,
  type CredentialItem,
  type SubnetItem,
  type UserItem,
} from './SettingsModals';

interface SettingsMap {
  'polling.interval_sec': number;
  'polling.snmp_normal_interval_sec': number;
  'general.timezone': string;
  'general.theme': 'dark' | 'light';
  'general.noc_domain': string;
  'realtime.flush_ms': number;
  'retention.hot_days': number;
  'retention.cold_archive_enabled': boolean;
  'logs.anonymize': boolean;
  'discovery.protocols': { cdp: boolean; lldp: boolean; snmpv3: boolean; netflow: boolean };
  'discovery.subnet_sweep_interval_min': number;
  'security.session_timeout_min': number;
  'security.mfa_enforced': boolean;
  'security.enforcement_mode': 'ENFORCING_STRICT' | 'PERMISSIVE_AUDIT';
  'alerting.auto_remediation_enabled': boolean;
  'alerting.remediation_webhook_channel_id': number | null;
  'alerting.sensitivity': 'low' | 'balanced' | 'aggressive';
  'alerting.flap_damping_enabled': boolean;
  'alerting.flap_damping_sec': number;
  'sla.p1_escalation_min': number;
  'sla.p2_escalation_min': number;
  'sla.auto_escalate': boolean;
  [key: string]: unknown;
}

interface SettingsResponse {
  meta: { data_mode: 'demo' | 'live'; as_of: string };
  revision: number;
  synced: boolean;
  workers_total: number;
  workers_synced: number;
  settings: SettingsMap;
  storage?: { used_bytes: number; quota_bytes: number; pct: number; headroom_bytes: number };
  mfa?: { enforced: boolean; label: string };
  integrity: { checksum: string; verified: boolean; algorithm: string; label: string };
}

interface CollectorSourceRow {
  collector_type: string;
  status: string;
  last_data_at: string | null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function channelIcon(type: ChannelItem['type']): string {
  if (type === 'email') return 'mail';
  if (type === 'slack') return 'forum';
  if (type === 'pagerduty') return 'notifications_active';
  return 'webhook';
}

/**
 * PG-6 Settings Panel – Global Settings (`6 Settings Panel - Global Settings.png`, DESIGN §7.3 ST-01…ST-25).
 */
export default function SettingsPage() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const isAdmin = user?.role === 'admin';

  const [draft, setDraft] = useState<SettingsMap | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<UserItem | null>(null);
  const [discModalOpen, setDiscModalOpen] = useState(false);
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [editingChannel, setEditingChannel] = useState<ChannelItem | null>(null);
  const [mfaModalOpen, setMfaModalOpen] = useState(false);

  const settingsQ = useQuery({
    queryKey: queryKeys.settings,
    queryFn: async () => {
      const res = await api.get<SettingsResponse>('/api/v1/settings');
      return res.data;
    },
    refetchInterval: 10000,
  });

  const subnetsQ = useQuery({
    queryKey: ['subnets'] as const,
    queryFn: async () => {
      const res = await api.get<{ items: SubnetItem[] }>('/api/v1/subnets');
      return res.data.items;
    },
  });

  const credsQ = useQuery({
    queryKey: ['credentials'] as const,
    queryFn: async () => {
      const res = await api.get<{ items: CredentialItem[] }>('/api/v1/credentials');
      return res.data.items;
    },
  });

  const usersQ = useQuery({
    queryKey: ['users'] as const,
    queryFn: async () => {
      const res = await api.get<{ items: UserItem[] }>('/api/v1/users');
      return res.data.items;
    },
  });

  const channelsQ = useQuery({
    queryKey: ['channels'] as const,
    queryFn: async () => {
      const res = await api.get<{ items: ChannelItem[] }>('/api/v1/channels');
      return res.data.items;
    },
  });

  const collectorsQ = useQuery({
    queryKey: ['collectors'] as const,
    queryFn: async () => {
      const res = await api.get<{ items: CollectorSourceRow[] }>('/api/v1/monitoring/collectors');
      return res.data.items || [];
    },
  });

  // Sync draft when server settings first arrive or after save (when clean)
  useEffect(() => {
    if (settingsQ.data?.settings && !draft) {
      setDraft(settingsQ.data.settings);
    }
  }, [settingsQ.data?.settings, draft]);

  const dirtyPatch = useMemo(() => {
    const base = settingsQ.data?.settings;
    if (!base || !draft) return {};
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(draft)) {
      if (!deepEqual(draft[k], base[k])) {
        out[k] = draft[k];
      }
    }
    return out;
  }, [settingsQ.data?.settings, draft]);

  const isDirty = Object.keys(dirtyPatch).length > 0;

  const setField = <K extends keyof SettingsMap>(key: K, val: SettingsMap[K]) => {
    setDraft((prev) => (prev ? { ...prev, [key]: val } : prev));
    if (key === 'general.theme') {
      document.documentElement.dataset.theme = String(val);
    }
  };

  const saveMut = useMutation({
    mutationFn: async () => {
      const res = await api.put<SettingsResponse>('/api/v1/settings', dirtyPatch);
      return res.data;
    },
    onSuccess: (res) => {
      qc.setQueryData(queryKeys.settings, res);
      setDraft(res.settings);
      qc.invalidateQueries({ queryKey: queryKeys.meta });
      pushToast(`Configuration saved (REV ${res.revision}).`, 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to save configuration'), 'error'),
  });

  const loadDefaults = async () => {
    try {
      const res = await api.get<{ defaults: SettingsMap }>('/api/v1/settings/defaults');
      setDraft(res.data.defaults);
      document.documentElement.dataset.theme = res.data.defaults['general.theme'];
      pushToast('Catalog defaults loaded into form — click Save to apply.', 'info');
    } catch (err) {
      pushToast(apiErrorMessage(err, 'Failed to load defaults'), 'error');
    }
  };

  const toggleSubnetMut = useMutation({
    mutationFn: async ({ id, enabled }: { id: number; enabled: boolean }) =>
      api.patch(`/api/v1/subnets/${id}`, { is_enabled: enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['subnets'] });
      pushToast('Subnet monitoring state updated.', 'info');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to toggle subnet'), 'error'),
  });

  const discoverSubnetMut = useMutation({
    mutationFn: async (id: number) => api.post<{ simulated?: boolean; message?: string }>(`/api/v1/subnets/${id}/discover`, {}),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['subnets'] });
      pushToast(res.data.message || 'Authorized subnet discovery sweep queued.', 'info');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Discovery sweep rejected'), 'error'),
  });

  const toggleChannelMut = useMutation({
    mutationFn: async ({ id, enabled }: { id: number; enabled: boolean }) =>
      api.patch(`/api/v1/channels/${id}`, { is_enabled: enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['channels'] });
      pushToast('Channel dispatch state updated.', 'info');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to toggle channel'), 'error'),
  });

  const testChannelMut = useMutation({
    mutationFn: async (id: number) => api.post(`/api/v1/channels/${id}/test`, {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['channels'] });
      pushToast('Test notification dispatched.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Channel test failed'), 'error'),
  });

  if (settingsQ.isLoading || !draft || !settingsQ.data) {
    return (
      <div className="noc-page">
        <Skeleton height={620} />
      </div>
    );
  }

  const s = settingsQ.data;
  const subnets = subnetsQ.data || [];
  const activeSubnets = subnets.filter((sn) => sn.is_enabled).length;
  const users = usersQ.data || [];
  const channels = channelsQ.data || [];
  const webhookChannel = channels.find((c) => c.type === 'webhook') || null;
  const storage = s.storage || { used_bytes: 0, quota_bytes: 2 * 1024 ** 4, pct: 0, headroom_bytes: 2 * 1024 ** 4 };
  const protos = draft['discovery.protocols'] || { cdp: true, lldp: true, snmpv3: true, netflow: true };
  const collectors = collectorsQ.data || [];

  const protoTooltip = (key: string, port: string) => {
    const col = collectors.find((c) => c.collector_type.includes(key));
    return `Port ${port} · Status: ${col?.status || (s.meta.data_mode === 'demo' ? 'simulated' : 'idle')}`;
  };

  return (
    <div className="noc-page st-page">
      {/* Console Header (ST-01..ST-03) */}
      <header className="st-header">
        <div className="st-header__left">
          <div className="st-badge-icon">
            <Icon name="tune" size={22} className="ov-accent-icon" />
          </div>
          <div>
            <div className="st-rev-line noc-mono" data-dm="ST-01">
              <span>CONFIGURATION CONSOLE</span>
              <span>•</span>
              <span>REV {s.revision}</span>
              <span className={`st-sync-pill ${s.synced ? 'is-synced' : 'is-applying'}`}>
                {s.synced ? 'SYNCED' : 'APPLYING…'}
              </span>
            </div>
            <h1 className="st-title">Settings Panel – Global Settings</h1>
          </div>
        </div>

        <div className="st-header__right noc-mono">
          <div className="st-runtime" data-dm="ST-02">
            <span className="noc-dot" style={{ background: 'var(--accent)' }} />
            <span>RUNTIME STATE:</span>
            <strong>{draft['security.enforcement_mode']}</strong>
          </div>
          <span className="tp-sep">|</span>
          <button
            type="button"
            className="st-audit-btn noc-mono"
            data-dm="ST-03"
            disabled={!isAdmin}
            title={isAdmin ? 'Open append-only Audit Trail' : 'Admin role required'}
            onClick={() => setAuditOpen(true)}
          >
            <Icon name="history" size={15} /> Audit Trail
          </button>
        </div>
      </header>

      {/* 3-Column Nine-Panel Grid */}
      <div className="st-grid">
        {/* ==================== COLUMN 1 ==================== */}
        <div className="st-col">
          {/* Panel 1: System General (ST-04..ST-08) */}
          <section className="noc-card st-card">
            <div className="st-card__head">
              <div className="ov-icon-title">
                <Icon name="terminal" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title">System General</h2>
              </div>
              <span className="st-tag noc-mono">SYS_CORE</span>
            </div>

            <label className="st-field" data-dm="ST-04">
              <span className="noc-micro">TELEMETRY POLLING REFRESH RATE</span>
              <select
                className="noc-input noc-input--sm"
                disabled={!isAdmin}
                value={draft['polling.interval_sec']}
                onChange={(e) => setField('polling.interval_sec', Number(e.target.value))}
              >
                <option value={5}>5 Seconds (High Precision)</option>
                <option value={10}>10 Seconds (Balanced)</option>
                <option value={30}>30 Seconds (Standard)</option>
                <option value={60}>60 Seconds (Conservative)</option>
                <option value={300}>300 Seconds (Eco)</option>
              </select>
            </label>

            <label className="st-field" data-dm="ST-05">
              <span className="noc-micro">DEFAULT TIMEZONE</span>
              <select
                className="noc-input noc-input--sm"
                disabled={!isAdmin}
                value={draft['general.timezone']}
                onChange={(e) => setField('general.timezone', e.target.value)}
              >
                <option value="UTC">UTC+00:00 (Universal Time Coordinated)</option>
                <option value="Asia/Jakarta">UTC+07:00 (Asia/Jakarta · WIB)</option>
                <option value="Asia/Singapore">UTC+08:00 (Asia/Singapore)</option>
                <option value="Europe/London">Europe/London</option>
                <option value="America/New_York">America/New_York</option>
              </select>
            </label>

            <div className="st-inset-row" data-dm="ST-06">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>Interface Visual Profile</div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>High-contrast NOC HUD</div>
              </div>
              <SegmentedControl<'dark' | 'light'>
                size="sm"
                ariaLabel="Interface theme"
                value={draft['general.theme']}
                onChange={(v) => setField('general.theme', v)}
                options={[
                  { value: 'dark', label: '● Dark' },
                  { value: 'light', label: 'Light' },
                ]}
              />
            </div>

            <label className="st-field" data-dm="ST-07">
              <span className="noc-micro">NOC OPERATIONS DOMAIN</span>
              <input
                className="noc-input noc-input--sm noc-mono"
                disabled={!isAdmin}
                value={draft['general.noc_domain']}
                onChange={(e) => setField('general.noc_domain', e.target.value)}
              />
            </label>

            <div className="st-field" data-dm="ST-08">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="noc-micro">HEARTBEAT INTERVAL</span>
                <span className="st-tag noc-mono" style={{ color: 'var(--text-primary)' }}>
                  {draft['realtime.flush_ms']}ms
                </span>
              </div>
              <input
                type="range"
                aria-label="Heartbeat interval"
                min={200}
                max={3000}
                step={100}
                disabled={!isAdmin}
                value={draft['realtime.flush_ms']}
                onChange={(e) => setField('realtime.flush_ms', Number(e.target.value))}
                className="st-slider"
              />
              <div className="st-slider-ticks noc-mono">
                <span>200ms (Crit)</span>
                <span>1000ms</span>
                <span>3000ms (Eco)</span>
              </div>
            </div>
          </section>

          {/* Panel 2: Log & Data Retention (ST-09..ST-12) */}
          <section className="noc-card st-card">
            <div className="st-card__head">
              <div className="ov-icon-title">
                <Icon name="database" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title">Log &amp; Data Retention</h2>
              </div>
              <span className="st-tag noc-mono">STORAGE</span>
            </div>

            <div className="st-field" data-dm="ST-09">
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span className="noc-micro">HOT STORAGE RETENTION</span>
                <span className="noc-mono" style={{ fontSize: 11, color: 'var(--accent)' }}>
                  {draft['retention.hot_days']} Days Active
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <input
                  type="number"
                  aria-label="Hot storage retention days"
                  min={7}
                  max={365}
                  disabled={!isAdmin}
                  className="noc-input noc-input--sm noc-mono"
                  style={{ width: 84 }}
                  value={draft['retention.hot_days']}
                  onChange={(e) => setField('retention.hot_days', Math.max(7, Math.min(365, Number(e.target.value) || 90)))}
                />
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Days before compression rotation</span>
              </div>
            </div>

            <div className="st-inset-row" data-dm="ST-10">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>Cold Archive Policy</div>
                <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  Auto-archive to local NDJSON.gz vaults (S3 adapter optional)
                </div>
              </div>
              <Toggle
                disabled={!isAdmin}
                checked={draft['retention.cold_archive_enabled']}
                onChange={(v) => setField('retention.cold_archive_enabled', v)}
                label="Cold Archive Policy"
              />
            </div>

            <div className="st-field" data-dm="ST-11">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="noc-micro">CURRENT STORAGE ALLOCATION</span>
                <span className="noc-mono" style={{ fontSize: 11 }}>
                  {formatBytes(storage.used_bytes)} / {formatBytes(storage.quota_bytes)}
                </span>
              </div>
              <div className="al-mttr-track" style={{ height: 6 }}>
                <div className="al-mttr-fill" style={{ width: `${storage.pct}%` }} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5 }} className="noc-mono">
                <span style={{ color: 'var(--text-muted)' }}>{storage.pct}% utilized</span>
                <span style={{ color: 'var(--accent)' }}>{formatBytes(storage.headroom_bytes)} headroom</span>
              </div>
            </div>

            <div className="st-inset-row" data-dm="ST-12">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>Log Anonymization</div>
                <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  IP Masking &amp; payload salt redaction
                </div>
              </div>
              <Toggle
                disabled={!isAdmin}
                checked={draft['logs.anonymize']}
                onChange={(v) => setField('logs.anonymize', v)}
                label="Log Anonymization"
              />
            </div>
          </section>
        </div>

        {/* ==================== COLUMN 2 ==================== */}
        <div className="st-col">
          {/* Panel 3: Device Discovery & Monitoring (ST-13..ST-15) */}
          <section className="noc-card st-card">
            <div className="st-card__head">
              <div className="ov-icon-title">
                <Icon name="hub" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title">Device Discovery &amp; Monitoring</h2>
              </div>
              <span className="st-tag noc-mono">SUBNET_MAP</span>
            </div>

            <div data-dm="ST-13">
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                <span className="noc-micro">MONITORED SUBNETS</span>
                <span className="noc-mono" style={{ fontSize: 10.5, color: 'var(--accent)' }}>
                  {activeSubnets} ACTIVE CIDRS
                </span>
              </div>
              <div className="st-list">
                {subnets.length === 0 ? (
                  <div style={{ padding: '10px 0' }}>
                    <DataStateChip state="not_configured" reason="No authorized subnets registered yet" />
                  </div>
                ) : (
                  subnets.map((sn) => (
                    <div
                      key={sn.id}
                      className="st-subnet-row"
                      title={
                        sn.last_sweep_summary
                          ? `Last sweep: ${sn.last_sweep_summary.responded ?? 0} responded, ${sn.last_sweep_summary.registered ?? 0} registered`
                          : sn.authorization_note || 'Authorized CIDR'
                      }
                    >
                      <span
                        className="noc-dot"
                        style={{ background: sn.is_enabled ? 'var(--accent)' : 'var(--border-strong)' }}
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="noc-mono" style={{ fontSize: 12, fontWeight: 600 }}>{sn.cidr}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{sn.label}</div>
                      </div>
                      {isAdmin && sn.is_enabled && sn.discovery_enabled && (
                        <button
                          type="button"
                          className="noc-icon-btn"
                          title="Run bounded ICMP+SNMPv3 discovery sweep now (T-121)"
                          aria-label={`Discover subnet ${sn.cidr}`}
                          onClick={() => discoverSubnetMut.mutate(sn.id)}
                        >
                          <Icon name="radar" size={15} />
                        </button>
                      )}
                      <Toggle
                        size="sm"
                        disabled={!isAdmin}
                        checked={sn.is_enabled}
                        onChange={(v) => toggleSubnetMut.mutate({ id: sn.id, enabled: v })}
                        label={`Enable subnet ${sn.cidr}`}
                      />
                    </div>
                  ))
                )}
              </div>
            </div>

            <div data-dm="ST-14">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span className="noc-micro">DISCOVERY PROTOCOLS</span>
                <label className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  Sweep:
                  <input
                    type="number"
                    aria-label="Subnet sweep interval minutes"
                    min={5}
                    max={1440}
                    disabled={!isAdmin}
                    value={draft['discovery.subnet_sweep_interval_min'] ?? 60}
                    onChange={(e) =>
                      setField('discovery.subnet_sweep_interval_min', Math.max(5, Math.min(1440, Number(e.target.value) || 60)))
                    }
                    className="noc-input noc-mono"
                    style={{ width: 52, height: 22, padding: '0 5px', fontSize: 10.5 }}
                  />
                  m
                </label>
              </div>
              <div className="st-proto-grid noc-mono">
                <label className="st-proto-tile" title={protoTooltip('topology', 'UDP 161')}>
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={protos.cdp}
                    onChange={(e) => setField('discovery.protocols', { ...protos, cdp: e.target.checked })}
                  />
                  <span>CDP (Cisco)</span>
                </label>
                <label className="st-proto-tile" title={protoTooltip('topology', 'UDP 161')}>
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={protos.lldp}
                    onChange={(e) => setField('discovery.protocols', { ...protos, lldp: e.target.checked })}
                  />
                  <span>LLDP (802.1AB)</span>
                </label>
                <label className="st-proto-tile" title={protoTooltip('snmp', 'UDP 161')}>
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={protos.snmpv3}
                    onChange={(e) => setField('discovery.protocols', { ...protos, snmpv3: e.target.checked })}
                  />
                  <span>SNMPv3</span>
                </label>
                <label className="st-proto-tile" title={protoTooltip('flow', 'UDP 2055/4739/6343')}>
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={protos.netflow}
                    onChange={(e) => setField('discovery.protocols', { ...protos, netflow: e.target.checked })}
                  />
                  <span>NetFlow v9/IPFIX</span>
                </label>
              </div>
            </div>

            <button
              type="button"
              className="st-add-dashed noc-mono"
              data-dm="ST-15"
              disabled={!isAdmin}
              title={isAdmin ? 'Add authorized subnet, device, or SNMPv3 profile' : 'Admin role required'}
              onClick={() => setDiscModalOpen(true)}
            >
              <Icon name="add_circle" size={16} /> + Add Monitored Subnet / Device
            </button>
          </section>

          {/* Panel 4: User & Access Control (RBAC) (ST-16..ST-18) */}
          <section className="noc-card st-card">
            <div className="st-card__head">
              <div className="ov-icon-title">
                <Icon name="verified_user" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title">User &amp; Access Control (RBAC)</h2>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="st-tag noc-mono">IDENTITY</span>
                {isAdmin && (
                  <button
                    type="button"
                    className="noc-icon-btn"
                    aria-label="Add RBAC user"
                    title="Create RBAC user"
                    onClick={() => { setEditingUser(null); setUserModalOpen(true); }}
                  >
                    <Icon name="person_add" size={15} />
                  </button>
                )}
              </div>
            </div>

            <div className="st-list" data-dm="ST-16">
              {users.map((u) => (
                <button
                  key={u.id}
                  type="button"
                  className="st-user-row"
                  disabled={!isAdmin}
                  onClick={() => {
                    if (!isAdmin) return;
                    setEditingUser(u);
                    setUserModalOpen(true);
                  }}
                >
                  <span className="st-avatar noc-mono">{getInitials(u.display_name)}</span>
                  <div style={{ flex: 1, textAlign: 'left', minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>
                      {u.display_name} {!u.is_active && <small style={{ color: 'var(--sev-critical)' }}>(Inactive)</small>}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{u.job_title || u.email}</div>
                  </div>
                  <span className={`st-role-pill st-role-pill--${u.role} noc-mono`}>
                    {u.role.charAt(0).toUpperCase() + u.role.slice(1)}
                  </span>
                </button>
              ))}
            </div>

            <div className="st-kv-row" data-dm="ST-17">
              <span>Session Timeout</span>
              <select
                aria-label="Session timeout"
                className="st-mini-select noc-mono"
                disabled={!isAdmin}
                value={draft['security.session_timeout_min']}
                onChange={(e) => setField('security.session_timeout_min', Number(e.target.value))}
              >
                <option value={15}>15 Min Inactivity</option>
                <option value={30}>30 Min Inactivity</option>
                <option value={60}>60 Min Inactivity</option>
                <option value={120}>120 Min Inactivity</option>
              </select>
            </div>

            <div className="st-kv-row" data-dm="ST-18">
              <span>Multi-Factor Auth</span>
              <button
                type="button"
                className="noc-mono"
                title="Manage FIDO2 / WebAuthn security keys (T-208)"
                onClick={() => setMfaModalOpen(true)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  fontSize: 11.5,
                  color: s.mfa?.enforced ? 'var(--accent)' : 'var(--text-muted)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <Icon name="shield" size={14} />
                {s.mfa?.label || 'NOT ENFORCED'}
              </button>
            </div>
          </section>
        </div>

        {/* ==================== COLUMN 3 ==================== */}
        <div className="st-col">
          {/* Panel 5: Alert & Auto-Remediation (ST-19..ST-21) */}
          <section className="noc-card st-card">
            <div className="st-card__head">
              <div className="ov-icon-title">
                <Icon name="bolt" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title">Alert &amp; Auto-Remediation</h2>
              </div>
              <span className="st-tag noc-mono">HEURISTICS</span>
            </div>

            <div className="st-inset-row" data-dm="ST-19">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>Automated Failover Scripts</div>
                <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  Trigger secondary BGP route webhook on link drop
                </div>
              </div>
              {webhookChannel ? (
                <Toggle
                  disabled={!isAdmin}
                  checked={draft['alerting.auto_remediation_enabled']}
                  onChange={(v) => {
                    setField('alerting.auto_remediation_enabled', v);
                    if (v && !draft['alerting.remediation_webhook_channel_id']) {
                      setField('alerting.remediation_webhook_channel_id', webhookChannel.id);
                    }
                  }}
                  label="Automated Failover Scripts"
                />
              ) : (
                <DataStateChip state="not_configured" reason="Configure a Generic HTTPS Webhook channel first (R-SEC-19)" />
              )}
            </div>

            <div className="st-field" data-dm="ST-20">
              <span className="noc-micro">THRESHOLD SENSITIVITY</span>
              <SegmentedControl<'low' | 'balanced' | 'aggressive'>
                ariaLabel="Threshold sensitivity"
                value={draft['alerting.sensitivity']}
                onChange={(v) => isAdmin && setField('alerting.sensitivity', v)}
                options={[
                  { value: 'low', label: 'Low' },
                  { value: 'balanced', label: 'Balanced' },
                  { value: 'aggressive', label: 'Aggressive' },
                ]}
              />
            </div>

            <div className="st-inset-row" data-dm="ST-21">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>Flap Damping</div>
                <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  Suppress flapping interface alerts &lt; {draft['alerting.flap_damping_sec']}s
                </div>
              </div>
              <Toggle
                disabled={!isAdmin}
                checked={draft['alerting.flap_damping_enabled']}
                onChange={(v) => setField('alerting.flap_damping_enabled', v)}
                label="Flap Damping"
              />
            </div>
          </section>

          {/* Panel 6: Notification Channels (ST-22) */}
          <section className="noc-card st-card">
            <div className="st-card__head">
              <div className="ov-icon-title">
                <Icon name="sensors" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title">Notification Channels</h2>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="st-tag noc-mono">HOOKS</span>
                {isAdmin && (
                  <button
                    type="button"
                    className="noc-icon-btn"
                    aria-label="Add notification channel"
                    title="Add notification channel"
                    onClick={() => { setEditingChannel(null); setChannelModalOpen(true); }}
                  >
                    <Icon name="add" size={16} />
                  </button>
                )}
              </div>
            </div>

            <div className="st-list" data-dm="ST-22">
              {channels.length === 0 ? (
                <DataStateChip state="not_configured" reason="No notification channels configured" />
              ) : (
                channels.map((ch) => {
                  const unconfigured = ch.smtp_status === 'not_configured' || ch.last_status === 'not_configured';
                  return (
                    <div key={ch.id} className="st-subnet-row">
                      <Icon name={channelIcon(ch.type)} size={17} className="ov-muted-icon" />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 12.5 }}>{ch.name}</div>
                        <div
                          className="noc-mono"
                          style={{
                            fontSize: 10.5,
                            color: ch.last_status === 'connected' ? 'var(--accent)' : 'var(--text-muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {ch.display_target}
                          {ch.last_status === 'connected' && !ch.display_target.includes('Connected') ? ' (Connected)' : ''}
                        </div>
                      </div>
                      {unconfigured && <DataStateChip state="not_configured" />}
                      {isAdmin && (
                        <>
                          <button
                            type="button"
                            className="noc-icon-btn"
                            title={`Send test alert to ${ch.name}`}
                            aria-label={`Test channel ${ch.name}`}
                            onClick={() => testChannelMut.mutate(ch.id)}
                          >
                            <Icon name="send" size={14} />
                          </button>
                          <button
                            type="button"
                            className="noc-icon-btn"
                            title={`Edit ${ch.name}`}
                            aria-label={`Edit channel ${ch.name}`}
                            onClick={() => { setEditingChannel(ch); setChannelModalOpen(true); }}
                          >
                            <Icon name="edit" size={14} />
                          </button>
                        </>
                      )}
                      <Toggle
                        size="sm"
                        disabled={!isAdmin}
                        checked={ch.is_enabled}
                        onChange={(v) => toggleChannelMut.mutate({ id: ch.id, enabled: v })}
                        label={`Enable ${ch.name}`}
                      />
                    </div>
                  );
                })
              )}
            </div>
          </section>

          {/* Panel 7: Status & SLA Policies (ST-23) */}
          <section className="noc-card st-card" data-dm="ST-23">
            <div className="st-card__head">
              <div className="ov-icon-title">
                <Icon name="timer" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title">Status &amp; SLA Policies</h2>
              </div>
              <span className="st-tag noc-mono">SLO_RULES</span>
            </div>

            <div className="st-inset-row">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 12.5 }}>
                <span className="noc-dot" style={{ background: 'var(--sev-critical)' }} /> P1 Critical SLA
              </span>
              <select
                aria-label="P1 Critical SLA"
                className="st-sla-pill is-crit noc-mono"
                disabled={!isAdmin}
                value={draft['sla.p1_escalation_min']}
                onChange={(e) => setField('sla.p1_escalation_min', Number(e.target.value))}
              >
                <option value={5}>5 Min Escalation</option>
                <option value={15}>15 Min Escalation</option>
                <option value={30}>30 Min Escalation</option>
              </select>
            </div>

            <div className="st-inset-row">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 12.5 }}>
                <span className="noc-dot" style={{ background: 'var(--accent)' }} /> P2 Warning SLA
              </span>
              <select
                aria-label="P2 Warning SLA"
                className="st-sla-pill is-cyan noc-mono"
                disabled={!isAdmin}
                value={draft['sla.p2_escalation_min']}
                onChange={(e) => setField('sla.p2_escalation_min', Number(e.target.value))}
              >
                <option value={30}>30 Min Escalation</option>
                <option value={60}>60 Min Escalation</option>
                <option value={120}>120 Min Escalation</option>
              </select>
            </div>

            <div className="st-inset-row">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>Auto-escalate</div>
                <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  Route unacknowledged alarms to L3 Engineering
                </div>
              </div>
              <Toggle
                disabled={!isAdmin}
                checked={draft['sla.auto_escalate']}
                onChange={(v) => setField('sla.auto_escalate', v)}
                label="Auto-escalate"
              />
            </div>
          </section>
        </div>
      </div>

      {/* Sticky Footer Bar (ST-24..ST-25) */}
      <footer className="st-footer">
        <div
          className="st-integrity noc-mono"
          data-dm="ST-24"
          style={{ color: s.integrity.verified ? 'var(--text-muted)' : 'var(--sev-critical)' }}
        >
          <Icon name={s.integrity.verified ? 'verified_user' : 'gpp_bad'} size={16} />
          <span>{s.integrity.label}</span>
        </div>

        <div className="st-footer__actions" data-dm="ST-25">
          <Button
            variant="ghost"
            disabled={!isDirty || saveMut.isPending}
            onClick={() => {
              setDraft(s.settings);
              document.documentElement.dataset.theme = s.settings['general.theme'];
            }}
          >
            Cancel
          </Button>
          <Button
            variant="ghost"
            disabled={!isAdmin || saveMut.isPending}
            onClick={loadDefaults}
          >
            Reset to Defaults
          </Button>
          <Button
            variant="primary"
            disabled={!isAdmin || !isDirty || saveMut.isPending}
            onClick={() => saveMut.mutate()}
            style={{ fontWeight: 700, padding: '0 18px' }}
          >
            <Icon name="check_circle" size={16} /> Save Configuration Changes
          </Button>
        </div>
      </footer>

      <AuditTrailDrawer open={auditOpen} onClose={() => setAuditOpen(false)} />
      <UserModal open={userModalOpen} initial={editingUser} onClose={() => setUserModalOpen(false)} />
      <AddDiscoveryTargetModal
        open={discModalOpen}
        credentials={credsQ.data || []}
        onClose={() => setDiscModalOpen(false)}
      />
      <ChannelModal open={channelModalOpen} initial={editingChannel} onClose={() => setChannelModalOpen(false)} />
      <MfaCredentialsModal
        open={mfaModalOpen}
        isAdmin={isAdmin}
        mfaPolicyEnabled={Boolean(draft['security.mfa_enforced'])}
        onTogglePolicy={(next) => setField('security.mfa_enforced', next)}
        onClose={() => setMfaModalOpen(false)}
      />
    </div>
  );
}
