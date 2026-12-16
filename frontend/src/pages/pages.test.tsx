import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DevicesPage from './devices';
import TopologyPage from './topology';
import LogsPage from './logs';
import AlertsPage from './alerts';
import SettingsPage from './settings';

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPatch = vi.fn();
const mockPut = vi.fn();
const mockDelete = vi.fn();

let currentRole: 'admin' | 'operator' | 'triage' | 'user' = 'admin';

vi.mock('../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    patch: (...args: unknown[]) => mockPatch(...args),
    put: (...args: unknown[]) => mockPut(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

vi.mock('../app/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'tester', email: 't@noc.test', display_name: 'Tester', role: currentRole, is_active: true },
    meta: { data_mode: 'demo', server_time: '2026-12-08T14:28:45Z' },
  }),
}));

afterEach(() => cleanup());

describe('PG-2 DevicesPage (T-111)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentRole = 'admin';
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/devices/summary') {
        return {
          data: {
            meta: { as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            crumbs: ['AS64512', 'INFRA-VLAN-10', 'CORE_SWITCH_FABRIC'],
            health: { value: 97.0, label: 'All systems operational', state: 'fresh' },
            counts: { total: 58, up: 56, down: 2, warning: 0, critical: 4, routers: 8, switches: 24, servers: 18, access_points: 8 },
            telemetry: { avg_rtt_ms: 1.82 },
            cards: {
              psu: { redundant: 54, reporting: 58, total: 58, state: 'fresh' },
              firmware: { compliance_pct: 96, core_pct: 100, edge_pct: 92, state: 'fresh' },
              tickets: 2,
            },
          },
        };
      }
      if (url === '/api/v1/devices') {
        return {
          data: {
            items: [
              {
                id: 1, code: 'DEV-001', name: 'Core-Router-01', ip_address: '10.0.0.1',
                device_type: 'router', device_subtype: null, vendor: 'Cisco', model: 'Catalyst 8500',
                firmware_version: '17.9', location: 'Rack A-01', is_monitored: true, is_key_device: true, snmp_enabled: true,
                state: { status: 'up', last_rtt_ms: 2, uptime_seconds: 86400, uptime_sampled_at: null, error_code: null },
              },
              {
                id: 28, code: 'DEV-028', name: 'Backup-NAS-01', ip_address: '10.0.3.40',
                device_type: 'server', device_subtype: 'storage', vendor: 'Synology', model: 'RackStation',
                firmware_version: '7.2', location: 'Rack C-02', is_monitored: true, is_key_device: false, snmp_enabled: false,
                state: { status: 'down', last_rtt_ms: null, uptime_seconds: null, uptime_sampled_at: null, error_code: 'ERR_TIMEOUT' },
              },
            ],
            chips: { total: 58, up: 56, down: 2, warning: 0, critical: 4, routers: 8, switches: 24, servers: 18, access_points: 8 },
            page: 1, limit: 10, total: 58,
          },
        };
      }
      return { data: {} };
    });
  });

  it('renders all 22 DV-01..DV-22 IDs, DOWN row tint, and triggers one list fetch on page change', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <DevicesPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('Core-Router-01')).toBeInTheDocument());
    for (let i = 1; i <= 22; i += 1) {
      const id = `DV-${String(i).padStart(2, '0')}`;
      expect(container.querySelector(`[data-dm="${id}"]`), `missing ${id}`).not.toBeNull();
    }

    // DOWN row receives .is-down class & ERR_TIMEOUT text
    const downRow = screen.getByText('Backup-NAS-01').closest('tr');
    expect(downRow).toHaveClass('is-down');
    expect(screen.getByText('ERR_TIMEOUT')).toBeInTheDocument();

    // One data fetch per page change
    const beforeCalls = mockGet.mock.calls.filter((c) => c[0] === '/api/v1/devices').length;
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => {
      const afterCalls = mockGet.mock.calls.filter((c) => c[0] === '/api/v1/devices').length;
      expect(afterCalls).toBe(beforeCalls + 1);
    });
  });
});

function buildTopo58() {
  const groups = [
    { id: 1, name: 'core', kind: 'layer', label: 'CORE LAYER', sort_order: 1, meta: { ha_sync: 'ACTIVE-ACTIVE', mtu: '9216 (Jumbo)' }, node_count: 8, down_count: 0, warning_count: 0, badge: null, throughput_bps: 42e9 },
    { id: 2, name: 'distribution', kind: 'layer', label: 'DISTRIBUTION LAYER', sort_order: 2, meta: null, node_count: 24, down_count: 0, warning_count: 0, badge: null, throughput_bps: 18.4e9 },
    { id: 3, name: 'access', kind: 'cluster', label: 'CAMPUS ACCESS / WIRELESS', sort_order: 3, meta: null, node_count: 8, down_count: 1, warning_count: 0, badge: '1 AP Down', throughput_bps: 2.1e9 },
    { id: 4, name: 'servers', kind: 'cluster', label: 'SERVER FARM / SAN', sort_order: 4, meta: null, node_count: 18, down_count: 1, warning_count: 0, badge: 'I/O Isolated', throughput_bps: 12.6e9 },
  ];
  const nodes = Array.from({ length: 58 }, (_, i) => {
    const id = i + 1;
    const group_id = i < 8 ? 1 : i < 32 ? 2 : i < 40 ? 3 : 4;
    const isDown = id === 33 || id === 41;
    return {
      id,
      code: `DEV-${String(id).padStart(3, '0')}`,
      name: id === 1 ? 'Core-Router-01' : `Node-${id}`,
      label: id === 1 ? 'Core-Router-01' : `Node-${id}`,
      sublabel: null,
      ip_address: `10.0.${group_id}.${id}`,
      device_type: group_id === 1 ? 'router' : group_id === 2 ? 'switch' : group_id === 3 ? 'access_point' : 'server',
      device_subtype: null,
      group_id,
      subnet_id: group_id,
      is_key_device: id <= 2,
      status: isDown ? 'down' : 'up',
      rtt_ms: isDown ? null : 1.4,
      error_code: isDown ? 'ERR_TIMEOUT' : null,
      clients_count: group_id === 3 && !isDown ? 24 : null,
      position: null,
    };
  });
  const links = [
    { id: 1, link_key: 'k1', a_device_id: 1, b_device_id: 2, link_class: 'backbone_100g', speed_bps: 100e9, throughput_bps: 1.5e9, utilization_pct: 1.5, rtt_ms: 0.4, is_redundant: false, vlan: '10', status: 'up', source: 'lldp' },
    { id: 2, link_key: 'k2', a_device_id: 1, b_device_id: 9, link_class: 'distribution_10g', speed_bps: 10e9, throughput_bps: 650e6, utilization_pct: 6.5, rtt_ms: 1.1, is_redundant: false, vlan: '20', status: 'up', source: 'lldp' },
    { id: 3, link_key: 'k3', a_device_id: 9, b_device_id: 33, link_class: 'access', speed_bps: 1e9, throughput_bps: 0, utilization_pct: 0, rtt_ms: null, is_redundant: false, vlan: '30', status: 'down', source: 'cdp' },
  ];
  return {
    meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
    groups,
    subnets: [{ id: 1, cidr: '10.0.1.0/24', label: 'Core', is_enabled: true }],
    nodes,
    links,
    matrix: { routing: 'OSPF / BGP', counts: { total: 58, up: 56, warning: 0, down: 2, unknown: 0 } },
    bar: { nodes_total: 58, active_links: 72, total_links: 74, packet_loss_pct: 0.001, faults: 2, isolated_faults: 2, last_discovery_at: '2026-12-08T14:28:03Z', last_discovery_age_sec: 42, discovery_protocol: 'CDP/LLDP' },
  };
}

describe('PG-3 TopologyPage (T-112)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentRole = 'admin';
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/topology') return { data: buildTopo58() };
      if (url === '/api/v1/topology/flows') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            window_hours: 24,
            collectors: [],
            top_talkers: [{ src_ip: '10.0.1.1', dst_ip: '10.0.4.42', protocol: 6, total_bytes: 1048576, total_packets: 820, flow_count: 4 }],
            items: [{ id: 1, exporter_ip: '10.0.1.1', exporter_name: 'Core-Router-01', flow_type: 'netflow_v9', src_ip: '10.0.1.1', dst_ip: '10.0.4.42', src_port: 443, dst_port: 51020, protocol: 6, bytes: 262144, packets: 210, received_at: '2026-12-08T14:28:40Z' }],
          },
        };
      }
      return { data: {} };
    });
  });

  it('renders all 16 TP-01..TP-16 IDs, expands 58-node groups, opens NetFlow drawer & admin context menu', async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TopologyPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('Topology Matrix')).toBeInTheDocument());
    for (let i = 1; i <= 16; i += 1) {
      const id = `TP-${String(i).padStart(2, '0')}`;
      expect(container.querySelector(`[data-dm="${id}"]`), `missing ${id}`).not.toBeNull();
    }
    expect(container.querySelectorAll('animateMotion').length).toBeGreaterThan(0);

    // Expand all collapsed groups to confirm 58 nodes render cleanly
    const plusFive = screen.getAllByText('+5 nodes');
    plusFive.forEach((el) => fireEvent.click(el));
    fireEvent.click(screen.getByText('+21 nodes'));
    fireEvent.click(screen.getByText('+15 nodes'));
    expect(container.querySelectorAll('[data-dm="TP-05"]').length).toBe(58);

    // Admin right-click context menu (UA-8)
    const canvas = container.querySelector('.tp-canvas')!;
    fireEvent.contextMenu(canvas, { clientX: 200, clientY: 200 });
    expect(screen.getByRole('menuitem', { name: /Add Manual Link/i })).toBeInTheDocument();

    // NetFlow drawer (TP-15 / UA-7)
    fireEvent.click(screen.getByRole('button', { name: /Open Raw Netflow Diagnostics/i }));
    await waitFor(() => expect(screen.getByText(/TOP TALKERS/i)).toBeInTheDocument());
  });

  it('respects prefers-reduced-motion and hides admin context menu for read-only user', async () => {
    currentRole = 'user';
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TopologyPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('Topology Matrix')).toBeInTheDocument());
    expect(container.querySelectorAll('animateMotion').length).toBe(0);

    fireEvent.contextMenu(container.querySelector('.tp-canvas')!, { clientX: 200, clientY: 200 });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('PG-4 LogsPage (T-113)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentRole = 'admin';
    const items = Array.from({ length: 220 }, (_, idx) => ({
      id: 9042 - idx,
      code: `EVT-${9042 - idx}`,
      device_id: 28,
      device_name: idx === 0 ? 'Backup-NAS-01' : `Switch-${idx}`,
      device_type: 'server',
      device_ip: '10.0.3.40',
      source_type: 'syslog',
      severity: idx === 0 ? 'critical' : idx % 5 === 0 ? 'warning' : 'info',
      hostname: 'backup-nas-01.noc.corp',
      source_ip: '10.0.3.40',
      app_name: 'daemon',
      event_class: 'reachability',
      message: idx === 0 ? 'Connection timeout: ping unreachable' : `Telemetry message #${idx}`,
      raw_payload: { facility: 'daemon', port: 443, error: 'ETIMEDOUT' },
      trace_id: 'tr-88902-991c',
      alert_id: idx === 0 ? 4019 : null,
      alert_code: idx === 0 ? 'ALT-4019' : null,
      occurrence_count: 1,
      occurred_at: '2026-12-08T14:28:42.108Z',
    }));

    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/logs/stats') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            window_hours: 24,
            anonymize: false,
            counts: { critical: 4, warning: 18, info: 608, total: 630, total_occurrences: 630 },
            collector_status: 'running',
            raw_ingest_rate_per_sec: 1420,
            buffer_pct: 0.2,
            buffer_clean_pct: 99.8,
            peak_eps: 2180,
            velocity: [{ ts: '2026-12-08T14:00:00Z', critical: 1, warning: 4, info: 25, total: 30 }],
          },
        };
      }
      if (url === '/api/v1/logs') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            anonymize: false,
            items,
            displayed: items.length,
            total_filtered: 630,
            has_more: true,
            next_cursor: 'cur1',
          },
        };
      }
      if (url.startsWith('/api/v1/logs/')) {
        return {
          data: {
            item: {
              ...items[0],
              device_location: 'Storage Server Rack C',
              subnet_label: 'VLAN-30',
              subnet_cidr: '10.0.3.0/24',
              mac_address: '00:11:32:9F:8A:21',
              incident_state: 'Open (Unassigned / Triaging)',
              response_status: 'Awaiting NOC Operator',
              sla: { triggered_at: '2026-12-08T14:24:24Z', limit_min: 15 },
              alert: {
                id: 4019,
                code: 'ALT-4019',
                status: 'open',
                severity: 'critical',
                priority: 'P1',
                title: 'ICMP Down',
                escalated: false,
                triggered_at: '2026-12-08T14:24:24Z',
              },
            },
          },
        };
      }
      return { data: {} };
    });
    mockPost.mockResolvedValue({ data: { ok: true } });
  });

  it('renders all 16 LG-01..LG-16 IDs, virtualizes 220 rows, pauses auto-scroll on scroll, and fires Inspector Ack/Escalate', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <LogsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('Inspector: EVT-9042')).toBeInTheDocument());
    for (let i = 1; i <= 16; i += 1) {
      const id = `LG-${String(i).padStart(2, '0')}`;
      expect(container.querySelector(`[data-dm="${id}"]`), `missing ${id}`).not.toBeNull();
    }

    // Virtualization: 220 items in memory, but < 40 rows mounted in DOM
    const renderedRows = container.querySelectorAll('tbody tr:not(.lg-spacer)');
    expect(renderedRows.length).toBeLessThan(40);

    // Scroll down pauses Auto-scroll ON -> OFF
    const viewport = screen.getByTestId('logs-virtual-viewport');
    Object.defineProperty(viewport, 'scrollTop', { value: 180, writable: true });
    fireEvent.scroll(viewport);
    expect(screen.getByText('OFF')).toBeInTheDocument();

    // Inspector actions wired to /ack and /escalate
    fireEvent.click(screen.getByRole('button', { name: /Acknowledge/i }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/v1/logs/9042/ack', {}));
    fireEvent.click(screen.getByRole('button', { name: /Escalate/i }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/v1/logs/9042/escalate', {}));
  });
});

describe('PG-5 AlertsPage (T-114)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentRole = 'admin';
    const sampleAlert = {
      id: 4019,
      code: 'ALT-4019',
      device_id: 28,
      device_code: 'DEV-028',
      severity: 'critical',
      priority: 'P1',
      title: 'Automated Heartbeat Probe failure',
      message: 'Ping unreachable (No response)',
      status: 'open',
      escalated: false,
      assigned_to: null,
      triggered_at: new Date(Date.now() - 258000).toISOString(),
      resolved_at: null,
      probes: { icmp: '100% loss (5/5 failed)', tcp: 'Connection Refused', upstream_port: 'Link Status: DOWN' },
      topology_parent: 'Edge-Switch-02 : Port Gi0/8',
      service_scope: 'SAN Storage Fabric',
      device: {
        id: 28,
        code: 'DEV-028',
        name: 'Backup-NAS-01',
        ip_address: '10.0.3.40',
        device_type: 'server',
        location: 'Rack C-02',
        impact_note: 'Nightly automated VM snapshot schedule halted.',
        subnet_label: 'VLAN-30',
      },
    };

    mockGet.mockImplementation(async (url: string, cfg?: { params?: Record<string, unknown> }) => {
      if (url === '/api/v1/alerts/summary') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            sweep_interval_sec: 3,
            delta_1h: 3,
            counts: { total: 29, open: 25, acknowledged: 4, critical: 4, warning: 14, info: 11, escalated: 1, resolved_24h: 12 },
            distribution: { critical_pct: 13.8, warning_pct: 48.3, info_pct: 37.9 },
            mttr: { current_24h_sec: 765, baseline_30d_sec: 930, delta_pct: -18 },
            spike_12h: {
              points: [{ bucket: '2026-12-08T11:30:00Z', critical: 2, warning: 4, info: 2, count: 8 }],
              peak_cause: 'WAN Congestion',
              max: { ts: '2026-12-08T11:30:00Z', count: 8, cause: 'WAN Congestion' },
            },
          },
        };
      }
      if (url === '/api/v1/alerts') {
        const isHist = cfg?.params?.view === 'history';
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            view: isHist ? 'history' : 'active',
            items: [
              isHist
                ? { ...sampleAlert, status: 'resolved', resolved_at: new Date().toISOString(), resolver: { id: 1, username: 'admin', display_name: 'Marcus Vance' } }
                : sampleAlert,
            ],
            page: 1,
            limit: 7,
            total: isHist ? 12 : 29,
          },
        };
      }
      if (url.startsWith('/api/v1/alerts/')) {
        return {
          data: {
            alert: sampleAlert,
            timeline: [
              { id: 1, event_type: 'detected', actor: null, channel: null, detail: { message: 'Probe #04 flagged unreachability' }, created_at: '2026-12-08T14:28:42Z' },
            ],
          },
        };
      }
      return { data: {} };
    });
    mockPost.mockResolvedValue({ data: { acknowledged_count: 14 } });
  });

  it('renders all 20 AL-01..AL-20 IDs, toggles Active/History (UA-13), and renders monotone spike curve', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <AlertsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getAllByText('ALT-4019').length).toBeGreaterThan(0));
    for (let i = 1; i <= 20; i += 1) {
      const id = `AL-${String(i).padStart(2, '0')}`;
      expect(container.querySelector(`[data-dm="${id}"]`), `missing ${id}`).not.toBeNull();
    }
    expect(screen.getByTestId('spike-chart-mock')).toHaveAttribute('data-interpolation', 'monotone');

    // Toggle Active -> History (AL-20 / UA-13)
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    await waitFor(() => expect(screen.getByText('Alert History')).toBeInTheDocument());
  });

  it('disables every action button for read-only role `user` and restricts `triage` to Acknowledge only', async () => {
    currentRole = 'user';
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc1}>
        <MemoryRouter>
          <AlertsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getAllByText('ALT-4019').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: /Ack Warnings/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Acknowledge Alert/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Assign Operator/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Mark Resolved/i })).toBeDisabled();
    unmount();

    currentRole = 'triage';
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc2}>
        <MemoryRouter>
          <AlertsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getAllByText('ALT-4019').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: /Acknowledge Alert/i })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /Ack Warnings/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Assign Operator/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Mark Resolved/i })).toBeDisabled();
  });
});

describe('PG-6 SettingsPage (T-115)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentRole = 'admin';
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/settings') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z' },
            revision: 7,
            synced: true,
            workers_total: 1,
            workers_synced: 1,
            settings: {
              'polling.interval_sec': 5,
              'polling.snmp_normal_interval_sec': 60,
              'general.timezone': 'UTC',
              'general.theme': 'dark',
              'general.noc_domain': 'noc-core.enterprise.internal',
              'realtime.flush_ms': 1000,
              'retention.hot_days': 90,
              'retention.cold_archive_enabled': true,
              'logs.anonymize': true,
              'discovery.protocols': { cdp: true, lldp: true, snmpv3: true, netflow: true },
              'discovery.subnet_sweep_interval_min': 60,
              'security.session_timeout_min': 30,
              'security.mfa_enforced': true,
              'security.enforcement_mode': 'ENFORCING_STRICT',
              'alerting.auto_remediation_enabled': false,
              'alerting.remediation_webhook_channel_id': 4,
              'alerting.sensitivity': 'aggressive',
              'alerting.flap_damping_enabled': true,
              'alerting.flap_damping_sec': 60,
              'sla.p1_escalation_min': 15,
              'sla.p2_escalation_min': 60,
              'sla.auto_escalate': true,
            },
            storage: { used_bytes: 1561306511442, quota_bytes: 2199023255552, pct: 71.0, headroom_bytes: 637716744110 },
            mfa: { enforced: true, label: 'FIDO2 Enforced' },
            integrity: { checksum: 'abc123', verified: true, algorithm: 'HMAC-SHA256', label: 'Policy checksum verified (HMAC-SHA256)' },
          },
        };
      }
      if (url === '/api/v1/subnets') {
        return {
          data: {
            items: [
              { id: 1, cidr: '10.0.0.0/24', label: 'Core Backbone', is_enabled: true, discovery_enabled: true, authorization_note: 'SEED', credential_profile_id: 1, last_scan_at: null, last_sweep_summary: null },
            ],
          },
        };
      }
      if (url === '/api/v1/credentials') {
        return { data: { items: [{ id: 1, name: 'Core-SNMPv3', username: 'noc', security_level: 'authPriv', auth_protocol: 'sha256', priv_protocol: 'aes' }] } };
      }
      if (url === '/api/v1/users') {
        return {
          data: {
            items: [
              { id: 1, username: 'alex', email: 'alex.rivera@noc.demo', display_name: 'Alex Rivera', job_title: 'NOC Lead', role: 'admin', is_active: true, last_login_at: null },
            ],
          },
        };
      }
      if (url === '/api/v1/channels') {
        return {
          data: {
            items: [
              { id: 4, type: 'webhook', name: 'Generic Endpoint', is_enabled: true, display_target: 'api.ops.corp/v1/telemetry-hook', severities: ['critical'], is_escalation_target: false, last_status: 'ok', last_error: null },
            ],
          },
        };
      }
      if (url === '/api/v1/monitoring/collectors') {
        return { data: { items: [] } };
      }
      return { data: {} };
    });
    mockPut.mockImplementation(async (_url: string, patch: Record<string, unknown>) => ({
      data: {
        meta: { data_mode: 'demo', as_of: '2026-12-08T14:29:00Z' },
        revision: 8,
        synced: true,
        workers_total: 1,
        workers_synced: 1,
        settings: {
          'polling.interval_sec': 5,
          'polling.snmp_normal_interval_sec': 60,
          'general.timezone': 'UTC',
          'general.theme': 'dark',
          'general.noc_domain': patch['general.noc_domain'] || 'noc-core.enterprise.internal',
          'realtime.flush_ms': 1000,
          'retention.hot_days': 90,
          'retention.cold_archive_enabled': true,
          'logs.anonymize': true,
          'discovery.protocols': { cdp: true, lldp: true, snmpv3: true, netflow: true },
          'discovery.subnet_sweep_interval_min': 60,
          'security.session_timeout_min': 30,
          'security.mfa_enforced': true,
          'security.enforcement_mode': 'ENFORCING_STRICT',
          'alerting.auto_remediation_enabled': false,
          'alerting.remediation_webhook_channel_id': 4,
          'alerting.sensitivity': 'aggressive',
          'alerting.flap_damping_enabled': true,
          'alerting.flap_damping_sec': 60,
          'sla.p1_escalation_min': 15,
          'sla.p2_escalation_min': 60,
          'sla.auto_escalate': true,
        },
        integrity: { checksum: 'def456', verified: true, algorithm: 'HMAC-SHA256', label: 'Policy checksum verified (HMAC-SHA256)' },
      },
    }));
  });

  it('renders all 25 ST-01..ST-25 IDs, reflects REV + SYNCED, and tracks dirty state to atomic Save', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SettingsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('Settings Panel – Global Settings')).toBeInTheDocument());
    for (let i = 1; i <= 25; i += 1) {
      const id = `ST-${String(i).padStart(2, '0')}`;
      expect(container.querySelector(`[data-dm="${id}"]`), `missing ${id}`).not.toBeNull();
    }
    expect(screen.getByText('REV 7')).toBeInTheDocument();
    expect(screen.getByText('SYNCED')).toBeInTheDocument();

    const saveBtn = screen.getByRole('button', { name: /Save Configuration Changes/i });
    expect(saveBtn).toBeDisabled();

    // Mutate NOC domain -> Save enables -> sends only dirty patch
    const domainInput = screen.getByDisplayValue('noc-core.enterprise.internal');
    fireEvent.change(domainInput, { target: { value: 'noc-west.enterprise.internal' } });
    expect(saveBtn).not.toBeDisabled();

    fireEvent.click(saveBtn);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/v1/settings', {
        'general.noc_domain': 'noc-west.enterprise.internal',
      })
    );
  });
});

describe('T-117 UI DataStateChip propagation on collector disconnect & empty LIVE state', () => {
  it('flips PG-4 Logs ingest footer & PG-3 Topology discovery chip to Collector Offline when collector disconnects', async () => {
    vi.clearAllMocks();
    currentRole = 'admin';
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/logs/stats') {
        return {
          data: {
            meta: { data_mode: 'live', as_of: '2026-12-09T12:00:00Z', freshness: 'collector_disconnected' },
            window_hours: 24,
            anonymize: false,
            counts: { critical: 0, warning: 0, info: 0, total: 0, total_occurrences: 0 },
            collector_status: 'disconnected',
            raw_ingest_rate_per_sec: null,
            buffer_pct: null,
            velocity: [],
          },
        };
      }
      if (url === '/api/v1/logs') {
        return {
          data: {
            meta: { data_mode: 'live', as_of: '2026-12-09T12:00:00Z', freshness: 'no_data' },
            anonymize: false,
            items: [],
            displayed: 0,
            total_filtered: 0,
            has_more: false,
            next_cursor: null,
          },
        };
      }
      if (url === '/api/v1/topology') {
        return {
          data: {
            meta: { data_mode: 'live', as_of: '2026-12-09T12:00:00Z', freshness: 'collector_disconnected' },
            groups: [],
            subnets: [],
            nodes: [],
            links: [],
            matrix: { routing: 'NO ROUTING DATA', counts: { total: 0, up: 0, warning: 0, down: 0, unknown: 0 } },
            bar: {
              nodes_total: 0,
              active_links: 0,
              total_links: 0,
              packet_loss_pct: null,
              faults: 0,
              isolated_faults: 0,
              last_discovery_at: null,
              last_discovery_age_sec: null,
              discovery_protocol: null,
              collector_state: 'collector_disconnected',
            },
          },
        };
      }
      return { data: {} };
    });

    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc1}>
        <MemoryRouter>
          <LogsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByText(/Collector Offline/i)).toBeInTheDocument());
    expect(screen.getAllByText(/No Data/i).length).toBeGreaterThan(0);
    unmount();

    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc2}>
        <MemoryRouter>
          <TopologyPage />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByText(/Collector Offline/i)).toBeInTheDocument());
  });
});

describe('T-206 Interactive Behavior Tests (DeviceDrawer, DeviceModal R-SEC-18, SettingsModals, Alerts actions)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentRole = 'admin';
  });

  it('opens DeviceDrawer on row click, renders interfaces/RTT/alerts, and enforces R-SEC-18 authorization checkbox in DeviceModal', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/devices/summary') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            crumbs: ['AS64512', 'INFRA-VLAN-10', 'CORE_SWITCH_FABRIC'],
            health: { value: 97.1, label: 'Optimal', state: 'fresh' },
            counts: { all: 58, total: 58, routers: 8, switches: 24, servers: 18, access_points: 8, up: 56, down: 2, critical: 4 },
            telemetry: { avg_rtt_ms: 1.8, avg_jitter_ms: 0.14, avg_loss_pct: 0.001, rtt_delta_ms: -0.2 },
            cards: {
              psu: { state: 'fresh', redundant: 42, reporting: 42, label: '100% Redundant' },
              firmware: { state: 'fresh', core_pct: 100, edge_pct: 94 },
              tickets: { open_auto: 2 },
            },
          },
        };
      }
      if (url === '/api/v1/devices') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            total: 1,
            page: 1,
            limit: 50,
            chips: { all: 1, routers: 1, switches: 0, servers: 0, access_points: 0, up: 1, down: 0, critical: 0 },
            items: [
              {
                id: 1,
                code: 'DEV-001',
                name: 'Core-Router-01',
                ip_address: '10.0.0.1',
                device_type: 'router',
                vendor: 'Cisco',
                model: 'Catalyst 8500',
                location: 'Rack A-01',
                is_monitored: true,
                state: { status: 'up', last_rtt_ms: 2.0, last_loss_pct: 0, uptime_seconds: 1200000, error_code: null },
              },
            ],
          },
        };
      }
      if (url === '/api/v1/devices/1') {
        return {
          data: {
            device: {
              id: 1,
              code: 'DEV-001',
              name: 'Core-Router-01',
              hostname: 'core-rtr-01.noc.corp',
              ip_address: '10.0.0.1',
              device_type: 'router',
              device_subtype: null,
              vendor: 'Cisco',
              model: 'Catalyst 8500',
              firmware_version: '17.9.4a',
              serial_number: 'FTX2612A001',
              mac_address: '00:1A:2B:3C:4D:01',
              location: 'Rack A-01',
              description: 'Primary Core Router',
              discovery_source: 'manual',
              is_monitored: true,
              icmp_enabled: true,
              snmp_enabled: true,
              subnet: { cidr: '10.0.0.0/24', label: 'Core Backbone' },
              group: { label: 'Core Layer', name: 'Core Layer' },
              state: {
                status: 'up',
                last_rtt_ms: 2.0,
                last_jitter_ms: 0.12,
                last_loss_pct: 0,
                uptime_seconds: 1200000,
                cpu_pct: 24,
                mem_pct: 41,
                error_code: null,
                capabilities: { icmp: 'ok', snmp: 'ok', lldp: 'ok', bgp: 'ok' },
              },
            },
            interfaces: [
              {
                id: 1,
                if_index: 1,
                if_name: 'HundredGigE0/0/0/0',
                if_alias: 'WAN-UPLINK',
                speed_bps: 100000000000,
                oper_status: 'up',
                poll_class: 'fast',
                in_bps: 1500000000,
                out_bps: 650000000,
                in_pps: 165000,
                out_pps: 78000,
                utilization_pct: 1.5,
              },
            ],
            rtt_history: [
              { ts: '2026-12-08T14:25:00Z', rtt_ms: 1.9, status: 'up' },
              { ts: '2026-12-08T14:28:00Z', rtt_ms: 2.1, status: 'up' },
            ],
            recent_alerts: [
              { id: 4009, severity: 'warning', status: 'open', title: 'OSPF retransmission limit', triggered_at: '2026-12-08T14:00:00Z' },
            ],
            recent_events: [
              { id: 1022, severity: 'info', event_class: 'bgp', message: 'BGP neighbor established', occurred_at: '2026-12-08T14:15:00Z' },
            ],
          },
        };
      }
      return { data: {} };
    });
    mockPost.mockResolvedValue({ data: { device: { id: 99, name: 'Edge-New-01' } } });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <DevicesPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('Core-Router-01')).toBeInTheDocument());

    // Open DeviceDrawer by clicking the device row
    fireEvent.click(screen.getByText('Core-Router-01'));
    await waitFor(() => expect(screen.getByText('DEV-001 · Core-Router-01')).toBeInTheDocument());
    expect(screen.getByText('HundredGigE0/0/0/0')).toBeInTheDocument();
    expect(screen.getByText(/OSPF retransmission limit/)).toBeInTheDocument();
    expect(screen.getByText('BGP neighbor established')).toBeInTheDocument();

    // Open Add Device modal and prove R-SEC-18 authorization checkbox guards submission
    fireEvent.click(screen.getByRole('button', { name: /^Add$/i }));
    await waitFor(() => expect(screen.getByText('Add Monitored Device')).toBeInTheDocument());

    const submitBtn = screen.getByRole('button', { name: /Register Device/i });
    expect(submitBtn).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText('Core-Router-03'), { target: { value: 'Edge-New-01' } });
    fireEvent.change(screen.getByPlaceholderText('10.0.0.3'), { target: { value: '10.0.9.10' } });
    // Still disabled until authorization checkbox is explicitly ticked (R-SEC-18)
    expect(submitBtn).toBeDisabled();

    const authCheckbox = screen.getByRole('checkbox', { name: /Authorization attestation/i });
    fireEvent.click(authCheckbox);
    expect(submitBtn).not.toBeDisabled();

    fireEvent.click(submitBtn);
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        '/api/v1/devices',
        expect.objectContaining({ name: 'Edge-New-01', ip_address: '10.0.9.10' }),
        expect.any(Object)
      )
    );
  });

  it('exercises SettingsPage Audit Trail drawer, User creation modal, and R-SEC-18 Subnet discovery target modal', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/settings') {
        return {
          data: {
            meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45Z', freshness: 'fresh' },
            revision: 7,
            synced: true,
            workers_total: 1,
            workers_synced: 1,
            settings: {
              'general.cluster_name': 'NODE-EAST-CLUSTER',
              'general.timezone': 'UTC',
              'general.theme': 'dark',
              'general.noc_domain': 'noc-core.enterprise.internal',
              'polling.interval_sec': 5,
              'realtime.flush_ms': 1000,
              'discovery.protocols': { cdp: true, lldp: true, snmpv3: true, netflow: true },
              'discovery.subnet_sweep_interval_min': 60,
              'retention.hot_days': 90,
              'retention.cold_archive_enabled': true,
              'logs.anonymize': true,
              'alerting.sensitivity': 'aggressive',
              'alerting.flap_damping_enabled': true,
              'alerting.auto_remediation_enabled': false,
              'sla.p1_escalation_min': 15,
              'sla.p2_escalation_min': 60,
              'sla.auto_escalate': true,
              'security.session_timeout_min': 30,
              'security.mfa_enforced': false,
              'security.enforcement_mode': 'ENFORCING_STRICT',
            },
            storage: { used_bytes: 1_561_306_112_000, quota_bytes: 2_199_023_255_552, pct: 71.0, headroom_bytes: 637_717_143_552 },
            mfa: { enforced: false, label: 'NOT ENFORCED' },
            integrity: { valid: true, checksum: 'sha256:abc1234567890def', verified_at: '2026-12-08T14:28:45Z' },
          },
        };
      }
      if (url === '/api/v1/users') {
        return {
          data: {
            items: [{ id: 1, username: 'alex.rivera', email: 'alex@noc.demo', display_name: 'Alex Rivera', job_title: 'NOC Lead', role: 'admin', is_active: true, last_login_at: null }],
          },
        };
      }
      if (url === '/api/v1/subnets') {
        return { data: { items: [{ id: 1, cidr: '10.0.0.0/24', label: 'Core', is_enabled: true, discovery_enabled: true, authorization_note: 'Lab', credential_profile_id: null, last_scan_at: null, last_sweep_summary: null }] } };
      }
      if (url === '/api/v1/credentials') return { data: { items: [] } };
      if (url === '/api/v1/channels') return { data: { items: [] } };
      if (url === '/api/auth/mfa/credentials') {
        return {
          data: {
            items: [{ id: 11, label: 'YubiKey 5C Lab', counter: 2, transports: ['usb'], created_at: '2026-12-08T14:00:00Z', last_used_at: null }],
          },
        };
      }
      if (url === '/api/v1/settings/audit') {
        return {
          data: {
            total: 1,
            items: [{ id: 1, actor_label: 'Alex Rivera', action: 'settings.update', entity_type: 'settings', entity_id: '7', ip: '127.0.0.1', created_at: '2026-12-08T14:20:00Z' }],
          },
        };
      }
      return { data: { items: [] } };
    });
    mockPost.mockResolvedValue({ data: { ok: true } });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SettingsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('SYNCED')).toBeInTheDocument());

    // Open Audit Trail drawer & verify audit entry loads
    fireEvent.click(screen.getByRole('button', { name: /Audit Trail/i }));
    await waitFor(() => expect(screen.getByText('Configuration & Security Audit Trail')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('settings.update')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Close drawer/i }));

    // Open Create User modal & verify password length guard before submit
    fireEvent.click(screen.getByRole('button', { name: /Add RBAC user/i }));
    await waitFor(() => expect(screen.getByText('Create RBAC User Account')).toBeInTheDocument());
    const createUserBtn = screen.getByRole('button', { name: /^Create User$/i });
    expect(createUserBtn).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('j.chen'), { target: { value: 'ops.test' } });
    fireEvent.change(screen.getByPlaceholderText('Jordan Chen'), { target: { value: 'Ops Tester' } });
    fireEvent.change(screen.getByPlaceholderText('jordan@noc.corp'), { target: { value: 'ops.test@noc.corp' } });
    fireEvent.change(screen.getByPlaceholderText('Min 12 chars + complexity'), { target: { value: 'StrongPass!2026#' } });
    expect(createUserBtn).not.toBeDisabled();
    fireEvent.click(createUserBtn);
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        '/api/v1/users',
        expect.objectContaining({ username: 'ops.test', email: 'ops.test@noc.corp', role: 'operator' })
      )
    );

    // Open Add Subnet / Target modal (R-SEC-18) & submit authorized subnet
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Monitored Subnet/i }));
    await waitFor(() => expect(screen.getByText('Add Monitored Subnet, Device, or SNMPv3 Profile')).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText('10.0.5.0/24'), { target: { value: '10.0.12.0/24' } });
    fireEvent.change(screen.getByPlaceholderText('Branch Office VLAN-50'), { target: { value: 'Lab VLAN 12' } });
    fireEvent.change(screen.getByPlaceholderText(/NETOPS-2026/i), { target: { value: 'NETOPS-2026-999' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /I confirm that I am authorized/i }));
    fireEvent.click(screen.getByRole('button', { name: /Authorize & Add Subnet/i }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        '/api/v1/subnets',
        expect.objectContaining({ cidr: '10.0.12.0/24', authorized: true })
      )
    );

    // Trigger Discover Now on subnet row (T-121)
    fireEvent.click(screen.getByRole('button', { name: /Discover/i }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/v1/subnets/1/discover', {}));

    // Open FIDO2 / WebAuthn Security Keys modal from ST-18 (T-208)
    fireEvent.click(screen.getByRole('button', { name: /NOT ENFORCED/i }));
    await waitFor(() => expect(screen.getByText('FIDO2 / WebAuthn Security Keys')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('YubiKey 5C Lab')).toBeInTheDocument());
  });
});
