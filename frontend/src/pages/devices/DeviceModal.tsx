import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { apiErrorMessage, pushToast } from '../../lib/format';
import { Button } from '../../components/ui/primitives';
import { Modal } from '../../components/ui/overlays';

export interface EditableDevice {
  id?: number;
  name: string;
  ip_address: string;
  device_type: string;
  device_subtype?: string | null;
  vendor?: string | null;
  model?: string | null;
  firmware_version?: string | null;
  location?: string | null;
  is_monitored?: boolean;
  is_key_device?: boolean;
  icmp_enabled?: boolean;
  snmp_enabled?: boolean;
  snmp_port?: number;
  credential_profile_id?: number | null;
}

/**
 * Admin Add / Edit Device modal with scanning authorization attestation (DESIGN UA-5, OQ-09, R-SEC-18).
 */
export function DeviceModal({
  open,
  initial,
  onClose,
}: {
  open: boolean;
  initial: EditableDevice | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const isEdit = Boolean(initial?.id);
  const [name, setName] = useState('');
  const [ip, setIp] = useState('');
  const [type, setType] = useState('server');
  const [subtype, setSubtype] = useState('');
  const [vendor, setVendor] = useState('');
  const [model, setModel] = useState('');
  const [firmware, setFirmware] = useState('');
  const [location, setLocation] = useState('');
  const [isKey, setIsKey] = useState(false);
  const [snmpEnabled, setSnmpEnabled] = useState(false);
  const [authorized, setAuthorized] = useState(false);
  const [authNote, setAuthNote] = useState('');

  useEffect(() => {
    if (!open) return;
    setName(initial?.name || '');
    setIp(initial?.ip_address || '');
    setType(initial?.device_type || 'server');
    setSubtype(initial?.device_subtype || '');
    setVendor(initial?.vendor || '');
    setModel(initial?.model || '');
    setFirmware(initial?.firmware_version || '');
    setLocation(initial?.location || '');
    setIsKey(Boolean(initial?.is_key_device));
    setSnmpEnabled(Boolean(initial?.snmp_enabled));
    setAuthorized(isEdit);
    setAuthNote('');
  }, [open, initial, isEdit]);

  const mut = useMutation({
    mutationFn: async () => {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        ip_address: ip.trim(),
        device_type: type,
        device_subtype: subtype || null,
        vendor: vendor.trim() || null,
        model: model.trim() || null,
        firmware_version: firmware.trim() || null,
        location: location.trim() || null,
        is_key_device: isKey,
        snmp_enabled: snmpEnabled,
      };
      if (!isEdit && authNote.trim()) {
        payload.authorization_note = authNote.trim();
      }
      if (isEdit && initial?.id) {
        return api.patch(`/api/v1/devices/${initial.id}`, payload);
      }
      return api.post('/api/v1/devices', payload, {
        headers: { 'Idempotency-Key': `dev-${Date.now()}` },
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['devices'] });
      qc.invalidateQueries({ queryKey: ['overview'] });
      pushToast(isEdit ? 'Device updated.' : 'Device registered for monitoring.', 'success');
      onClose();
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to save device'), 'error'),
  });

  const canSubmit = name.trim().length > 0 && ip.trim().length >= 3 && (isEdit || authorized);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? `Edit ${initial?.name}` : 'Add Monitored Device'}
      subtitle="Admin inventory mutation · audited in AuditLogs"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canSubmit || mut.isPending} onClick={() => mut.mutate()}>
            {mut.isPending ? 'Saving…' : isEdit ? 'Save Changes' : 'Register Device'}
          </Button>
        </>
      }
    >
      <div className="noc-form-grid">
        <label className="noc-field">
          <span className="noc-micro">Device Name *</span>
          <input className="noc-input noc-input--sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="Core-Router-03" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">IP Address *</span>
          <input className="noc-input noc-input--sm noc-mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="10.0.0.3" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">Device Type</span>
          <select className="noc-input noc-input--sm" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="router">Router</option>
            <option value="switch">Switch</option>
            <option value="firewall">Security Gateway (Firewall)</option>
            <option value="access_point">Access Point</option>
            <option value="server">Server</option>
          </select>
        </label>
        <label className="noc-field">
          <span className="noc-micro">Server Subtype</span>
          <select className="noc-input noc-input--sm" value={subtype} onChange={(e) => setSubtype(e.target.value)} disabled={type !== 'server'}>
            <option value="">None</option>
            <option value="storage">Storage Server</option>
            <option value="database">Database Server</option>
            <option value="application">App Server</option>
          </select>
        </label>
        <label className="noc-field">
          <span className="noc-micro">Vendor</span>
          <input className="noc-input noc-input--sm" value={vendor} onChange={(e) => setVendor(e.target.value)} placeholder="Cisco" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">Model</span>
          <input className="noc-input noc-input--sm" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Catalyst 8500" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">Firmware Version</span>
          <input className="noc-input noc-input--sm noc-mono" value={firmware} onChange={(e) => setFirmware(e.target.value)} placeholder="17.9.4a" />
        </label>
        <label className="noc-field">
          <span className="noc-micro">Location / Rack</span>
          <input className="noc-input noc-input--sm" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Rack A-01" />
        </label>
        <label className="noc-field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" checked={isKey} onChange={(e) => setIsKey(e.target.checked)} />
          <span>Key Core Device (Overview strip)</span>
        </label>
        <label className="noc-field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" checked={snmpEnabled} onChange={(e) => setSnmpEnabled(e.target.checked)} />
          <span>Enable SNMPv3 polling</span>
        </label>
        {!isEdit && (
          <div className="noc-field noc-field--full" style={{ marginTop: 6, padding: 10, background: 'var(--bg-inset)', border: '1px solid var(--border-subtle)', borderRadius: 8 }}>
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12 }}>
              <input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} style={{ marginTop: 3 }} />
              <span>
                <strong>Authorization attestation (R-SEC-18):</strong> I confirm explicit administrative authorization to probe and monitor this IP address.
              </span>
            </label>
            <input
              className="noc-input noc-input--sm"
              style={{ marginTop: 8 }}
              value={authNote}
              onChange={(e) => setAuthNote(e.target.value)}
              placeholder="Ticket or scope reference (e.g. CHG-2026-104)"
            />
          </div>
        )}
      </div>
    </Modal>
  );
}
