import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OverviewPage from './index';

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPut = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    put: (...args: unknown[]) => mockPut(...args),
  },
}));

vi.mock('../../app/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'admin', email: 'a@b.c', display_name: 'Admin', role: 'admin', is_active: true },
    meta: { data_mode: 'demo', server_time: '2026-12-08T14:28:45Z' },
  }),
}));

const SAMPLE_OVERVIEW = {
  meta: { data_mode: 'demo', as_of: '2026-12-08T14:28:45.000Z', freshness: 'fresh', source: 'mysql' },
  header: {
    cluster_name: 'NODE-EAST-CLUSTER',
    packet_loss_pct: 0.001,
    packet_loss_state: 'fresh',
    bgp_up: 14,
    bgp_total: 14,
    bgp_state: 'fresh',
    availability_pct: 99.998,
    availability_state: 'fresh',
    polling_interval_sec: 5,
  },
  health: { value: 97.0, label: 'All systems operational', delta_1h: 0.4, state: 'fresh' },
  devices: { total: 58, monitored: 58, up: 56, warning: 0, down: 2, unknown: 0, trend: [], state: 'fresh' },
  alerts: { critical: 4, warning: 14, info: 11, total: 29, sla_target: 99.98, sla_state: 'Compliant', sensitivity: 'balanced', state: 'fresh' },
  key_devices: {
    state: 'fresh',
    items: [
      { id: 1, code: 'DEV-001', name: 'Core-Router-01', ip_address: '10.0.0.1', device_type: 'router', rtt_ms: 2, status: 'up' },
      { id: 2, code: 'DEV-002', name: 'Edge-Switch-02', ip_address: '10.0.1.14', device_type: 'switch', rtt_ms: 4, status: 'up' },
    ],
  },
  bandwidth: {
    range: '1h',
    interface_label: 'HundredGigE0/0/0/0 (100 GbE Trunk)',
    dl_now: 1.5e9,
    dl_peak: 1.8e9,
    ul_now: 650e6,
    peak: { ts: '2026-12-08T14:20:00.000Z', value: 1.8e9 },
    points: [
      { ts: '2026-12-08T14:00:00.000Z', in_bps: 1.2e9, out_bps: 600e6 },
      { ts: '2026-12-08T14:20:00.000Z', in_bps: 1.8e9, out_bps: 850e6 },
    ],
    state: 'fresh',
  },
  strip: {
    rtt_ms: 1.82,
    rtt_state: 'fresh',
    jitter_ms: 0.14,
    jitter_state: 'fresh',
    tcp_retrans_pct: 0.02,
    tcp_state: 'fresh',
    dropped_pps: 0,
    drops_state: 'fresh',
    threat_anomalies_24h: 0,
    threat_state: 'fresh',
  },
  topology_preview: {
    mesh_state: 'ACTIVE MESH',
    state: 'fresh',
    nodes: [{ id: 1, label: 'CORE-R01', device_type: 'router', status: 'up' }],
    links: [],
  },
  recent_logs: {
    state: 'fresh',
    items: [
      { id: 9042, code: 'EVT-9042', severity: 'critical', event_class: 'bgp', hostname: 'Core-Router-01', app_name: 'bgpd', message: 'BGP session re-established', occurred_at: '2026-12-08T14:28:12.000Z' },
    ],
  },
  platform: { cpu_pct: 24.3, cpu_cores: 12, cpu_state: 'fresh', redis_used_bytes: 1.2 * 1024 ** 3, redis_max_bytes: 16 * 1024 ** 3, redis_state: 'fresh' },
};

describe('PG-1 OverviewPage (T-110)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v1/overview')) return { data: SAMPLE_OVERVIEW };
      if (url === '/api/v1/alert-rules') {
        return {
          data: {
            items: [
              { id: 1, name: 'Device Unreachable (ICMP)', rule_type: 'device_down', scope: 'all', severity: 'critical', priority: 'P1', params: { consecutive_count: 3 }, is_enabled: true, impact_note: null },
            ],
          },
        };
      }
      return { data: {} };
    });
  });

  it('renders all 30 OV-01..OV-30 data-dm elements and opens the Alert Thresholds drawer (OV-30 / UA-14)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <OverviewPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('GLOBAL OPERATIONS CONSOLE')).toBeInTheDocument());

    for (let i = 1; i <= 30; i += 1) {
      const id = `OV-${String(i).padStart(2, '0')}`;
      expect(container.querySelector(`[data-dm="${id}"]`), `missing ${id}`).not.toBeNull();
    }

    expect(screen.getByText('97.0')).toBeInTheDocument();
    expect(screen.getByText('58')).toBeInTheDocument();

    // Open Thresholds drawer (OV-30 / UA-14)
    fireEvent.click(container.querySelector('[data-dm="OV-30"]')!);
    await waitFor(() => expect(screen.getByText('Alert Thresholds & Rules')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('Device Unreachable (ICMP)')).toBeInTheDocument());
  });
});
