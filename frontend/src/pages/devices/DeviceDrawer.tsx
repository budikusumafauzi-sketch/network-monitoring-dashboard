import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import {
  apiErrorMessage,
  formatBpsShort,
  formatLatencyMs,
  formatPps,
  formatTimeShort,
  formatUptime,
} from '../../lib/format';
import { Badge, Button, Skeleton, StatusPill } from '../../components/ui/primitives';
import { Drawer } from '../../components/ui/overlays';

interface DeviceDetailPayload {
  device: {
    id: number;
    code: string;
    name: string;
    hostname: string | null;
    ip_address: string;
    device_type: string;
    device_subtype: string | null;
    vendor: string | null;
    model: string | null;
    firmware_version: string | null;
    serial_number: string | null;
    mac_address: string | null;
    location: string | null;
    description: string | null;
    discovery_source: string;
    is_monitored: boolean;
    icmp_enabled: boolean;
    snmp_enabled: boolean;
    subnet?: { cidr: string; label: string } | null;
    group?: { label: string; name: string } | null;
    state?: {
      status: 'up' | 'down' | 'warning' | 'unknown';
      last_rtt_ms: number | null;
      last_jitter_ms: number | null;
      last_loss_pct: number | null;
      uptime_seconds: number | null;
      cpu_pct: number | null;
      mem_pct: number | null;
      error_code: string | null;
      capabilities?: Record<string, string> | null;
    } | null;
  };
  interfaces: Array<{
    id: number;
    if_index: number;
    if_name: string;
    if_alias: string | null;
    speed_bps: number | null;
    oper_status: 'up' | 'down' | 'testing' | 'unknown';
    poll_class: string;
    in_bps: number | null;
    out_bps: number | null;
    in_pps: number | null;
    out_pps: number | null;
    utilization_pct: number | null;
  }>;
  rtt_history?: Array<{ ts: string; rtt_ms: number | null; status: string }>;
  recent_alerts: Array<{ id: number; severity: 'critical' | 'warning' | 'info'; status: string; title: string; triggered_at: string }>;
  recent_events: Array<{ id: number; severity: 'critical' | 'warning' | 'info'; event_class: string; message: string; occurred_at: string }>;
}

/**
 * Device Details slide-over drawer (DESIGN UA-6, 480 px).
 * Shows identity, capability matrix, interfaces (incl. bps + unicast pps + utilization),
 * 1h RTT sparkline, and last 10 alerts/events.
 */
export function DeviceDrawer({
  deviceId,
  onClose,
  isAdmin,
  onEdit,
}: {
  deviceId: number | null;
  onClose: () => void;
  isAdmin: boolean;
  onEdit: (dev: DeviceDetailPayload['device']) => void;
}) {
  const q = useQuery({
    queryKey: queryKeys.deviceDetail(deviceId || 0),
    enabled: deviceId !== null,
    queryFn: async () => {
      const res = await api.get<DeviceDetailPayload>(`/api/v1/devices/${deviceId}`);
      return res.data;
    },
  });

  const dev = q.data?.device;
  const rttPts = (q.data?.rtt_history || []).filter((p) => p.rtt_ms !== null) as Array<{ ts: string; rtt_ms: number }>;
  const rttMax = rttPts.length ? Math.max(...rttPts.map((p) => p.rtt_ms), 1) : 1;
  const poly = rttPts
    .map((p, i) => {
      const x = rttPts.length === 1 ? 180 : (i / (rttPts.length - 1)) * 410;
      const y = 52 - (p.rtt_ms / rttMax) * 44;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <Drawer
      open={deviceId !== null}
      onClose={onClose}
      width={480}
      dm="UA-6"
      title={dev ? `${dev.code} · ${dev.name}` : 'Device Details'}
      subtitle={dev ? `${dev.ip_address}${dev.location ? ` · ${dev.location}` : ''} · ${dev.discovery_source}` : undefined}
      headerRight={
        dev && (
          <>
            <StatusPill status={dev.state?.status || 'unknown'} />
            {isAdmin && (
              <Button variant="secondary" style={{ height: 28, padding: '0 10px', fontSize: 11 }} onClick={() => onEdit(dev)}>
                Edit
              </Button>
            )}
          </>
        )
      }
    >
      {q.isLoading && (
        <div style={{ display: 'grid', gap: 12 }}>
          <Skeleton height={80} />
          <Skeleton height={120} />
          <Skeleton height={120} />
        </div>
      )}
      {q.isError && <div className="noc-alert-banner">{apiErrorMessage(q.error)}</div>}
      {dev && q.data && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* Identity grid */}
          <section className="dv-drawer-sec">
            <div className="noc-micro" style={{ marginBottom: 8 }}>IDENTITY & TELEMETRY</div>
            <div className="dv-kv-grid">
              <div><span>Vendor / Model</span><strong>{[dev.vendor, dev.model].filter(Boolean).join(' ') || '—'}</strong></div>
              <div><span>Firmware</span><strong className="noc-mono">{dev.firmware_version || '—'}</strong></div>
              <div><span>MAC Address</span><strong className="noc-mono">{dev.mac_address || '—'}</strong></div>
              <div><span>Serial</span><strong className="noc-mono">{dev.serial_number || '—'}</strong></div>
              <div><span>Uptime</span><strong className="noc-mono">{formatUptime(dev.state?.uptime_seconds, dev.state?.status)}</strong></div>
              <div><span>RTT / Jitter</span><strong className="noc-mono">{formatLatencyMs(dev.state?.last_rtt_ms)} / {formatLatencyMs(dev.state?.last_jitter_ms)}</strong></div>
              <div><span>CPU / Memory</span><strong className="noc-mono">{dev.state?.cpu_pct != null ? `${dev.state.cpu_pct.toFixed(1)}%` : '—'} / {dev.state?.mem_pct != null ? `${dev.state.mem_pct.toFixed(1)}%` : '—'}</strong></div>
              <div><span>Subnet</span><strong className="noc-mono">{dev.subnet?.cidr || '—'}</strong></div>
            </div>
            {dev.description && (
              <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--text-muted)' }}>{dev.description}</div>
            )}
          </section>

          {/* Capabilities (P-30) */}
          {dev.state?.capabilities && (
            <section className="dv-drawer-sec">
              <div className="noc-micro" style={{ marginBottom: 8 }}>CAPABILITY PROBE (P-30)</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {Object.entries(dev.state.capabilities)
                  .filter(([k]) => !['probed_at', 'last_error'].includes(k))
                  .map(([cap, st]) => (
                    <span
                      key={cap}
                      className={`dv-cap-pill noc-mono is-${st}`}
                      title={`${cap}: ${st}`}
                    >
                      {cap.toUpperCase()}: {st}
                    </span>
                  ))}
              </div>
            </section>
          )}

          {/* 1h RTT sparkline */}
          <section className="dv-drawer-sec">
            <div className="noc-micro" style={{ marginBottom: 8 }}>ICMP RTT (LAST 1H)</div>
            {rttPts.length === 0 ? (
              <div className="noc-chart-empty" style={{ height: 64 }}>No ICMP samples in last hour.</div>
            ) : (
              <div style={{ background: 'var(--bg-inset)', border: '1px solid var(--border-subtle)', borderRadius: 8, padding: '6px 10px' }}>
                <svg viewBox="0 0 410 58" style={{ width: '100%', height: 58 }} role="img" aria-label="1-hour RTT trend">
                  <polyline fill="none" stroke="var(--accent)" strokeWidth="2" points={poly} />
                </svg>
                <div className="noc-mono" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--text-muted)' }}>
                  <span>{rttPts.length} checks</span>
                  <span>max {rttMax.toFixed(2)} ms</span>
                </div>
              </div>
            )}
          </section>

          {/* Interfaces incl. unicast packet rate (in_pps / out_pps, DESIGN §8.2) */}
          <section className="dv-drawer-sec">
            <div className="noc-micro" style={{ marginBottom: 8 }}>
              INTERFACES ({q.data.interfaces.length}) · UNICAST PPS & BPS
            </div>
            {q.data.interfaces.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No SNMP interfaces discovered.</div>
            ) : (
              <div className="noc-table-wrap">
                <table className="noc-table" style={{ fontSize: 11 }}>
                  <thead>
                    <tr>
                      <th>Interface</th>
                      <th>Status</th>
                      <th className="noc-num">In / Out</th>
                      <th className="noc-num">Unicast PPS</th>
                      <th className="noc-num">Util</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.interfaces.map((iface) => (
                      <tr key={iface.id}>
                        <td>
                          <div className="noc-mono" style={{ fontWeight: 600 }}>{iface.if_name}</div>
                          {iface.if_alias && <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{iface.if_alias}</div>}
                        </td>
                        <td><StatusPill status={iface.oper_status === 'up' ? 'up' : iface.oper_status === 'down' ? 'down' : 'unknown'} /></td>
                        <td className="noc-num">
                          <div>{formatBpsShort(iface.in_bps)}</div>
                          <div style={{ color: 'var(--text-muted)' }}>{formatBpsShort(iface.out_bps)}</div>
                        </td>
                        <td className="noc-num">
                          <div>{formatPps(iface.in_pps)}</div>
                          <div style={{ color: 'var(--text-muted)' }}>{formatPps(iface.out_pps)}</div>
                        </td>
                        <td className="noc-num">{iface.utilization_pct !== null ? `${iface.utilization_pct.toFixed(1)}%` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Last 10 Alerts */}
          <section className="dv-drawer-sec">
            <div className="noc-micro" style={{ marginBottom: 8 }}>RECENT ALERTS ({q.data.recent_alerts.slice(0, 10).length})</div>
            {q.data.recent_alerts.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No alerts recorded for this node.</div>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {q.data.recent_alerts.slice(0, 10).map((a) => (
                  <div key={a.id} className="dv-mini-row">
                    <Badge tone={a.severity}>{a.severity.toUpperCase()}</Badge>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      ALT-{a.id} · {a.title}
                    </span>
                    <span className="noc-mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>{a.status}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Last 10 Events */}
          <section className="dv-drawer-sec">
            <div className="noc-micro" style={{ marginBottom: 8 }}>RECENT EVENTS ({q.data.recent_events.slice(0, 10).length})</div>
            {q.data.recent_events.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No log events recorded for this node.</div>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {q.data.recent_events.slice(0, 10).map((e) => (
                  <div key={e.id} className="dv-mini-row">
                    <span className="noc-mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>{formatTimeShort(e.occurred_at)}</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.message}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
