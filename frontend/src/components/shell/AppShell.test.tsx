import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { DataStateChip, ModeBadge } from '../ui/primitives';
import { median } from '../../lib/socket';
import { getAccessToken, setAccessToken } from '../../lib/api';
import type { User } from '../../lib/schemas';

afterEach(() => {
  cleanup();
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
});
