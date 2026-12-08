import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DevicesPage from './devices';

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
