import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import type { FreshnessState } from '../../lib/schemas';
import {
  apiErrorMessage,
  formatBpsShort,
  formatBytes,
  formatCount,
  formatLatencyMs,
  formatTimeShort,
  pushToast,
  triggerBlobDownload,
} from '../../lib/format';
import { useAuth } from '../../app/AuthContext';
import { Button, DataStateChip, Icon, Skeleton, StatusPill } from '../../components/ui/primitives';
import { SegmentedControl } from '../../components/ui/overlays';
import { BandwidthAreaChart, DeviceSparkbars, HealthGauge } from '../../components/ui/charts';
import { ThresholdsDrawer } from './ThresholdsDrawer';

type BwRange = '1h' | '6h' | '24h' | '7d';

interface OverviewResponse {
  meta: { data_mode: 'demo' | 'live'; as_of: string; freshness: FreshnessState; source: string; frozen?: boolean };
  header: {
    cluster_name: string;
    packet_loss_pct: number | null;
    packet_loss_state: FreshnessState;
    bgp_up: number | null;
    bgp_total: number | null;
    bgp_state: FreshnessState;
    availability_pct: number | null;
    availability_state: FreshnessState;
    polling_interval_sec: number;
  };
  health: { value: number | null; label: string; delta_1h: number | null; state: FreshnessState };
  devices: {
    total: number;
    monitored: number;
    up: number;
    warning: number;
    down: number;
    unknown: number;
    trend: Array<{ ts: string; up: number }>;
    state: FreshnessState;
  };
  alerts: {
    critical: number;
    warning: number;
    info: number;
    total: number;
    sla_target: number;
    sla_state: 'Compliant' | 'Breached' | null;
    sensitivity: string;
    state: FreshnessState;
  };
  key_devices: {
    state: FreshnessState;
    items: Array<{
      id: number;
      code: string;
      name: string;
      ip_address: string;
      device_type: string;
      rtt_ms: number | null;
      status: 'up' | 'down' | 'warning' | 'unknown';
    }>;
  };
  bandwidth: {
    range: BwRange;
    interface_label: string | null;
    dl_now: number | null;
    dl_peak: number | null;
    ul_now: number | null;
    peak: { ts: string; value: number } | null;
    points: Array<{ ts: string; in_bps: number; out_bps: number }>;
    state: FreshnessState;
  };
  strip: {
    rtt_ms: number | null;
    rtt_state: FreshnessState;
    jitter_ms: number | null;
    jitter_state: FreshnessState;
    tcp_retrans_pct: number | null;
    tcp_state: FreshnessState;
    dropped_pps: number | null;
    drops_state: FreshnessState;
    threat_anomalies_24h: number | null;
    threat_state: FreshnessState;
  };
  topology_preview: {
    mesh_state: string;
    state: FreshnessState;
    nodes: Array<{ id: number; label: string; device_type: string; status: string }>;
    links: Array<{ id: number; a_device_id: number; b_device_id: number; is_redundant: boolean; status: string }>;
  };
  recent_logs: {
    state: FreshnessState;
    items: Array<{
      id: number;
      code: string;
      severity: 'critical' | 'warning' | 'info';
      event_class: string;
      hostname: string | null;
      app_name: string | null;
      message: string;
      occurred_at: string;
    }>;
  };
  platform: {
    cpu_pct: number | null;
    cpu_cores: number;
    cpu_state: FreshnessState;
    redis_used_bytes: number | null;
    redis_max_bytes: number | null;
    redis_state: FreshnessState;
  };
}

function TopologyMiniMesh({
  nodes,
  links,
}: {
  nodes: OverviewResponse['topology_preview']['nodes'];
  links: OverviewResponse['topology_preview']['links'];
}) {
  if (nodes.length === 0) {
    return <div className="noc-chart-empty" style={{ height: 152 }}>No key topology nodes configured.</div>;
  }
  const core = nodes[0];
  const sats = nodes.slice(1, 5);
  const satCoords = [
    { x: 56, y: 40 },
    { x: 244, y: 40 },
    { x: 74, y: 118 },
    { x: 226, y: 118 },
  ];
  const center = { x: 150, y: 76 };
  const posById = new Map<number, { x: number; y: number }>();
  posById.set(core.id, center);
  sats.forEach((s, i) => posById.set(s.id, satCoords[i] || { x: 150, y: 120 }));

  const edges =
    links.length > 0
      ? links
          .filter((l) => posById.has(l.a_device_id) && posById.has(l.b_device_id))
          .map((l) => ({
            id: String(l.id),
            a: posById.get(l.a_device_id)!,
            b: posById.get(l.b_device_id)!,
            down: l.status === 'down',
            dashed: l.is_redundant || true,
          }))
      : sats.map((s) => ({
          id: `star-${s.id}`,
          a: center,
          b: posById.get(s.id)!,
          down: s.status === 'down',
          dashed: true,
        }));

  const short = (lbl: string) => lbl.replace(/Core-Router-0?/i, 'CORE-R0').replace(/Edge-Switch-/i, 'SW-').replace(/Firewall-Main.*/i, 'FW-01').replace(/DB-Primary.*/i, 'DB-01').slice(0, 10);

  return (
    <svg viewBox="0 0 300 152" className="ov-topo-svg" role="img" aria-label={`Topology preview with ${nodes.length} core nodes`}>
      {edges.map((e) => (
        <line
          key={e.id}
          x1={e.a.x}
          y1={e.a.y}
          x2={e.b.x}
          y2={e.b.y}
          stroke={e.down ? 'var(--sev-critical)' : 'var(--accent)'}
          strokeOpacity={e.down ? 0.8 : 0.45}
          strokeWidth={1.3}
          strokeDasharray={e.dashed ? '4 4' : undefined}
        />
      ))}
      {sats.map((s) => {
        const p = posById.get(s.id)!;
        const down = s.status === 'down';
        return (
          <g key={s.id}>
            <circle cx={p.x} cy={p.y} r={11} fill="var(--bg-card)" stroke={down ? 'var(--sev-critical)' : 'var(--accent)'} strokeWidth={1.5} />
            <circle cx={p.x} cy={p.y} r={3.5} fill={down ? 'var(--sev-critical)' : 'var(--accent-soft)'} />
            <text x={p.x} y={p.y + 22} textAnchor="middle" fill="var(--text-muted)" fontSize="8.5" fontFamily="JetBrains Mono, monospace">
              {short(s.label)}
            </text>
          </g>
        );
      })}
      <g>
        <circle cx={center.x} cy={center.y} r={17} fill="rgba(0, 229, 255, 0.14)" stroke={core.status === 'down' ? 'var(--sev-critical)' : 'var(--accent)'} strokeWidth={2.2} />
        <circle cx={center.x} cy={center.y} r={5.5} fill={core.status === 'down' ? 'var(--sev-critical)' : 'var(--accent)'} />
        <text x={center.x} y={center.y + 29} textAnchor="middle" fill="var(--text-primary)" fontSize="9" fontWeight={600} fontFamily="JetBrains Mono, monospace">
          {short(core.label)}
        </text>
      </g>
    </svg>
  );
}

/**
 * PG-1 Network Overview — Global Operations Console (DESIGN §5, OV-01…OV-30).
 */
export default function OverviewPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [range, setRange] = useState<BwRange>('1h');
  const [pollCooldown, setPollCooldown] = useState(0);
  const [thresholdsOpen, setThresholdsOpen] = useState(false);

  const canPoll = user?.role === 'admin' || user?.role === 'operator';
  const canExport = user?.role === 'admin' || user?.role === 'operator';
  const isAdmin = user?.role === 'admin';

  useEffect(() => {
    if (pollCooldown <= 0) return;
    const t = setTimeout(() => setPollCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(t);
  }, [pollCooldown]);

  const ovQ = useQuery({
    queryKey: queryKeys.overview,
    queryFn: async () => {
      const res = await api.get<OverviewResponse>('/api/v1/overview?range=1h');
      return res.data;
    },
    refetchInterval: 10000,
  });

  const bwQ = useQuery({
    queryKey: queryKeys.overviewBandwidth(range),
    enabled: range !== '1h',
    queryFn: async () => {
      const res = await api.get<{
        points: Array<{ ts: string; in_bps: number; out_bps: number }>;
        dl_peak_bps: number | null;
        current_in_bps: number | null;
        current_out_bps: number | null;
        meta: { freshness: FreshnessState };
      }>(`/api/v1/overview/bandwidth?range=${range}`);
      return res.data;
    },
  });

  const pollMut = useMutation({
    mutationFn: async () => {
      const key = `ui-${Date.now()}`;
      const res = await api.post('/api/v1/monitoring/poll-now', {}, { headers: { 'Idempotency-Key': key } });
      return res.data as { simulated?: boolean; queued?: number; message?: string };
    },
    onSuccess: (d) => {
      setPollCooldown(5);
      qc.invalidateQueries({ queryKey: queryKeys.overview });
      pushToast(
        d.simulated ? 'DEMO mode: telemetry remains deterministic (live poll disabled).' : `Queued ${d.queued ?? 0} immediate device probes.`,
        d.simulated ? 'info' : 'success'
      );
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Poll request failed'), 'error'),
  });

  const handleSnapshot = async () => {
    try {
      const res = await api.get('/api/v1/reports/snapshot', { responseType: 'blob' });
      triggerBlobDownload(res.data as Blob, `noc-snapshot-${ovQ.data?.meta.data_mode || 'demo'}.json`);
      pushToast('Snapshot report downloaded (JSON).', 'success');
    } catch (err) {
      pushToast(apiErrorMessage(err, 'Snapshot export failed'), 'error');
    }
  };

  if (ovQ.isLoading && !ovQ.data) {
    return (
      <div className="noc-page" style={{ display: 'grid', gap: 18 }}>
        <Skeleton height={54} />
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 18 }}>
          <Skeleton height={210} />
          <Skeleton height={210} />
          <Skeleton height={210} />
          <Skeleton height={210} />
        </div>
        <Skeleton height={340} />
      </div>
    );
  }

  if (ovQ.isError && !ovQ.data) {
    return (
      <div className="noc-page">
        <div className="noc-alert-banner">
          Unable to load Network Overview: {apiErrorMessage(ovQ.error)}
          <Button variant="secondary" style={{ marginLeft: 12, height: 28 }} onClick={() => ovQ.refetch()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const d = ovQ.data!;
  const bwPoints = range === '1h' ? d.bandwidth.points : bwQ.data?.points ?? d.bandwidth.points;
  const bwDlNow = range === '1h' ? d.bandwidth.dl_now : bwQ.data?.current_in_bps ?? d.bandwidth.dl_now;
  const bwDlPeak = range === '1h' ? d.bandwidth.dl_peak : bwQ.data?.dl_peak_bps ?? d.bandwidth.dl_peak;
  const bwUlNow = range === '1h' ? d.bandwidth.ul_now : bwQ.data?.current_out_bps ?? d.bandwidth.ul_now;
  const bwState = range === '1h' ? d.bandwidth.state : bwQ.data?.meta.freshness ?? d.bandwidth.state;

  return (
    <div className="noc-page ov-page">
      {/* Header Console Strip (OV-01..OV-05) */}
      <header className="ov-header">
        <div className="ov-header__left" data-dm="OV-01">
          <span className="ov-pulse-dot" aria-hidden="true" />
          <h1 className="ov-header__title">GLOBAL OPERATIONS CONSOLE</h1>
          <span className="ov-cluster-pill noc-mono">{d.header.cluster_name}</span>
        </div>
        <div className="ov-header__right">
          <div className="ov-hdr-kpi" data-dm="OV-02">
            <span className="ov-hdr-kpi__lbl">PACKET LOSS:</span>
            <span className="ov-hdr-kpi__val noc-mono">
              {d.header.packet_loss_pct !== null ? `${d.header.packet_loss_pct.toFixed(3)}%` : '—'}
            </span>
            <DataStateChip state={d.header.packet_loss_state} asOf={d.meta.as_of} source="icmp" />
          </div>
          <div className="ov-hdr-kpi" data-dm="OV-03">
            <span className="ov-hdr-kpi__lbl">BGP PEERS:</span>
            <span className="ov-hdr-kpi__val noc-mono is-accent">
              {d.header.bgp_total !== null ? `${d.header.bgp_up}/${d.header.bgp_total} UP` : '—'}
            </span>
            <DataStateChip state={d.header.bgp_state} asOf={d.meta.as_of} source="snmp/bgp" />
          </div>
          <div className="ov-hdr-kpi" data-dm="OV-04">
            <span className="ov-hdr-kpi__lbl">UPTIME:</span>
            <span className="ov-hdr-kpi__val noc-mono">
              {d.header.availability_pct !== null ? `${d.header.availability_pct.toFixed(3)}%` : '—'}
            </span>
            <DataStateChip state={d.header.availability_state} asOf={d.meta.as_of} source="rollups" />
          </div>
          <Button
            variant="primary"
            className="ov-poll-btn"
            data-dm="OV-05"
            disabled={!canPoll || pollMut.isPending || pollCooldown > 0}
            title={!canPoll ? 'Requires Operator or Admin role' : 'Trigger immediate poll cycle'}
            onClick={() => pollMut.mutate()}
          >
            <Icon name="refresh" size={16} />
            {pollCooldown > 0 ? `POLL (${pollCooldown}s)` : 'POLL NOW'}
          </Button>
        </div>
      </header>

      {/* Main 2-column HUD grid */}
      <div className="ov-grid">
        {/* LEFT COLUMN (9/12): 3 KPI cards + Bandwidth Usage */}
        <div className="ov-col-main">
          <div className="ov-kpi-row">
            {/* NETWORK HEALTH (OV-06..08) */}
            <section className="noc-card ov-kpi-card" data-dm="OV-06">
              <div className="ov-card-top">
                <span className="noc-micro">NETWORK HEALTH</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <DataStateChip state={d.health.state} asOf={d.meta.as_of} source="network.health" />
                  <Icon name="monitor_heart" size={18} className="ov-accent-icon" />
                </div>
              </div>
              <HealthGauge value={d.health.value} />
              <div className="ov-health-foot">
                <div className="ov-health-caption" data-dm="OV-07">
                  <span
                    className="noc-dot"
                    style={{
                      background:
                        d.health.value === null
                          ? 'var(--text-muted)'
                          : d.health.value >= 95
                            ? 'var(--accent)'
                            : d.health.value >= 80
                              ? 'var(--status-amber)'
                              : 'var(--sev-critical)',
                    }}
                  />
                  <span>{d.health.label}</span>
                </div>
                {d.health.delta_1h !== null && (
                  <div
                    className="ov-health-delta noc-mono"
                    data-dm="OV-08"
                    style={{ color: d.health.delta_1h >= 0 ? 'var(--accent)' : 'var(--sev-critical)' }}
                  >
                    {d.health.delta_1h >= 0 ? `+${d.health.delta_1h.toFixed(1)}%` : `${d.health.delta_1h.toFixed(1)}%`} from last hour
                  </div>
                )}
              </div>
            </section>

            {/* MONITORED DEVICES (OV-09..11) */}
            <section className="noc-card ov-kpi-card" data-dm="OV-09">
              <div className="ov-card-top">
                <span className="noc-micro">MONITORED DEVICES</span>
                <Icon name="sensors" size={18} className="ov-muted-icon" />
              </div>
              <div className="ov-dev-mid">
                <div>
                  <div className="noc-micro" style={{ fontSize: 10 }}>ACTIVE TOTAL</div>
                  <div className="ov-big-num noc-mono">{formatCount(d.devices.total)}</div>
                </div>
                <div data-dm="OV-10">
                  <DeviceSparkbars trend={d.devices.trend} upNow={d.devices.up} downNow={d.devices.down} />
                </div>
              </div>
              <div className="ov-dev-tiles" data-dm="OV-11">
                <Link to="/devices?status=up" className="ov-dev-tile">
                  <div className="ov-dev-tile__top">
                    <span className="noc-dot" style={{ background: 'var(--accent)' }} />
                    <span>Online</span>
                  </div>
                  <div className="ov-dev-tile__val noc-mono">
                    <strong>{formatCount(d.devices.up)}</strong> <span>nodes</span>
                  </div>
                </Link>
                <Link to="/devices?status=down" className={`ov-dev-tile ${d.devices.down > 0 ? 'is-down' : ''}`}>
                  <div className="ov-dev-tile__top">
                    <span className="noc-dot" style={{ background: 'var(--sev-critical)' }} />
                    <span>Offline</span>
                  </div>
                  <div className="ov-dev-tile__val noc-mono">
                    <strong>{formatCount(d.devices.down)}</strong> <span>down</span>
                  </div>
                </Link>
              </div>
            </section>

            {/* ACTIVE ALERTS (OV-12..13 — exact PG-5 counts, I-02) */}
            <section className="noc-card ov-kpi-card" data-dm="OV-12">
              <div className="ov-card-top">
                <span className="noc-micro">ACTIVE ALERTS</span>
                <Icon name="gpp_maybe" size={18} className="ov-muted-icon" />
              </div>
              <div className="ov-alert-rows">
                <Link to="/alerts?severity=critical" className="ov-alert-row">
                  <span className="ov-alert-row__lbl" style={{ color: 'var(--sev-critical)' }}>
                    <span className="noc-dot" style={{ background: 'var(--sev-critical)' }} />
                    Critical
                  </span>
                  <span className="noc-mono ov-alert-row__cnt">{formatCount(d.alerts.critical)}</span>
                </Link>
                <Link to="/alerts?severity=warning" className="ov-alert-row">
                  <span className="ov-alert-row__lbl" style={{ color: 'var(--sev-warning)' }}>
                    <span className="noc-dot" style={{ background: 'var(--sev-warning)' }} />
                    Warning
                  </span>
                  <span className="noc-mono ov-alert-row__cnt">{formatCount(d.alerts.warning)}</span>
                </Link>
                <Link to="/alerts?severity=info" className="ov-alert-row">
                  <span className="ov-alert-row__lbl" style={{ color: 'var(--sev-info)' }}>
                    <span className="noc-dot" style={{ background: 'var(--sev-info)' }} />
                    Info
                  </span>
                  <span className="noc-mono ov-alert-row__cnt">{formatCount(d.alerts.info)}</span>
                </Link>
              </div>
              <div className="ov-sla-row" data-dm="OV-13">
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Target SLA</span>
                {d.alerts.sla_state ? (
                  <span className={`ov-sla-pill noc-mono ${d.alerts.sla_state === 'Breached' ? 'is-breach' : ''}`}>
                    {d.alerts.sla_target.toFixed(2)}% {d.alerts.sla_state}
                  </span>
                ) : (
                  <DataStateChip state="no_data" source="availability" />
                )}
              </div>
            </section>
          </div>

          {/* REAL-TIME BANDWIDTH USAGE (OV-15..OV-22) */}
          <section className="noc-card ov-bw-card" data-dm="OV-15">
            <div className="ov-bw-head">
              <div>
                <div className="ov-bw-title-row">
                  <span className="ov-sq-dot" aria-hidden="true" />
                  <h2 className="ov-card-title">Real-Time Bandwidth Usage</h2>
                  <DataStateChip state={bwState} asOf={d.meta.as_of} source="snmp/ifXTable" />
                </div>
                <div className="ov-bw-sub noc-mono">
                  {d.bandwidth.interface_label
                    ? `Ingress / Egress Throughput on ${d.bandwidth.interface_label}`
                    : 'No uplink interface configured'}
                </div>
              </div>
            </div>

            <div className="ov-bw-controls">
              <div className="ov-bw-legend noc-mono" data-dm="OV-16">
                <span>
                  <span className="noc-dot" style={{ background: 'var(--accent)', marginRight: 6 }} />
                  DL: <strong style={{ color: 'var(--accent)' }}>{formatBpsShort(bwDlNow)}</strong>
                  {bwDlPeak !== null && (
                    <span style={{ color: 'var(--text-muted)' }}> (pk {(bwDlPeak / 1e9).toFixed(1)})</span>
                  )}
                </span>
                <span className="ov-bw-legend__sep">|</span>
                <span>
                  <span className="noc-dot" style={{ background: 'var(--accent-soft)', marginRight: 6 }} />
                  UL: <strong style={{ color: 'var(--accent-soft)' }}>{formatBpsShort(bwUlNow)}</strong>
                </span>
              </div>
              <div data-dm="OV-17">
                <SegmentedControl<BwRange>
                  size="sm"
                  ariaLabel="Bandwidth time range"
                  value={range}
                  onChange={setRange}
                  options={[
                    { value: '1h', label: '1h' },
                    { value: '6h', label: '6h' },
                    { value: '24h', label: '24h' },
                    { value: '7d', label: '7d' },
                  ]}
                />
              </div>
            </div>

            <div data-dm="OV-18" style={{ marginTop: 10 }}>
              <BandwidthAreaChart
                points={bwPoints}
                peak={bwDlPeak !== null && bwPoints.length ? { ts: d.bandwidth.peak?.ts || bwPoints[0].ts, value: bwDlPeak } : null}
                range={range}
              />
            </div>

            {/* 4 mini telemetry pills (OV-19..22) */}
            <div className="ov-stat-strip">
              <div className="ov-stat-pill" data-dm="OV-19">
                <span>Mean RTT:</span>
                <strong className="noc-mono">{d.strip.rtt_ms !== null ? `${d.strip.rtt_ms.toFixed(2)} ms` : '—'}</strong>
                <DataStateChip state={d.strip.rtt_state} source="icmp" />
              </div>
              <div className="ov-stat-pill" data-dm="OV-20">
                <span>Jitter:</span>
                <strong className="noc-mono" style={{ color: 'var(--accent)' }}>
                  {d.strip.jitter_ms !== null ? `${d.strip.jitter_ms.toFixed(2)} ms` : '—'}
                </strong>
                <DataStateChip state={d.strip.jitter_state} source="icmp" />
              </div>
              <div className="ov-stat-pill" data-dm="OV-21">
                <span>TCP Retrans:</span>
                <strong className="noc-mono">
                  {d.strip.tcp_retrans_pct !== null ? `${d.strip.tcp_retrans_pct.toFixed(2)}%` : '—'}
                </strong>
                <DataStateChip state={d.strip.tcp_state} source="snmp/tcp" />
              </div>
              <div className="ov-stat-pill" data-dm="OV-22">
                <span>Dropped Pkts:</span>
                <strong className="noc-mono">
                  {d.strip.dropped_pps !== null ? `${Math.round(d.strip.dropped_pps)} /s` : '—'}
                </strong>
                <DataStateChip state={d.strip.drops_state} source="snmp/ifTable" />
              </div>
            </div>
          </section>
        </div>

        {/* RIGHT COLUMN (3/12): Key Devices, Topology Preview, Live Event Log */}
        <div className="ov-col-side">
          {/* KEY DEVICES STATUS (OV-14) */}
          <section className="noc-card ov-side-card" data-dm="OV-14">
            <div className="ov-card-top">
              <div className="ov-icon-title">
                <Icon name="dns" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title ov-card-title--sm">Key Devices Status</h2>
              </div>
              <span className="noc-mono" style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 600 }}>
                {d.key_devices.items.length} CORE
              </span>
            </div>
            {d.key_devices.items.length === 0 ? (
              <div className="ov-empty-row">
                <DataStateChip state="not_configured" reason="No devices flagged as key_device" />
              </div>
            ) : (
              <div className="ov-key-list">
                {d.key_devices.items.slice(0, 4).map((kd) => (
                  <button
                    key={kd.id}
                    type="button"
                    className="ov-key-row"
                    onClick={() => navigate(`/devices?device=${kd.id}`)}
                  >
                    <div className="ov-key-row__meta">
                      <div className="ov-key-row__name">{kd.name}</div>
                      <div className="ov-key-row__ip noc-mono">{kd.ip_address}</div>
                    </div>
                    <div className="ov-key-row__right">
                      <span className="ov-key-row__rtt noc-mono">
                        {kd.status === 'down' ? '—' : formatLatencyMs(kd.rtt_ms).replace(' ms', 'ms')}
                      </span>
                      <StatusPill status={kd.status} />
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* TOPOLOGY PREVIEW (OV-23) */}
          <section className="noc-card ov-side-card" data-dm="OV-23">
            <div className="ov-card-top">
              <div className="ov-icon-title">
                <Icon name="hub" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title ov-card-title--sm">Topology Preview</h2>
              </div>
              <span className={`ov-mesh-pill noc-mono ${d.topology_preview.mesh_state === 'DEGRADED MESH' ? 'is-bad' : ''}`}>
                {d.topology_preview.mesh_state}
              </span>
            </div>
            <div className="ov-topo-box">
              <TopologyMiniMesh nodes={d.topology_preview.nodes} links={d.topology_preview.links} />
              <Link to="/topology" className="ov-topo-cta">
                View Full Map <Icon name="arrow_forward" size={14} />
              </Link>
            </div>
          </section>

          {/* LIVE EVENT LOG (OV-24..25) */}
          <section className="noc-card ov-side-card ov-log-card" data-dm="OV-24">
            <div className="ov-card-top">
              <div className="ov-icon-title">
                <Icon name="terminal" size={17} className="ov-accent-icon" />
                <h2 className="ov-card-title ov-card-title--sm">Live Event Log</h2>
              </div>
              <span className="noc-mono ov-streaming-lbl">
                <span className="noc-dot" style={{ background: 'var(--accent)' }} /> STREAMING
              </span>
            </div>
            <div className="ov-log-list" aria-live="polite">
              {d.recent_logs.items.length === 0 ? (
                <div className="ov-empty-row">
                  <DataStateChip state="no_data" source="EventLogs" />
                </div>
              ) : (
                d.recent_logs.items.slice(0, 4).map((ev) => (
                  <Link key={ev.id} to={`/logs?selected=${ev.id}`} className="ov-log-item">
                    <div className="ov-log-item__top">
                      <span className="ov-log-item__title">
                        <span
                          className="noc-dot"
                          style={{
                            background:
                              ev.severity === 'critical'
                                ? 'var(--sev-critical)'
                                : ev.severity === 'warning'
                                  ? 'var(--accent)'
                                  : 'var(--sev-info)',
                          }}
                        />
                        <span>{ev.event_class.toUpperCase()} · {ev.hostname || ev.app_name || ev.code}</span>
                      </span>
                      <span className="noc-mono ov-log-item__ts">{formatTimeShort(ev.occurred_at)}</span>
                    </div>
                    <div className="ov-log-item__msg">{ev.message}</div>
                  </Link>
                ))
              )}
            </div>
            <div className="ov-log-foot">
              <span className="noc-micro" style={{ fontSize: 10 }}>AUTO-SCROLL ENABLED</span>
              <Link to="/logs" className="ov-log-link noc-mono" data-dm="OV-25">
                Inspect All Logs <Icon name="open_in_new" size={13} />
              </Link>
            </div>
          </section>
        </div>
      </div>

      {/* Bottom Platform Strip (OV-26..OV-30) */}
      <footer className="ov-bottom-bar">
        <div className="ov-bottom-items">
          <div className="ov-bottom-item" data-dm="OV-26">
            <Icon name="verified_user" size={18} className="ov-accent-icon" />
            <div>
              <div className="ov-bottom-item__lbl">Edge Threat Filter</div>
              <div className="ov-bottom-item__val noc-mono">
                {d.strip.threat_anomalies_24h !== null ? (
                  <span style={{ color: 'var(--accent)' }}>
                    {formatCount(d.strip.threat_anomalies_24h)} Anomalies Detected (Last 24h)
                  </span>
                ) : (
                  <DataStateChip state={d.strip.threat_state} reason="No security event source configured (OQ-08)" />
                )}
              </div>
            </div>
          </div>
          <div className="ov-bottom-item" data-dm="OV-27">
            <Icon name="memory" size={18} className="ov-muted-icon" />
            <div>
              <div className="ov-bottom-item__lbl">Control Plane CPU</div>
              <div className="ov-bottom-item__val noc-mono">
                {d.platform.cpu_pct !== null
                  ? `Avg ${d.platform.cpu_pct.toFixed(1)}% across ${d.platform.cpu_cores} cores`
                  : '—'}
              </div>
            </div>
          </div>
          <div className="ov-bottom-item" data-dm="OV-28">
            <Icon name="storage" size={18} className="ov-muted-icon" />
            <div>
              <div className="ov-bottom-item__lbl">Telemetry Buffer</div>
              <div className="ov-bottom-item__val noc-mono">
                {d.platform.redis_used_bytes !== null
                  ? `${formatBytes(d.platform.redis_used_bytes)} / ${formatBytes(d.platform.redis_max_bytes)} In-Memory`
                  : '—'}
              </div>
            </div>
          </div>
        </div>
        <div className="ov-bottom-actions">
          <Button
            variant="secondary"
            data-dm="OV-29"
            disabled={!canExport}
            title={!canExport ? 'Requires Operator or Admin role' : 'Download Overview JSON snapshot'}
            onClick={handleSnapshot}
          >
            <Icon name="download" size={15} /> Snapshot Report
          </Button>
          <Button variant="secondary" data-dm="OV-30" onClick={() => setThresholdsOpen(true)}>
            <Icon name="tune" size={15} /> Thresholds
          </Button>
        </div>
      </footer>

      <ThresholdsDrawer
        open={thresholdsOpen}
        onClose={() => setThresholdsOpen(false)}
        isAdmin={isAdmin}
        sensitivity={d.alerts.sensitivity}
      />
    </div>
  );
}
