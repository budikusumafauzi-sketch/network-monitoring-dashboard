import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { startRegistration } from '@simplewebauthn/browser';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import { apiErrorMessage, formatTimeShort, pushToast } from '../../lib/format';
import { Badge, Button } from '../../components/ui/primitives';
import { Drawer, Modal, SegmentedControl, Toggle } from '../../components/ui/overlays';

export interface UserItem {
  id: number;
  username: string;
  email: string;
  display_name: string;
  job_title: string | null;
  role: 'admin' | 'operator' | 'triage' | 'user';
  is_active: boolean;
  last_login_at: string | null;
}

export interface SubnetItem {
  id: number;
  cidr: string;
  label: string;
  is_enabled: boolean;
  discovery_enabled: boolean;
  authorization_note: string | null;
  credential_profile_id: number | null;
  last_scan_at: string | null;
  last_sweep_summary: {
    probed?: number;
    responded?: number;
    registered?: number;
    skipped_known?: number;
  } | null;
}

export interface CredentialItem {
  id: number;
  name: string;
  username: string;
  security_level: 'authPriv' | 'authNoPriv';
  auth_protocol: string;
  priv_protocol: string | null;
}

export interface ChannelItem {
  id: number;
  type: 'email' | 'slack' | 'pagerduty' | 'webhook';
  name: string;
  is_enabled: boolean;
  display_target: string;
  severities: Array<'critical' | 'warning' | 'info'>;
  is_escalation_target: boolean;
  last_status: string | null;
  last_error: string | null;
  smtp_status?: string;
}

interface AuditEntry {
  id: number;
  actor_label: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  ip: string | null;
  created_at: string;
}

/* ---------- 1. Audit Trail Slide-over Drawer (ST-03) ---------- */
export function AuditTrailDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [entityFilter, setEntityFilter] = useState('');
  const q = useQuery({
    queryKey: queryKeys.settingsAudit({ entity_type: entityFilter }),
    enabled: open,
    queryFn: async () => {
      const params: Record<string, string | number> = { limit: 60 };
      if (entityFilter) params.entity_type = entityFilter;
      const res = await api.get<{ items: AuditEntry[]; total: number }>('/api/v1/settings/audit', { params });
      return res.data;
    },
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={540}
      title="Configuration & Security Audit Trail"
      subtitle="Append-only redacted AuditLogs (R-SEC-20)"
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, gap: 8 }}>
        <span className="noc-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
          {q.data ? `${q.data.total} total audit events` : 'Loading…'}
        </span>
        <select
          aria-label="Filter audit entity"
          className="noc-input noc-input--sm noc-mono"
          style={{ width: 170 }}
          value={entityFilter}
          onChange={(e) => setEntityFilter(e.target.value)}
        >
          <option value="">All Entities</option>
          <option value="settings">Settings</option>
          <option value="user">Users</option>
          <option value="subnet">Subnets</option>
          <option value="device">Devices</option>
          <option value="channel">Channels</option>
          <option value="alert">Alerts</option>
        </select>
      </div>

      <div className="noc-table-wrap">
        <table className="noc-table" style={{ fontSize: 11.5 }}>
          <thead>
            <tr>
              <th>UTC Time</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Target</th>
            </tr>
          </thead>
          <tbody>
            {(q.data?.items || []).map((it) => (
              <tr key={it.id}>
                <td className="noc-mono" style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                  {formatTimeShort(it.created_at, true)}
                </td>
                <td className="noc-mono">{it.actor_label}</td>
                <td>
                  <Badge tone="info">{it.action}</Badge>
                </td>
                <td className="noc-mono" style={{ color: 'var(--text-muted)' }}>
                  {it.entity_type}{it.entity_id ? `:${it.entity_id}` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Drawer>
  );
}

/* ---------- 2. User Add / Edit Modal (ST-16 / UA-5) ---------- */
export function UserModal({
  open,
  initial,
  onClose,
}: {
  open: boolean;
  initial?: UserItem | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const isEdit = Boolean(initial?.id);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [role, setRole] = useState<'admin' | 'operator' | 'triage' | 'user'>('operator');
  const [isActive, setIsActive] = useState(true);
  const [password, setPassword] = useState('');

  useEffect(() => {
    if (!open) return;
    setUsername(initial?.username || '');
    setEmail(initial?.email || '');
    setDisplayName(initial?.display_name || '');
    setJobTitle(initial?.job_title || '');
    setRole(initial?.role || 'operator');
    setIsActive(initial?.is_active ?? true);
    setPassword('');
  }, [open, initial]);

  const saveMut = useMutation({
    mutationFn: async () => {
      if (isEdit && initial) {
        const body: Record<string, unknown> = {
          email: email.trim(),
          display_name: displayName.trim(),
          job_title: jobTitle.trim() || null,
          role,
          is_active: isActive,
        };
        if (password) body.password = password;
        return api.patch(`/api/v1/users/${initial.id}`, body);
      }
      return api.post('/api/v1/users', {
        username: username.trim(),
        email: email.trim(),
        display_name: displayName.trim(),
        job_title: jobTitle.trim() || null,
        role,
        is_active: isActive,
        password,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['users'] });
      pushToast(isEdit ? 'User profile updated.' : 'User account created.', 'success');
      onClose();
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to save user'), 'error'),
  });

  const delMut = useMutation({
    mutationFn: async () => api.delete(`/api/v1/users/${initial!.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['users'] });
      pushToast('User account removed.', 'info');
      onClose();
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to delete user'), 'error'),
  });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? `Edit RBAC User: ${initial?.display_name}` : 'Create RBAC User Account'}
      subtitle="Passwords are write-only (≥12 chars, upper+lower+digit+symbol, R-SEC-06)"
      footer={
        <>
          {isEdit && (
            <Button
              variant="ghost"
              disabled={delMut.isPending}
              onClick={() => delMut.mutate()}
              style={{ marginRight: 'auto', color: 'var(--sev-critical)' }}
            >
              Delete User
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!email.trim() || !displayName.trim() || (!isEdit && (!username.trim() || password.length < 12)) || saveMut.isPending}
            onClick={() => saveMut.mutate()}
          >
            {isEdit ? 'Update User' : 'Create User'}
          </Button>
        </>
      }
    >
      <div className="noc-form-grid">
        <label className="noc-field">
          <span className="noc-micro">Username</span>
          <input className="noc-input noc-input--sm noc-mono" disabled={isEdit} value={username} onChange={(e) => setUsername(e.target.value)} placeholder="j.chen" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">Display Name</span>
          <input className="noc-input noc-input--sm" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Jordan Chen" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">Email Address</span>
          <input className="noc-input noc-input--sm noc-mono" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="jordan@noc.corp" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">Job Title</span>
          <input className="noc-input noc-input--sm" value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} placeholder="Senior Operator" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">RBAC Role</span>
          <select className="noc-input noc-input--sm" value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
            <option value="admin">Admin (Full Console)</option>
            <option value="operator">Operator (Triage + Resolve + Export)</option>
            <option value="triage">Triage (Ack + Escalate)</option>
            <option value="user">User (Read-Only)</option>
          </select>
        </label>
        <label className="noc-field">
          <span className="noc-micro">{isEdit ? 'Reset Password (optional)' : 'Initial Password'}</span>
          <input
            className="noc-input noc-input--sm noc-mono"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={isEdit ? 'Leave blank to keep current' : 'Min 12 chars + complexity'}
          />
        </label>
        <div className="noc-field noc-field--full" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <span>Account Active</span>
          <Toggle checked={isActive} onChange={setIsActive} label="Account active" />
        </div>
      </div>
    </Modal>
  );
}

/* ---------- 3. Add Monitored Subnet / Device / SNMPv3 Profile Modal (ST-15 / UA-5 / OQ-09 / T-121) ---------- */
export function AddDiscoveryTargetModal({
  open,
  credentials,
  onClose,
}: {
  open: boolean;
  credentials: CredentialItem[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<'subnet' | 'device' | 'snmpv3'>('subnet');
  // Subnet fields
  const [cidr, setCidr] = useState('');
  const [label, setLabel] = useState('');
  const [credId, setCredId] = useState('');
  const [discEnabled, setDiscEnabled] = useState(true);
  // Device fields
  const [devName, setDevName] = useState('');
  const [devIp, setDevIp] = useState('');
  const [devType, setDevType] = useState<'router' | 'switch' | 'firewall' | 'access_point' | 'server'>('switch');
  // SNMPv3 Credential profile fields (write-only keys)
  const [profName, setProfName] = useState('');
  const [snmpUser, setSnmpUser] = useState('');
  const [secLevel, setSecLevel] = useState<'authPriv' | 'authNoPriv'>('authPriv');
  const [authProto, setAuthProto] = useState<'sha256' | 'sha512' | 'sha'>('sha256');
  const [authKey, setAuthKey] = useState('');
  const [privProto, setPrivProto] = useState<'aes' | 'aes256b'>('aes');
  const [privKey, setPrivKey] = useState('');
  // Shared R-SEC-18 authorization attestation
  const [authorized, setAuthorized] = useState(false);
  const [authNote, setAuthNote] = useState('');

  useEffect(() => {
    if (!open) return;
    setAuthorized(false);
    setAuthNote('');
    setAuthKey('');
    setPrivKey('');
  }, [open, tab]);

  const submitMut = useMutation({
    mutationFn: async () => {
      if (tab === 'subnet') {
        return api.post('/api/v1/subnets', {
          cidr: cidr.trim(),
          label: label.trim(),
          is_enabled: true,
          discovery_enabled: discEnabled,
          authorized: true,
          authorization_note: authNote.trim(),
          credential_profile_id: credId ? Number(credId) : null,
        });
      }
      if (tab === 'device') {
        return api.post('/api/v1/devices', {
          name: devName.trim(),
          ip_address: devIp.trim(),
          device_type: devType,
          is_monitored: true,
          icmp_enabled: true,
          snmp_enabled: Boolean(credId),
          credential_profile_id: credId ? Number(credId) : null,
          authorization_note: authNote.trim(),
        });
      }
      return api.post('/api/v1/credentials', {
        name: profName.trim(),
        type: 'snmpv3',
        username: snmpUser.trim(),
        security_level: secLevel,
        auth_protocol: authProto,
        auth_key: authKey,
        priv_protocol: secLevel === 'authPriv' ? privProto : null,
        priv_key: secLevel === 'authPriv' ? privKey : null,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['subnets'] });
      qc.invalidateQueries({ queryKey: ['devices'] });
      qc.invalidateQueries({ queryKey: ['credentials'] });
      pushToast(
        tab === 'subnet'
          ? 'Authorized subnet registered (discovery queued in LIVE).'
          : tab === 'device'
            ? 'Device added to monitoring inventory.'
            : 'SNMPv3 credential profile stored (AES-256-GCM encrypted).',
        'success'
      );
      onClose();
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to save discovery target'), 'error'),
  });

  const canSubmit =
    tab === 'snmpv3'
      ? Boolean(profName.trim() && snmpUser.trim() && authKey.length >= 8 && (secLevel === 'authNoPriv' || privKey.length >= 8))
      : tab === 'subnet'
        ? Boolean(cidr.trim() && label.trim() && authorized && authNote.trim().length >= 3)
        : Boolean(devName.trim() && devIp.trim() && authorized && authNote.trim().length >= 3);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add Monitored Subnet, Device, or SNMPv3 Profile"
      subtitle="Active network probing requires explicit owner authorization (R-SEC-18)"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canSubmit || submitMut.isPending} onClick={() => submitMut.mutate()}>
            {tab === 'subnet' ? 'Authorize & Add Subnet' : tab === 'device' ? 'Add Device' : 'Save SNMPv3 Profile'}
          </Button>
        </>
      }
    >
      <div style={{ marginBottom: 14 }}>
        <SegmentedControl
          ariaLabel="Target type"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'subnet', label: 'Subnet CIDR (/22..32)' },
            { value: 'device', label: 'Single Device' },
            { value: 'snmpv3', label: 'SNMPv3 Credentials' },
          ]}
        />
      </div>

      {tab === 'subnet' && (
        <div className="noc-form-grid">
          <label className="noc-field">
            <span className="noc-micro">IPv4 CIDR (max /22)</span>
            <input className="noc-input noc-input--sm noc-mono" value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="10.0.5.0/24" />
          </label>
          <label className="noc-field">
            <span className="noc-micro">Fabric / VLAN Label</span>
            <input className="noc-input noc-input--sm" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Branch Office VLAN-50" />
          </label>
          <label className="noc-field">
            <span className="noc-micro">SNMPv3 Discovery Profile</span>
            <select className="noc-input noc-input--sm" value={credId} onChange={(e) => setCredId(e.target.value)}>
              <option value="">ICMP-only (no SNMPv3 probe)</option>
              {credentials.map((c) => (
                <option key={c.id} value={c.id}>{c.name} ({c.security_level})</option>
              ))}
            </select>
          </label>
          <div className="noc-field" style={{ justifyContent: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span>Auto-Discovery Sweep</span>
              <Toggle size="sm" checked={discEnabled} onChange={setDiscEnabled} label="Auto-discovery sweep" />
            </div>
          </div>
        </div>
      )}

      {tab === 'device' && (
        <div className="noc-form-grid">
          <label className="noc-field">
            <span className="noc-micro">Device Name</span>
            <input className="noc-input noc-input--sm" value={devName} onChange={(e) => setDevName(e.target.value)} placeholder="Edge-Switch-09" />
          </label>
          <label className="noc-field">
            <span className="noc-micro">IP Address</span>
            <input className="noc-input noc-input--sm noc-mono" value={devIp} onChange={(e) => setDevIp(e.target.value)} placeholder="10.0.1.29" />
          </label>
          <label className="noc-field">
            <span className="noc-micro">Device Class</span>
            <select className="noc-input noc-input--sm" value={devType} onChange={(e) => setDevType(e.target.value as typeof devType)}>
              <option value="router">Router</option>
              <option value="switch">Switch</option>
              <option value="firewall">Firewall</option>
              <option value="server">Server</option>
              <option value="access_point">Access Point</option>
            </select>
          </label>
          <label className="noc-field">
            <span className="noc-micro">SNMPv3 Profile</span>
            <select className="noc-input noc-input--sm" value={credId} onChange={(e) => setCredId(e.target.value)}>
              <option value="">ICMP-only</option>
              {credentials.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      {tab === 'snmpv3' && (
        <div className="noc-form-grid">
          <label className="noc-field">
            <span className="noc-micro">Profile Name</span>
            <input className="noc-input noc-input--sm" value={profName} onChange={(e) => setProfName(e.target.value)} placeholder="Core-SNMPv3-SHA256" />
          </label>
          <label className="noc-field">
            <span className="noc-micro">USM Username</span>
            <input className="noc-input noc-input--sm noc-mono" value={snmpUser} onChange={(e) => setSnmpUser(e.target.value)} placeholder="noc-poller" />
          </label>
          <label className="noc-field">
            <span className="noc-micro">Security Level (v1/v2c forbidden)</span>
            <select className="noc-input noc-input--sm" value={secLevel} onChange={(e) => setSecLevel(e.target.value as typeof secLevel)}>
              <option value="authPriv">authPriv (Encrypted + Authenticated)</option>
              <option value="authNoPriv">authNoPriv (Authenticated only)</option>
            </select>
          </label>
          <label className="noc-field">
            <span className="noc-micro">Auth Protocol</span>
            <select className="noc-input noc-input--sm" value={authProto} onChange={(e) => setAuthProto(e.target.value as typeof authProto)}>
              <option value="sha256">HMAC-SHA-256</option>
              <option value="sha512">HMAC-SHA-512</option>
              <option value="sha">HMAC-SHA-1</option>
            </select>
          </label>
          <label className="noc-field">
            <span className="noc-micro">Auth Key (write-only, ≥8 chars)</span>
            <input className="noc-input noc-input--sm noc-mono" type="password" value={authKey} onChange={(e) => setAuthKey(e.target.value)} />
          </label>
          {secLevel === 'authPriv' && (
            <>
              <label className="noc-field">
                <span className="noc-micro">Priv Protocol</span>
                <select className="noc-input noc-input--sm" value={privProto} onChange={(e) => setPrivProto(e.target.value as typeof privProto)}>
                  <option value="aes">CFB-AES-128</option>
                  <option value="aes256b">CFB-AES-256</option>
                </select>
              </label>
              <label className="noc-field noc-field--full">
                <span className="noc-micro">Priv Key (write-only, ≥8 chars)</span>
                <input className="noc-input noc-input--sm noc-mono" type="password" value={privKey} onChange={(e) => setPrivKey(e.target.value)} />
              </label>
            </>
          )}
        </div>
      )}

      {tab !== 'snmpv3' && (
        <div className="noc-rule-card" style={{ marginTop: 8 }}>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} style={{ marginTop: 2 }} />
            <span>
              I confirm that I am authorized to actively probe this target via ICMP/SNMPv3 (`R-SEC-18`, max `/22`, ≤50 hosts/s).
            </span>
          </label>
          <input
            className="noc-input noc-input--sm"
            style={{ marginTop: 8, width: '100%' }}
            value={authNote}
            onChange={(e) => setAuthNote(e.target.value)}
            placeholder="Authorization reference / ticket (e.g., NETOPS-2026-104)"
          />
        </div>
      )}
    </Modal>
  );
}

/* ---------- 4. Notification Channel Add / Edit Modal (ST-22, write-only secrets) ---------- */
export function ChannelModal({
  open,
  initial,
  onClose,
}: {
  open: boolean;
  initial?: ChannelItem | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const isEdit = Boolean(initial?.id);
  const [type, setType] = useState<'email' | 'slack' | 'pagerduty' | 'webhook'>('webhook');
  const [name, setName] = useState('');
  const [displayTarget, setDisplayTarget] = useState('');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [routingKey, setRoutingKey] = useState('');
  const [recipients, setRecipients] = useState('');

  useEffect(() => {
    if (!open) return;
    setType(initial?.type || 'webhook');
    setName(initial?.name || '');
    setDisplayTarget(initial?.display_target || '');
    setUrl('');
    setSecret('');
    setRoutingKey('');
    setRecipients('');
  }, [open, initial]);

  const saveMut = useMutation({
    mutationFn: async () => {
      const config: Record<string, unknown> = {};
      if (type === 'webhook' && url.trim()) config.url = url.trim();
      if (type === 'webhook' && secret.trim()) config.secret = secret.trim();
      if (type === 'slack' && url.trim()) config.webhook_url = url.trim();
      if (type === 'pagerduty' && routingKey.trim()) config.routing_key = routingKey.trim();
      if (type === 'email' && recipients.trim()) {
        config.recipients = recipients.split(',').map((s) => s.trim()).filter(Boolean);
      }

      const payload: Record<string, unknown> = {
        type,
        name: name.trim(),
        display_target: displayTarget.trim(),
        severities: ['critical', 'warning'],
      };
      if (Object.keys(config).length > 0) payload.config = config;

      if (isEdit && initial) {
        return api.patch(`/api/v1/channels/${initial.id}`, payload);
      }
      return api.post('/api/v1/channels', payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['channels'] });
      pushToast(isEdit ? 'Notification channel updated.' : 'Notification channel added.', 'success');
      onClose();
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to save channel'), 'error'),
  });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? `Configure Channel: ${initial?.name}` : 'Add Notification Channel'}
      subtitle="Secrets/URLs are AES-256-GCM encrypted and write-only (HTTPS enforced, R-SEC-17)"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!name.trim() || !displayTarget.trim() || saveMut.isPending}
            onClick={() => saveMut.mutate()}
          >
            {isEdit ? 'Save Channel' : 'Create Channel'}
          </Button>
        </>
      }
    >
      <div className="noc-form-grid">
        <label className="noc-field">
          <span className="noc-micro">Channel Type</span>
          <select className="noc-input noc-input--sm" disabled={isEdit} value={type} onChange={(e) => setType(e.target.value as typeof type)}>
            <option value="email">Email Dispatch (SMTP)</option>
            <option value="slack">Slack Incoming Webhook</option>
            <option value="pagerduty">PagerDuty Events v2</option>
            <option value="webhook">Generic HTTPS Webhook (HMAC)</option>
          </select>
        </label>
        <label className="noc-field">
          <span className="noc-micro">Channel Name</span>
          <input className="noc-input noc-input--sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="Slack Webhook" />
        </label>
        <label className="noc-field noc-field--full">
          <span className="noc-micro">Public Display Target Label</span>
          <input className="noc-input noc-input--sm noc-mono" value={displayTarget} onChange={(e) => setDisplayTarget(e.target.value)} placeholder="#noc-critical-alerts" />
        </label>
        {(type === 'webhook' || type === 'slack') && (
          <label className="noc-field noc-field--full">
            <span className="noc-micro">HTTPS Webhook URL (write-only)</span>
            <input className="noc-input noc-input--sm noc-mono" type="password" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={isEdit ? 'Leave blank to keep stored URL' : 'https://hooks.example.com/...'} />
          </label>
        )}
        {type === 'webhook' && (
          <label className="noc-field noc-field--full">
            <span className="noc-micro">HMAC Signing Secret (write-only, ≥8 chars)</span>
            <input className="noc-input noc-input--sm noc-mono" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={isEdit ? 'Leave blank to keep stored secret' : 'HMAC-SHA256 secret'} />
          </label>
        )}
        {type === 'pagerduty' && (
          <label className="noc-field noc-field--full">
            <span className="noc-micro">PagerDuty Routing Key (write-only)</span>
            <input className="noc-input noc-input--sm noc-mono" type="password" value={routingKey} onChange={(e) => setRoutingKey(e.target.value)} placeholder={isEdit ? 'Leave blank to keep stored key' : 'Events v2 routing key'} />
          </label>
        )}
        {type === 'email' && (
          <label className="noc-field noc-field--full">
            <span className="noc-micro">Recipient Emails (comma-separated)</span>
            <input className="noc-input noc-input--sm noc-mono" value={recipients} onChange={(e) => setRecipients(e.target.value)} placeholder="alerts@noc.enterprise.corp" />
          </label>
        )}
      </div>
    </Modal>
  );
}

/* ---------- 5. FIDO2 / WebAuthn Security Keys Modal (T-208, OQ-10, ST-18) ---------- */
export interface WebAuthnCredentialItem {
  id: number;
  label: string;
  counter: number;
  transports: string[];
  created_at: string | null;
  last_used_at: string | null;
}

export function MfaCredentialsModal({
  open,
  isAdmin,
  mfaPolicyEnabled,
  onTogglePolicy,
  onClose,
}: {
  open: boolean;
  isAdmin: boolean;
  mfaPolicyEnabled: boolean;
  onTogglePolicy: (next: boolean) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [label, setLabel] = useState('Security Key');

  const credsQ = useQuery({
    queryKey: ['auth', 'mfa', 'credentials'],
    enabled: open,
    queryFn: async () => {
      const res = await api.get<{ items: WebAuthnCredentialItem[] }>('/api/auth/mfa/credentials');
      return res.data.items || [];
    },
  });

  const enrollMut = useMutation({
    mutationFn: async () => {
      const optRes = await api.post<{ challenge_token: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>(
        '/api/auth/mfa/register/options',
        {}
      );
      const attestation = await startRegistration({ optionsJSON: optRes.data.options });
      return api.post('/api/auth/mfa/register/verify', {
        challenge_token: optRes.data.challenge_token,
        label: label.trim() || 'FIDO2 Security Key',
        response: attestation,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['auth', 'mfa', 'credentials'] });
      qc.invalidateQueries({ queryKey: queryKeys.settings });
      pushToast('FIDO2 security key enrolled.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'WebAuthn enrollment failed'), 'error'),
  });

  const delMut = useMutation({
    mutationFn: async (id: number) => api.delete(`/api/auth/mfa/credentials/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['auth', 'mfa', 'credentials'] });
      qc.invalidateQueries({ queryKey: queryKeys.settings });
      pushToast('Security key revoked.', 'info');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to revoke key'), 'error'),
  });

  const items = credsQ.data || [];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="FIDO2 / WebAuthn Security Keys"
      subtitle="ST-18 reports FIDO2 Enforced only when policy is enabled and at least one key is enrolled (OQ-10)"
      footer={<Button variant="ghost" onClick={onClose}>Close</Button>}
    >
      <div style={{ display: 'grid', gap: 12 }}>
        <div className="st-inset-row">
          <div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Require FIDO2 MFA on Login</div>
            <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
              Applies to enrolled accounts; save Settings to persist policy change
            </div>
          </div>
          <Toggle
            disabled={!isAdmin}
            checked={mfaPolicyEnabled}
            onChange={onTogglePolicy}
            label="Require FIDO2 MFA on Login"
          />
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          <input
            className="noc-input noc-input--sm"
            style={{ flex: 1 }}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Key label (e.g. YubiKey 5C)"
          />
          <Button variant="primary" disabled={enrollMut.isPending} onClick={() => enrollMut.mutate()}>
            {enrollMut.isPending ? 'Waiting for key…' : '+ Enroll FIDO2 Key'}
          </Button>
        </div>

        <div className="st-list">
          {items.length === 0 ? (
            <div className="noc-mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '8px 0' }}>
              No FIDO2 security keys enrolled for this account.
            </div>
          ) : (
            items.map((k) => (
              <div key={k.id} className="st-subnet-row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 12.5 }}>{k.label}</div>
                  <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                    Uses: {k.counter} · Added {k.created_at ? formatTimeShort(k.created_at) : '—'}
                  </div>
                </div>
                <Button variant="ghost" disabled={delMut.isPending} onClick={() => delMut.mutate(k.id)}>
                  Revoke
                </Button>
              </div>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}
