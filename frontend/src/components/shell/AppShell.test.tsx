import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { AppShell } from './AppShell';
import { AuthProvider, useAuth } from '../../app/AuthContext';
import LoginPage from '../../pages/login';
import { DataStateChip, ModeBadge } from '../ui/primitives';
import { ToastViewport } from '../ui/overlays';
import { median } from '../../lib/socket';
import { api, getAccessToken, refreshSession, setAccessToken } from '../../lib/api';
import {
  apiErrorMessage,
  dismissToast,
  formatBps,
  formatBpsShort,
  formatBytes,
  formatClock,
  formatCount,
  formatDurationSec,
  formatElapsed,
  formatHmsClock,
  formatLatencyMs,
  formatPps,
  formatStaleAge,
  formatTimeShort,
  formatTimestampMs,
  formatUptime,
  getInitials,
  pushToast,
  subscribeToasts,
} from '../../lib/format';
import type { User } from '../../lib/schemas';

vi.mock('../../app/providers', () => ({
  useRealtime: () => ({
    connectionState: 'connected',
    rttMs: 14,
    criticalOpenCount: 2,
    liveHealth: null,
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setAccessToken(null);
});

const demoUser: User = {
  id: 1,
  username: 'alex.rivera',
  email: 'alex.rivera@noc.demo',
  role: 'admin',
  display_name: 'Alex Rivera',
  job_title: 'NOC Lead',
  is_active: true,
  last_login_at: null,
};

describe('AppShell Sidebar & Topbar states (T-019, DESIGN §3)', () => {
  it('renders 6 navigation routes and displays critical dot only when alerts > 0', () => {
    const { rerender } = render(
      <MemoryRouter initialEntries={['/']}>
        <Sidebar user={demoUser} criticalOpenCount={0} />
      </MemoryRouter>
    );

    expect(screen.getByText('NOC')).toBeInTheDocument();
    for (const label of ['Overview', 'Devices', 'Topology', 'Logs', 'Alerts', 'Settings']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('alerts-critical-dot')).not.toBeInTheDocument();
    expect(screen.getByText('AR')).toBeInTheDocument();

    rerender(
      <MemoryRouter initialEntries={['/alerts']}>
        <Sidebar user={demoUser} criticalOpenCount={4} />
      </MemoryRouter>
    );
    expect(screen.getByTestId('alerts-critical-dot')).toBeInTheDocument();
  });

  it('renders breadcrumb, Live Sync states, RTT, UTC clock, SYS pill, mode badge & avatar menu', () => {
    const onLogout = vi.fn();
    const onMenuOpenChange = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <Topbar
          breadcrumb={['NOC-NET', 'GLOBAL-GRID', 'PRIMARY_CLUSTER']}
          connectionState="connected"
          rttMs={12}
          timeZone="UTC"
          clockOffsetMs={0}
          sysStatus="NOMINAL"
          sysReasons={[]}
          dataMode="demo"
          user={demoUser}
          menuOpen={false}
          onMenuOpenChange={onMenuOpenChange}
          onLogout={onLogout}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('NOC-NET')).toBeInTheDocument();
    expect(screen.getByText('PRIMARY_CLUSTER')).toBeInTheDocument();
    expect(screen.getByText('Live Sync')).toBeInTheDocument();
    expect(screen.getByText('12ms')).toBeInTheDocument();
    expect(screen.getByText('SYS NOMINAL')).toBeInTheDocument();
    expect(screen.getByText('DEMO DATA')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Query node, ASN, IP/i)).toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <Topbar
          breadcrumb={['NOC-NET', 'GLOBAL-GRID', 'PRIMARY_CLUSTER']}
          connectionState="offline"
          rttMs={null}
          timeZone="UTC"
          clockOffsetMs={0}
          sysStatus="DEGRADED"
          sysReasons={['redis unavailable']}
          dataMode="live"
          user={demoUser}
          menuOpen={true}
          onMenuOpenChange={onMenuOpenChange}
          onLogout={onLogout}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Offline')).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.getByText('SYS DEGRADED')).toBeInTheDocument();
    expect(screen.getByText('LIVE')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Sign out'));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it('renders honest DataStateChip copy per DESIGN §4.4 and hides when fresh', () => {
    const { container } = render(
      <div>
        <DataStateChip state="fresh" />
        <DataStateChip state="no_data" />
        <DataStateChip state="unsupported" />
        <DataStateChip state="not_configured" />
        <DataStateChip state="collector_disconnected" />
        <DataStateChip state="error" />
        <DataStateChip state="stale" />
        <ModeBadge mode="demo" />
      </div>
    );
    expect(container.querySelector('[data-state="fresh"]')).toBeNull();
    expect(screen.getByText('NO DATA')).toBeInTheDocument();
    expect(screen.getByText('UNSUPPORTED')).toBeInTheDocument();
    expect(screen.getByText('NOT CONFIGURED')).toBeInTheDocument();
    expect(screen.getByText('COLLECTOR OFFLINE')).toBeInTheDocument();
    expect(screen.getByText('COLLECTION ERROR')).toBeInTheDocument();
    expect(screen.getByText('STALE')).toBeInTheDocument();
  });

  it('stores access token strictly in memory (never browser storage) and computes RTT median (R-SEC-05)', () => {
    setAccessToken('mem-token-abc');
    expect(getAccessToken()).toBe('mem-token-abc');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    setAccessToken(null);
    expect(getAccessToken()).toBeNull();

    expect(median([])).toBeNull();
    expect(median([18, 9, 12, 25, 11])).toBe(12);
    expect(median([10, 20])).toBe(15);
  });

  it('Topbar `/` shortcut opens global search, queries /api/v1/search, and Escape closes it', async () => {
    const getSpy = vi.spyOn(api, 'get').mockResolvedValue({
      data: {
        devices: [{ id: 1, code: 'DEV-001', name: 'Core-Router-01', ip_address: '10.0.0.1', status: 'up' }],
        alerts: [{ id: 4019, code: 'ALT-4019', severity: 'critical', title: 'Ping unreachable' }],
        events: [],
      },
    } as never);
    const onMenuOpenChange = vi.fn();

    render(
      <MemoryRouter initialEntries={['/']}>
        <Topbar
          breadcrumb={['NOC-NET', 'GLOBAL-GRID', 'PRIMARY_CLUSTER']}
          connectionState="connected"
          rttMs={11}
          timeZone="UTC"
          clockOffsetMs={0}
          sysStatus="NOMINAL"
          sysReasons={[]}
          dataMode="demo"
          user={demoUser}
          menuOpen={false}
          onMenuOpenChange={onMenuOpenChange}
          onLogout={vi.fn()}
        />
      </MemoryRouter>
    );

    const input = screen.getByPlaceholderText(/Query node, ASN, IP/i) as HTMLInputElement;
    fireEvent.keyDown(window, { key: '/' });
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'Core' } });
    await waitFor(() => expect(getSpy).toHaveBeenCalledWith('/api/v1/search', { params: { q: 'Core' } }));
    expect(await screen.findByText(/Core-Router-01/)).toBeInTheDocument();
    expect(screen.getByText(/ALT-4019/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onMenuOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('AuthProvider + LoginPage + AppShell enforce login, error display, in-memory token, settings theme & logout', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(axios, 'post').mockRejectedValueOnce(new Error('no cookie'));
    vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url === '/api/meta') {
        return { data: { data_mode: 'demo', version: '1.0.0', revision: 5, server_time: new Date().toISOString() } } as never;
      }
      if (url === '/api/v1/settings') {
        return {
          data: {
            revision: 5,
            synced: true,
            settings: {
              'general.theme': 'dark',
              'general.breadcrumb': ['NOC-NET', 'GLOBAL-GRID', 'PRIMARY_CLUSTER'],
              'general.timezone': 'UTC',
            },
            integrity: { checksum: 'abc', verified: true },
          },
        } as never;
      }
      if (url === '/api/v1/platform/status') {
        return { data: { status: 'NOMINAL', data_mode: 'demo', reasons: [], as_of: new Date().toISOString() } } as never;
      }
      return { data: {} } as never;
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url: string, body?: unknown) => {
      if (url === '/api/auth/login') {
        const b = body as { password?: string };
        if (b?.password === 'wrong') {
          throw Object.assign(new Error('Invalid credentials'), {
            isAxiosError: true,
            response: { status: 401, data: { success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid credentials' } },
          });
        }
        return {
          data: { access_token: 'tok-live-mem-123', token_type: 'Bearer', expires_in: 900, user: demoUser },
        } as never;
      }
      if (url === '/api/auth/logout') return { data: { ok: true } } as never;
      return { data: {} } as never;
    });

    function ProbeAuth() {
      const a = useAuth();
      return <div data-testid="probe-user">{a.user ? a.user.username : 'anon'}</div>;
    }

    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/login']}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/" element={<AppShell />}>
                <Route index element={<ProbeAuth />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    );

    expect(await screen.findByText('NOC Console')).toBeInTheDocument();
    expect(screen.queryByText(/Register/i)).not.toBeInTheDocument(); // OQ-01: public registration removed

    fireEvent.change(screen.getByLabelText(/Operator Email/i), { target: { value: 'alex.rivera@noc.demo' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Invalid credentials/i);

    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'DemoNoc!2026#Pass' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
    expect(await screen.findByTestId('probe-user')).toHaveTextContent('alex.rivera');
    expect(getAccessToken()).toBe('tok-live-mem-123');
    expect(window.localStorage.length).toBe(0);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    // Open avatar menu & sign out -> verifies CSRF header & memory token cleared
    fireEvent.click(screen.getByRole('button', { name: /Profile and sign out/i }));
    fireEvent.click(await screen.findByText('Sign out'));
    await waitFor(() => expect(getAccessToken()).toBeNull());
    expect(postSpy).toHaveBeenCalledWith('/api/auth/logout', {}, { headers: { 'X-Requested-With': 'noc' } });
  });

  it('refreshSession deduplicates concurrent refreshes and handles formatting/toast utilities', async () => {
    const axiosPost = vi.spyOn(axios, 'post').mockResolvedValue({
      data: { access_token: 'refreshed-tok', token_type: 'Bearer', expires_in: 900, user: demoUser },
    } as never);

    const [r1, r2] = await Promise.all([refreshSession(), refreshSession()]);
    expect(axiosPost).toHaveBeenCalledTimes(1);
    expect(r1?.access_token).toBe('refreshed-tok');
    expect(r2?.access_token).toBe('refreshed-tok');

    expect(getInitials(null)).toBe('??');
    expect(getInitials('noc')).toBe('NO');
    expect(getInitials('Alex Rivera')).toBe('AR');
    expect(formatClock(Date.UTC(2026, 11, 15, 14, 5, 9), 'UTC')).toContain('14:05:09');
    expect(formatClock(Date.UTC(2026, 11, 15, 14, 5, 9), 'Invalid/Zone')).toBe('14:05:09 UTC');
    expect(formatBps(null)).toBe('—');
    expect(formatBps(2.5e9)).toBe('2.50 Gbps');
    expect(formatBps(15e9)).toBe('15.0 Gbps');
    expect(formatBps(450e6)).toBe('450 Mbps');
    expect(formatBps(12e3)).toBe('12.0 Kbps');
    expect(formatBps(400)).toBe('400 bps');
    expect(formatBpsShort(1.5e9)).toBe('1.5 Gbps');
    expect(formatBpsShort(650e6)).toBe('650 Mbps');
    expect(formatBpsShort(5000)).toBe('5 Kbps');
    expect(formatPps(2.2e6)).toBe('2.20 Mpps');
    expect(formatPps(12500)).toBe('12.5 Kpps');
    expect(formatPps(42)).toBe('42 pps');
    expect(formatBytes(1.5 * 1024 ** 4)).toBe('1.50 TB');
    expect(formatBytes(2 * 1024 ** 3)).toBe('2.0 GB');
    expect(formatBytes(5 * 1024 ** 2)).toBe('5.0 MB');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatLatencyMs(14.6)).toBe('15 ms');
    expect(formatLatencyMs(0.45)).toBe('0.45 ms');
    expect(formatLatencyMs(3.2)).toBe('3.2 ms');
    expect(formatCount(1420)).toBe('1,420');
    expect(formatStaleAge(new Date(Date.now() - 30000).toISOString())).toMatch(/s$/);
    expect(formatStaleAge(new Date(Date.now() - 300000).toISOString())).toBe('5m');
    expect(formatStaleAge(new Date(Date.now() - 7200000).toISOString())).toBe('2h');
    expect(formatUptime(90061, 'up')).toBe('1d 1h 1m');
    expect(formatUptime(100, 'down')).toBe('0m (Offline)');
    expect(formatElapsed(90000)).toBe('1d 1h');
    expect(formatElapsed(3700)).toBe('1h 01m');
    expect(formatElapsed(258)).toBe('04m 18s');
    expect(formatHmsClock(3661)).toBe('01:01:01');
    expect(formatTimeShort('2026-12-15T14:05:09.123Z')).toBe('14:05:09');
    expect(formatTimestampMs('2026-12-15T14:05:09.123Z')).toBe('14:05:09.123');
    expect(formatDurationSec(765)).toBe('12m 45s');
    expect(formatDurationSec(3720)).toBe('1h 2m');
    expect(apiErrorMessage({ response: { data: { message: 'Denied' } } })).toBe('Denied');
    expect(apiErrorMessage(new Error('Boom'))).toBe('Boom');
    expect(apiErrorMessage(null, 'Fallback')).toBe('Fallback');

    const observed: number[] = [];
    const unsub = subscribeToasts((items) => observed.push(items.length));
    render(<ToastViewport />);
    act(() => pushToast('Saved config', 'success', 60000));
    expect(screen.getByText('Saved config')).toBeInTheDocument();
    act(() => dismissToast(1));
    unsub();
    expect(observed.some((n) => n >= 1)).toBe(true);
  });
});
