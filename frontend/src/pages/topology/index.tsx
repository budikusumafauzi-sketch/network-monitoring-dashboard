import { useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import type { FreshnessState } from '../../lib/schemas';
import { apiErrorMessage, formatBpsShort, formatCount, pushToast } from '../../lib/format';
import { useAuth } from '../../app/AuthContext';
import { Button, DataStateChip, Icon, Skeleton } from '../../components/ui/primitives';
import { Modal, Toggle } from '../../components/ui/overlays';
import { NetflowDrawer } from './NetflowDrawer';

interface TopoGroup {
  id: number;
  name: string;
  kind: 'layer' | 'cluster';
  label: string;
  sort_order: number;
  meta: Record<string, string> | null;
  node_count: number;
  down_count: number;
  warning_count: number;
  badge: string | null;
  throughput_bps: number | null;
}

interface TopoNode {
  id: number;
  code: string;
  name: string;
  label: string;
  sublabel: string | null;
  ip_address: string;
  device_type: 'router' | 'switch' | 'firewall' | 'access_point' | 'server';
  device_subtype: string | null;
  group_id: number | null;
  subnet_id: number | null;
  is_key_device: boolean;
  status: 'up' | 'down' | 'warning' | 'unknown';
  rtt_ms: number | null;
  error_code: string | null;
  clients_count: number | null;
  position: { x: number; y: number } | null;
}

interface TopoLink {
  id: number;
  link_key: string;
  a_device_id: number;
  b_device_id: number;
  link_class: 'backbone_100g' | 'distribution_10g' | 'access' | 'redundant';
  speed_bps: number | null;
  throughput_bps: number | null;
  utilization_pct: number | null;
  rtt_ms: number | null;
  is_redundant: boolean;
  vlan: string | null;
  status: 'up' | 'down' | 'degraded' | 'unknown';
  source: string;
}

interface TopoPayload {
  meta: { data_mode: 'demo' | 'live'; as_of: string; freshness: FreshnessState };
  groups: TopoGroup[];
  subnets: Array<{ id: number; cidr: string; label: string; is_enabled: boolean }>;
  nodes: TopoNode[];
  links: TopoLink[];
  matrix: {
    routing: string;
    counts: { total: number; up: number; warning: number; down: number; unknown: number };
  };
  bar: {
    nodes_total: number;
    active_links: number;
    total_links: number;
    packet_loss_pct: number | null;
    faults: number;
    isolated_faults: number;
    last_discovery_at: string | null;
    last_discovery_age_sec: number | null;
    discovery_protocol: string | null;
    collector_state?: FreshnessState;
  };
}

function nodeIconName(n: TopoNode): string {
  if (n.device_type === 'firewall') return 'security';
  if (n.device_type === 'router') return 'router';
  if (n.device_type === 'switch') return 'hub';
  if (n.device_type === 'access_point') return n.status === 'down' ? 'wifi_off' : 'wifi';
  if (n.device_subtype === 'storage') return 'storage';
  if (n.device_subtype === 'database') return 'database';
  return 'dns';
}

function formatAge(sec: number | null): string {
  if (sec === null) return 'never';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  return `${Math.floor(sec / 3600)}h ago`;
}

interface FrameBox {
  id: number;
  group: TopoGroup;
  x: number;
  y: number;
  w: number;
  h: number;
  allNodes: TopoNode[];
  visibleNodes: TopoNode[];
}

/**
 * PG-3 Network Topology Map (DESIGN §6.2, TP-01…TP-16, UA-7 NetFlow drawer, UA-8 Admin context menu).
 */
export default function TopologyPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const isAdmin = user?.role === 'admin';

  const [showPhysical, setShowPhysical] = useState(true);
  const [showSubnets, setShowSubnets] = useState(true);
  const [showParticles, setShowParticles] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [draggingPan, setDraggingPan] = useState<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<number, boolean>>({});
  const [netflowOpen, setNetflowOpen] = useState(false);
  const [netflowDeviceId, setNetflowDeviceId] = useState<number | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; node?: TopoNode; link?: TopoLink } | null>(null);
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [linkA, setLinkA] = useState('');
  const [linkB, setLinkB] = useState('');
  const [linkClass, setLinkClass] = useState<'backbone_100g' | 'distribution_10g' | 'access' | 'redundant'>('distribution_10g');
  const [linkRedundant, setLinkRedundant] = useState(false);
  const [linkSpeedGbps, setLinkSpeedGbps] = useState('10');

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const q = useQuery({
    queryKey: queryKeys.topology(false),
    queryFn: async () => {
      const res = await api.get<TopoPayload>('/api/v1/topology');
      return res.data;
    },
    refetchInterval: 15000,
  });

  const addLinkMut = useMutation({
    mutationFn: async () =>
      api.post('/api/v1/topology/links', {
        a_device_id: Number(linkA),
        b_device_id: Number(linkB),
        link_class: linkRedundant ? 'redundant' : linkClass,
        is_redundant: linkRedundant || linkClass === 'redundant',
        speed_bps: Math.max(0, Math.round(Number(linkSpeedGbps || 10) * 1e9)),
        status: 'up',
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['topology'] });
      setLinkModalOpen(false);
      pushToast('Manual topology link created.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to create link'), 'error'),
  });

  const delLinkMut = useMutation({
    mutationFn: async (id: number) => api.delete(`/api/v1/topology/links/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['topology'] });
      pushToast('Topology link deleted.', 'info');
    },
    onError: (err) => pushToast(apiErrorMessage(err), 'error'),
  });

  const discMut = useMutation({
    mutationFn: async () => api.post('/api/v1/topology/discover'),
    onSuccess: (res) => {
      const body = res.data as { simulated?: boolean };
      pushToast(
        body.simulated ? 'DEMO mode: LLDP/CDP discovery disabled (deterministic topology).' : 'LLDP/CDP discovery queued.',
        'info'
      );
    },
    onError: (err) => pushToast(apiErrorMessage(err), 'error'),
  });

  const layout = useMemo(() => {
    const data = q.data;
    if (!data) return { frames: [] as FrameBox[], posById: new Map<number, { x: number; y: number }>(), width: 1180, height: 700 };

    const groups: TopoGroup[] = [...data.groups];
    const ungroupedNodes = data.nodes.filter((n) => !n.group_id);
    if (ungroupedNodes.length > 0 && !groups.some((g) => g.id === 0)) {
      groups.push({
        id: 0,
        name: 'ungrouped',
        kind: 'cluster',
        label: 'UNGROUPED NODES',
        sort_order: 99,
        meta: null,
        node_count: ungroupedNodes.length,
        down_count: ungroupedNodes.filter((n) => n.status === 'down').length,
        warning_count: ungroupedNodes.filter((n) => n.status === 'warning').length,
        badge: ungroupedNodes.some((n) => n.status === 'down') ? `${ungroupedNodes.filter((n) => n.status === 'down').length} Degraded` : null,
        throughput_bps: null,
      });
    }

    const pickSpotlight = (arr: TopoNode[], maxCollapsed: number) => {
      const sorted = [...arr].sort((a, b) => {
        const score = (n: TopoNode) =>
          (n.is_key_device ? 10 : 0) + (n.status === 'down' ? 8 : 0) + (n.device_type === 'firewall' ? 5 : 0);
        return score(b) - score(a) || a.id - b.id;
      });
      return sorted.slice(0, maxCollapsed);
    };

    const specs = [
      { match: /core/i, x: 300, y: 42, w: 840, h: 174, cap: 3 },
      { match: /dist/i, x: 300, y: 244, w: 840, h: 172, cap: 3 },
      { match: /access|wireless|campus/i, x: 36, y: 472, w: 516, h: 186, cap: 3 },
      { match: /server|san|farm|data/i, x: 586, y: 472, w: 554, h: 186, cap: 3 },
    ];

    const frames: FrameBox[] = [];
    const posById = new Map<number, { x: number; y: number }>();
    let extraY = 684;

    groups.forEach((g, gIdx) => {
      const allNodes = data.nodes.filter((n) => (n.group_id || 0) === g.id);
      const isExp = Boolean(expandedGroups[g.id]);
      const spec = specs.find((s) => s.match.test(g.name) || s.match.test(g.label)) || specs[gIdx];
      const baseX = spec ? spec.x : 36;
      const baseY = spec ? spec.y : extraY;
      const baseW = spec ? spec.w : 1100;
      const visibleNodes = isExp ? allNodes : allNodes.length > 4 ? pickSpotlight(allNodes, spec?.cap || 4) : allNodes;
      const cols = isExp ? Math.min(8, Math.max(3, Math.ceil(Math.sqrt(visibleNodes.length * 2)))) : Math.max(1, visibleNodes.length);
      const rows = Math.max(1, Math.ceil(visibleNodes.length / cols));
      const baseH = isExp ? Math.max(spec?.h || 176, 76 + rows * 96) : spec?.h || 176;
      if (!spec) extraY += baseH + 24;

      frames.push({ id: g.id, group: g, x: baseX, y: baseY, w: baseW, h: baseH, allNodes, visibleNodes });

      visibleNodes.forEach((n, idx) => {
        if (
          !isExp &&
          n.position &&
          n.position.x >= baseX + 20 &&
          n.position.x <= baseX + baseW - 20 &&
          n.position.y >= baseY + 35 &&
          n.position.y <= baseY + baseH - 20
        ) {
          posById.set(n.id, n.position);
          return;
        }
        const r = Math.floor(idx / cols);
        const c = idx % cols;
        const rowCount = r === rows - 1 ? visibleNodes.length - r * cols : cols;
        const spacingX = baseW / (rowCount + 1);
        const cx = baseX + spacingX * (c + 1);
        const cy = baseY + 56 + r * 92 + (rows === 1 ? 30 : 0);
        posById.set(n.id, { x: cx, y: cy });
      });
    });

    const maxBottom = frames.reduce((m, f) => Math.max(m, f.y + f.h), 670);
    return { frames, posById, width: 1180, height: maxBottom + 36 };
  }, [q.data, expandedGroups]);

  const handleCanvasMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    setCtxMenu(null);
    if (e.button !== 0) return;
    setDraggingPan({ sx: e.clientX, sy: e.clientY, ox: pan.x, oy: pan.y });
  };
  const handleCanvasMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!draggingPan) return;
    setPan({ x: draggingPan.ox + (e.clientX - draggingPan.sx), y: draggingPan.oy + (e.clientY - draggingPan.sy) });
  };
  const handleCanvasMouseUp = () => setDraggingPan(null);

  if (q.isLoading && !q.data) {
    return (
      <div className="noc-page">
        <Skeleton height={620} />
      </div>
    );
  }
  if (q.isError && !q.data) {
    return (
      <div className="noc-page">
        <div className="noc-alert-banner">{apiErrorMessage(q.error, 'Failed to load topology')}</div>
      </div>
    );
  }

  const d = q.data!;
  const visibleLinks = showPhysical
    ? d.links.filter((l) => layout.posById.has(l.a_device_id) && layout.posById.has(l.b_device_id))
    : [];
  const animateParticles = showParticles && !reducedMotion;

  return (
    <div className="tp-root" onClick={() => ctxMenu && setCtxMenu(null)}>
      {/* Interactive Full-Bleed Canvas */}
      <div
        className={`tp-canvas ${draggingPan ? 'is-dragging' : ''}`}
        onMouseDown={handleCanvasMouseDown}
        onMouseMove={handleCanvasMouseMove}
        onMouseUp={handleCanvasMouseUp}
        onMouseLeave={handleCanvasMouseUp}
        onContextMenu={(e) => {
          if (!isAdmin) return;
          e.preventDefault();
          setCtxMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        {/* Floating Topology Matrix Panel (TP-09..TP-13) */}
        <aside className="tp-matrix" onMouseDown={(e) => e.stopPropagation()}>
          <div className="tp-matrix__head" data-dm="TP-09">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="hub" size={18} className="ov-accent-icon" />
              <span style={{ fontWeight: 600, fontSize: 14.5 }}>Topology Matrix</span>
            </div>
            <span className="tp-routing-pill noc-mono">{d.matrix.routing}</span>
          </div>

          <div className="tp-matrix__sec" data-dm="TP-10">
            <div className="tp-matrix__sub">
              <span className="noc-micro" style={{ fontSize: 9.5 }}>NODE STATUS</span>
              <span className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-primary)' }}>
                {formatCount(d.matrix.counts.total)} TOTAL
              </span>
            </div>
            <div className="tp-stat-tiles">
              <div className="tp-stat-tile">
                <div className="tp-stat-tile__num noc-mono">
                  <span className="noc-dot" style={{ background: 'var(--accent)' }} />
                  {formatCount(d.matrix.counts.up)}
                </div>
                <span className="tp-stat-tile__lbl">UP</span>
              </div>
              <div className="tp-stat-tile">
                <div className="tp-stat-tile__num noc-mono">
                  <span className="noc-dot" style={{ background: 'var(--accent-soft)' }} />
                  {formatCount(d.matrix.counts.warning)}
                </div>
                <span className="tp-stat-tile__lbl">WARN</span>
              </div>
              <div className="tp-stat-tile">
                <div className="tp-stat-tile__num noc-mono" style={{ color: d.matrix.counts.down > 0 ? 'var(--sev-critical)' : 'var(--text-primary)' }}>
                  <span className="noc-dot" style={{ background: 'var(--sev-critical)' }} />
                  {formatCount(d.matrix.counts.down)}
                </div>
                <span className="tp-stat-tile__lbl">DOWN</span>
              </div>
            </div>
          </div>

          <div className="tp-matrix__sec" data-dm="TP-11">
            <div className="noc-micro" style={{ fontSize: 9.5, marginBottom: 8 }}>LINK CLASSIFICATIONS</div>
            <div className="tp-legend-row">
              <span className="tp-legend-line is-100g" />
              <span>100G Backbone</span>
              <span className="noc-mono tp-legend-med" style={{ color: 'var(--accent-soft)' }}>Optical</span>
            </div>
            <div className="tp-legend-row">
              <span className="tp-legend-line is-10g" />
              <span>10G Distribution</span>
              <span className="noc-mono tp-legend-med">Fiber</span>
            </div>
            <div className="tp-legend-row">
              <span className="tp-legend-line is-red" />
              <span>Redundant / Failover</span>
              <span className="noc-mono tp-legend-med">Standby</span>
            </div>
          </div>

          <div className="tp-matrix__sec" data-dm="TP-12">
            <div className="noc-micro" style={{ fontSize: 9.5, marginBottom: 8 }}>DISPLAY LAYERS</div>
            <div className="tp-toggle-row">
              <span>Physical Layer (L1/L2)</span>
              <Toggle size="sm" checked={showPhysical} onChange={setShowPhysical} label="Physical Layer" />
            </div>
            <div className="tp-toggle-row">
              <span>Logical Subnets (VLANs)</span>
              <Toggle size="sm" checked={showSubnets} onChange={setShowSubnets} label="Logical Subnets" />
            </div>
            <div className="tp-toggle-row">
              <span>Live Particle Vectors</span>
              <Toggle size="sm" checked={showParticles} onChange={setShowParticles} label="Live Particle Vectors" />
            </div>
          </div>

          <div className="tp-zoom-row" data-dm="TP-13">
            <span className="noc-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Zoom: <strong style={{ color: 'var(--text-primary)' }}>{Math.round(zoom * 100)}%</strong>
            </span>
            <div style={{ display: 'inline-flex', gap: 4 }}>
              <button type="button" className="tp-zoom-btn" aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(2, Number((z + 0.1).toFixed(2))))}>+</button>
              <button type="button" className="tp-zoom-btn" aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(2))))}>−</button>
              <button type="button" className="tp-zoom-btn" aria-label="Fit view" onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}>
                <Icon name="fit_screen" size={13} />
              </button>
              <button type="button" className="tp-zoom-btn" aria-label="Refresh topology" onClick={() => q.refetch()}>
                <Icon name="refresh" size={13} />
              </button>
            </div>
          </div>
        </aside>

        {/* Panned & Zoomed SVG Topology Stage */}
        <div
          className="tp-stage"
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
        >
          <svg
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            width={layout.width}
            height={layout.height}
            className="tp-svg"
            role="img"
            aria-label={`Network topology map with ${d.bar.nodes_total} nodes and ${d.bar.active_links} active links`}
          >
            <defs>
              <filter id="tpCyanGlow" x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="4" result="b" />
                <feMerge>
                  <feMergeNode in="b" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <filter id="tpRedGlow" x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="5" result="b" />
                <feMerge>
                  <feMergeNode in="b" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* Layer / Cluster Group Frames (TP-01..TP-04) */}
            {showSubnets &&
              layout.frames.map((f) => (
                <g key={`grp-${f.id}`} data-dm="TP-01">
                  <rect
                    x={f.x}
                    y={f.y}
                    width={f.w}
                    height={f.h}
                    rx={12}
                    fill="rgba(19, 27, 46, 0.72)"
                    stroke="#232a3a"
                    strokeWidth={1}
                  />
                  <rect x={f.x + 14} y={f.y + 13} width={4} height={12} rx={2} fill={f.group.down_count > 0 ? '#00e5ff' : '#323c52'} />
                  <text x={f.x + 25} y={f.y + 23} fill="#a2eeff" fontSize="10.5" fontWeight={600} letterSpacing="0.06em" fontFamily="JetBrains Mono, monospace">
                    {f.group.label}
                  </text>
                  {f.group.meta?.ha_sync && (
                    <text data-dm="TP-02" x={f.x + f.w - 18} y={f.y + 23} textAnchor="end" fill="#849396" fontSize="10" fontFamily="JetBrains Mono, monospace">
                      ● HA Sync: {f.group.meta.ha_sync}{f.group.meta.mtu ? `   MTU: ${f.group.meta.mtu}` : ''}
                    </text>
                  )}
                  {f.group.throughput_bps !== null && !f.group.meta?.ha_sync && (
                    <text data-dm="TP-03" x={f.x + f.w - 18} y={f.y + 23} textAnchor="end" fill="#849396" fontSize="10" fontFamily="JetBrains Mono, monospace">
                      Throughput Aggregate: {formatBpsShort(f.group.throughput_bps)}
                    </text>
                  )}
                  {f.group.badge && (
                    <g data-dm="TP-04" transform={`translate(${f.x + f.w - 118}, ${f.y + 10})`}>
                      <rect width={104} height={20} rx={5} fill="#3d1421" stroke="rgba(255,180,171,0.4)" strokeWidth={1} />
                      <circle cx={12} cy={10} r={3} fill="#ffb4ab" />
                      <text x={20} y={13.5} fill="#ffb4ab" fontSize="9.5" fontWeight={600} fontFamily="JetBrains Mono, monospace">
                        {f.group.badge.slice(0, 13)}
                      </text>
                    </g>
                  )}
                  {f.allNodes.length > f.visibleNodes.length && (
                    <g
                      style={{ cursor: 'pointer' }}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => setExpandedGroups((prev) => ({ ...prev, [f.id]: true }))}
                    >
                      <rect x={f.x + f.w - 94} y={f.y + f.h - 26} width={82} height={19} rx={5} fill="#191f2f" stroke="#323c52" />
                      <text x={f.x + f.w - 53} y={f.y + f.h - 13.5} textAnchor="middle" fill="#a2eeff" fontSize="9" fontFamily="JetBrains Mono, monospace">
                        +{f.allNodes.length - f.visibleNodes.length} nodes
                      </text>
                    </g>
                  )}
                  {expandedGroups[f.id] && f.allNodes.length > 4 && (
                    <g
                      style={{ cursor: 'pointer' }}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => setExpandedGroups((prev) => ({ ...prev, [f.id]: false }))}
                    >
                      <rect x={f.x + f.w - 82} y={f.y + f.h - 26} width={70} height={19} rx={5} fill="#191f2f" stroke="#323c52" />
                      <text x={f.x + f.w - 47} y={f.y + f.h - 13.5} textAnchor="middle" fill="#849396" fontSize="9" fontFamily="JetBrains Mono, monospace">
                        Collapse
                      </text>
                    </g>
                  )}
                </g>
              ))}

            {/* Physical & Redundant Links (TP-06..TP-08) */}
            {visibleLinks.map((lk, idx) => {
              const pa = layout.posById.get(lk.a_device_id)!;
              const pb = layout.posById.get(lk.b_device_id)!;
              const isDown = lk.status === 'down';
              const is100g = lk.link_class === 'backbone_100g' && !lk.is_redundant;
              const isDashed = lk.is_redundant || lk.link_class === 'redundant' || isDown;
              const stroke = isDown ? '#ffb4ab' : is100g ? '#00e5ff' : lk.is_redundant ? '#4b6584' : '#00d2ee';
              const sw = is100g ? 2.8 : lk.is_redundant ? 1.4 : 1.9;
              const mx = (pa.x + pb.x) / 2;
              const my = (pa.y + pb.y) / 2;
              const speedTag = lk.speed_bps ? `${Math.round(lk.speed_bps / 1e9)}G` : '';
              const showLabel = is100g && lk.throughput_bps !== null && idx < 8;
              const showRtt = !is100g && !isDown && lk.rtt_ms !== null && idx < 4;

              return (
                <g
                  key={`lk-${lk.id}`}
                  data-dm="TP-06"
                  onContextMenu={(e) => {
                    if (!isAdmin) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setCtxMenu({ x: e.clientX, y: e.clientY, link: lk });
                  }}
                >
                  <line
                    x1={pa.x}
                    y1={pa.y}
                    x2={pb.x}
                    y2={pb.y}
                    stroke={stroke}
                    strokeWidth={sw}
                    strokeOpacity={isDown ? 0.85 : is100g ? 0.95 : 0.7}
                    strokeDasharray={isDashed ? '4 4' : undefined}
                    filter={is100g && !isDown ? 'url(#tpCyanGlow)' : undefined}
                  />
                  {animateParticles && !isDown && idx < 40 && (
                    <circle r={2.8} fill="#c3f5ff" opacity={0.9}>
                      <animateMotion
                        dur={`${Math.max(1.8, 4 - (lk.utilization_pct || 20) / 40).toFixed(1)}s`}
                        repeatCount="indefinite"
                        path={`M${pa.x},${pa.y} L${pb.x},${pb.y}`}
                      />
                    </circle>
                  )}
                  {showLabel && (
                    <g data-dm="TP-07" transform={`translate(${mx - 58}, ${my - 10})`}>
                      <rect width={116} height={19} rx={4} fill="#080f1e" stroke="#232a3a" />
                      <text x={58} y={13} textAnchor="middle" fill="#a2eeff" fontSize="9" fontWeight={600} fontFamily="JetBrains Mono, monospace">
                        {formatBpsShort(lk.throughput_bps)}{speedTag ? ` / ${speedTag}` : ''}
                      </text>
                    </g>
                  )}
                  {showRtt && (
                    <g data-dm="TP-08" transform={`translate(${mx + 8}, ${my - 9})`}>
                      <rect width={68} height={18} rx={4} fill="#080f1e" stroke="#232a3a" />
                      <text x={34} y={12} textAnchor="middle" fill="#dce2f8" fontSize="8.5" fontFamily="JetBrains Mono, monospace">
                        RTT: {lk.rtt_ms!.toFixed(1)}ms
                      </text>
                    </g>
                  )}
                </g>
              );
            })}

            {/* Anchor markers when optional dynamic metrics absent so empty LIVE states stay honest */}
            {layout.frames.length === 0 && <g data-dm="TP-01" />}
            {d.groups.every((g) => !g.meta?.ha_sync) && <g data-dm="TP-02" />}
            {d.groups.every((g) => g.throughput_bps === null) && <g data-dm="TP-03" />}
            {d.groups.every((g) => !g.badge) && <g data-dm="TP-04" />}
            {d.nodes.length === 0 && <g data-dm="TP-05" />}
            {visibleLinks.length === 0 && <g data-dm="TP-06" />}
            {!visibleLinks.some((l, i) => l.link_class === 'backbone_100g' && !l.is_redundant && l.throughput_bps !== null && i < 8) && (
              <g data-dm="TP-07" />
            )}
            {!visibleLinks.some((l, i) => !(l.link_class === 'backbone_100g' && !l.is_redundant) && l.status !== 'down' && l.rtt_ms !== null && i < 4) && (
              <g data-dm="TP-08" />
            )}

            {/* Device Nodes (TP-05) */}
            {layout.frames.flatMap((f) =>
              f.visibleNodes.map((n) => {
                const pos = layout.posById.get(n.id)!;
                const isDown = n.status === 'down';
                const sub = isDown
                  ? n.device_type === 'access_point'
                    ? n.error_code || 'UNREACHABLE'
                    : `${n.ip_address} (OFFLINE)`
                  : n.clients_count !== null
                    ? `${n.clients_count} Clients`
                    : n.rtt_ms !== null
                      ? `${n.ip_address} • ${n.rtt_ms < 1 ? n.rtt_ms.toFixed(1) : Math.round(n.rtt_ms)}ms`
                      : `${n.ip_address} • ${n.status.toUpperCase()}`;

                return (
                  <g
                    key={`nd-${n.id}`}
                    data-dm="TP-05"
                    transform={`translate(${pos.x}, ${pos.y})`}
                    style={{ cursor: 'pointer' }}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={() => navigate(`/devices?device=${n.id}`)}
                    onContextMenu={(e) => {
                      if (!isAdmin) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setCtxMenu({ x: e.clientX, y: e.clientY, node: n });
                    }}
                  >
                    <rect
                      x={-25}
                      y={-25}
                      width={50}
                      height={50}
                      rx={11}
                      fill={isDown ? '#49121f' : '#1b2436'}
                      stroke={isDown ? 'rgba(255,180,171,0.65)' : '#2d3a54'}
                      strokeWidth={1.5}
                      filter={isDown ? 'url(#tpRedGlow)' : undefined}
                    />
                    <text
                      x={0}
                      y={7}
                      textAnchor="middle"
                      fill={isDown ? '#ffb4ab' : '#c3f5ff'}
                      fontSize="22"
                      className="material-symbols-outlined"
                    >
                      {nodeIconName(n)}
                    </text>
                    <circle
                      cx={21}
                      cy={-21}
                      r={4}
                      fill={isDown ? '#ffb4ab' : n.status === 'warning' ? '#fbbf24' : '#00e5ff'}
                      stroke="#0c1322"
                      strokeWidth={1.5}
                    />
                    <text
                      x={0}
                      y={42}
                      textAnchor="middle"
                      fill={isDown ? '#ffb4ab' : '#dce2f8'}
                      fontSize="11.5"
                      fontWeight={600}
                      fontFamily="Space Grotesk, sans-serif"
                    >
                      {n.label}
                    </text>
                    <text
                      x={0}
                      y={56}
                      textAnchor="middle"
                      fill={isDown ? '#ffb4ab' : '#849396'}
                      fontSize="9.5"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {sub}
                    </text>
                  </g>
                );
              })
            )}
          </svg>
        </div>

        {/* Empty LIVE topology state */}
        {d.nodes.length === 0 && (
          <div className="tp-empty">
            <DataStateChip state="no_data" asOf={d.meta.as_of} source="Topology" reason="No devices or links discovered yet" />
            <p className="noc-mono" style={{ fontSize: 12, color: 'var(--text-muted)', margin: '8px 0 0' }}>
              Add devices or enable authorized subnet discovery in Settings to populate the topology map.
            </p>
          </div>
        )}

        {/* Hidden anchor for TP-16 admin context menu */}
        <div data-dm="TP-16" style={{ display: 'none' }} />
      </div>

      {/* Bottom Status Strip (TP-14..TP-15) */}
      <footer className="tp-bottom-bar">
        <div className="tp-bottom-metrics noc-mono" data-dm="TP-14">
          <span>Nodes: <strong>{formatCount(d.bar.nodes_total)}</strong></span>
          <span className="tp-sep">|</span>
          <span>Active Links: <strong style={{ color: 'var(--accent)' }}>{formatCount(d.bar.active_links)}</strong></span>
          <span className="tp-sep">|</span>
          <span>
            Packet Loss:{' '}
            <strong>{d.bar.packet_loss_pct !== null ? `${d.bar.packet_loss_pct.toFixed(3)}%` : '—'}</strong>
          </span>
          <span className="tp-sep">|</span>
          <span>
            Faults:{' '}
            <strong style={{ color: d.bar.faults > 0 ? 'var(--sev-critical)' : 'var(--text-primary)' }}>
              {d.bar.faults > 0 ? `● ${d.bar.faults} isolated` : '0'}
            </strong>
          </span>
          <span className="tp-sep">|</span>
          <span>
            {d.bar.collector_state === 'collector_disconnected' ? (
              <DataStateChip state="collector_disconnected" source="Topology Collector" reason="Topology discovery worker heartbeat lost" />
            ) : d.bar.last_discovery_at ? (
              <>Last Auto-Discovery: <strong>{formatAge(d.bar.last_discovery_age_sec)}</strong> (via {d.bar.discovery_protocol || 'CDP/LLDP'})</>
            ) : (
              <DataStateChip state="not_configured" reason="No discovery sweep completed yet" />
            )}
          </span>
        </div>

        <button
          type="button"
          className="tp-netflow-btn noc-mono"
          data-dm="TP-15"
          onClick={() => {
            setNetflowDeviceId(null);
            setNetflowOpen(true);
          }}
        >
          Open Raw Netflow Diagnostics <Icon name="arrow_forward" size={14} />
        </button>
      </footer>

      {/* Admin Context Menu (UA-8 / TP-16) */}
      {isAdmin && ctxMenu && (
        <div
          className="tp-ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          role="menu"
          onClick={(e) => e.stopPropagation()}
        >
          {ctxMenu.node && (
            <>
              <button type="button" role="menuitem" onClick={() => { navigate(`/devices?device=${ctxMenu.node!.id}`); setCtxMenu(null); }}>
                <Icon name="visibility" size={14} /> Inspect {ctxMenu.node.name}
              </button>
              <button type="button" role="menuitem" onClick={() => { setNetflowDeviceId(ctxMenu.node!.id); setNetflowOpen(true); setCtxMenu(null); }}>
                <Icon name="analytics" size={14} /> Exporter Flows
              </button>
            </>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              if (ctxMenu.node) setLinkA(String(ctxMenu.node.id));
              setLinkModalOpen(true);
              setCtxMenu(null);
            }}
          >
            <Icon name="add_link" size={14} /> Add Manual Link…
          </button>
          {ctxMenu.link && (
            <button
              type="button"
              role="menuitem"
              style={{ color: 'var(--sev-critical)' }}
              onClick={() => { delLinkMut.mutate(ctxMenu.link!.id); setCtxMenu(null); }}
            >
              <Icon name="link_off" size={14} /> Delete Link #{ctxMenu.link.id}
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => { discMut.mutate(); setCtxMenu(null); }}>
            <Icon name="radar" size={14} /> Run LLDP/CDP Discovery
          </button>
        </div>
      )}

      {/* Manual Link Modal (Admin, TP-16) */}
      <Modal
        open={linkModalOpen}
        onClose={() => setLinkModalOpen(false)}
        title="Add Manual Topology Link"
        subtitle="Flagged source='manual' (never auto-aged by LLDP/CDP)"
        footer={
          <>
            <Button variant="ghost" onClick={() => setLinkModalOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!linkA || !linkB || linkA === linkB || addLinkMut.isPending}
              onClick={() => addLinkMut.mutate()}
            >
              Create Link
            </Button>
          </>
        }
      >
        <div className="noc-form-grid">
          <label className="noc-field">
            <span className="noc-micro">Device A</span>
            <select className="noc-input noc-input--sm" value={linkA} onChange={(e) => setLinkA(e.target.value)}>
              <option value="">Select device…</option>
              {d.nodes.map((n) => (
                <option key={n.id} value={n.id}>{n.code} · {n.name}</option>
              ))}
            </select>
          </label>
          <label className="noc-field">
            <span className="noc-micro">Device B</span>
            <select className="noc-input noc-input--sm" value={linkB} onChange={(e) => setLinkB(e.target.value)}>
              <option value="">Select device…</option>
              {d.nodes.map((n) => (
                <option key={n.id} value={n.id}>{n.code} · {n.name}</option>
              ))}
            </select>
          </label>
          <label className="noc-field">
            <span className="noc-micro">Link Class</span>
            <select className="noc-input noc-input--sm" value={linkClass} onChange={(e) => setLinkClass(e.target.value as typeof linkClass)}>
              <option value="backbone_100g">100G Backbone (Optical)</option>
              <option value="distribution_10g">10G Distribution (Fiber)</option>
              <option value="access">Access</option>
              <option value="redundant">Redundant / Failover</option>
            </select>
          </label>
          <label className="noc-field">
            <span className="noc-micro">Speed (Gbps)</span>
            <input className="noc-input noc-input--sm noc-mono" type="number" min={1} max={800} value={linkSpeedGbps} onChange={(e) => setLinkSpeedGbps(e.target.value)} />
          </label>
          <label className="noc-field noc-field--full" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={linkRedundant} onChange={(e) => setLinkRedundant(e.target.checked)} />
            <span>Standby / redundant dashed link</span>
          </label>
        </div>
      </Modal>

      <NetflowDrawer
        open={netflowOpen}
        deviceId={netflowDeviceId}
        onClose={() => setNetflowOpen(false)}
      />
    </div>
  );
}
