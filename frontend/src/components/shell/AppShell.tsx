import { useEffect, useState } from 'react';
import { Outlet, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../../app/AuthContext';
import { useRealtime } from '../../app/providers';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import { PlatformStatusSchema, SettingsResponseSchema } from '../../lib/schemas';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { Button } from '../ui/primitives';

const DEFAULT_BREADCRUMB: [string, string, string] = [
  'NOC-NET',
  'GLOBAL-GRID',
  'PRIMARY_CLUSTER',
];

export function AppShell() {
  const navigate = useNavigate();
  const { user, meta, clockOffsetMs, logout, sessionExpired, clearSessionExpired } = useAuth();
  const { connectionState, rttMs, criticalOpenCount, liveHealth } = useRealtime();
  const [menuOpen, setMenuOpen] = useState(false);

  const settingsQ = useQuery({
    queryKey: queryKeys.settings,
    queryFn: async () => {
      const res = await api.get('/api/v1/settings');
      return SettingsResponseSchema.parse(res.data);
    },
    enabled: Boolean(user),
    staleTime: 30000,
  });

  const statusQ = useQuery({
    queryKey: queryKeys.platformStatus,
    queryFn: async () => {
      const res = await api.get('/api/v1/platform/status');
      return PlatformStatusSchema.parse(res.data);
    },
    enabled: Boolean(user),
    refetchInterval: 30000,
  });

  const rawTheme = settingsQ.data?.settings['general.theme'];
  const theme = rawTheme === 'light' ? 'light' : 'dark';
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const rawCrumb = settingsQ.data?.settings['general.breadcrumb'];
  const breadcrumb: [string, string, string] =
    Array.isArray(rawCrumb) && rawCrumb.length === 3 && rawCrumb.every((c) => typeof c === 'string')
      ? [rawCrumb[0], rawCrumb[1], rawCrumb[2]]
      : DEFAULT_BREADCRUMB;

  const rawTz = settingsQ.data?.settings['general.timezone'];
  const timeZone = typeof rawTz === 'string' && rawTz ? rawTz : 'UTC';

  const sysStatus = liveHealth?.status ?? statusQ.data?.status ?? 'NOMINAL';
  const sysReasons = liveHealth?.reasons ?? statusQ.data?.reasons ?? [];

  const handleLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  return (
    <div className="noc-shell">
      <Sidebar
        user={user}
        criticalOpenCount={criticalOpenCount}
        onAvatarClick={() => setMenuOpen((prev) => !prev)}
      />

      <div className="noc-shell__body">
        <Topbar
          breadcrumb={breadcrumb}
          connectionState={connectionState}
          rttMs={rttMs}
          timeZone={timeZone}
          clockOffsetMs={clockOffsetMs}
          sysStatus={sysStatus}
          sysReasons={sysReasons}
          dataMode={meta?.data_mode ?? statusQ.data?.data_mode ?? null}
          user={user}
          menuOpen={menuOpen}
          onMenuOpenChange={setMenuOpen}
          onLogout={handleLogout}
        />

        <main className="noc-main">
          <Outlet />
        </main>
      </div>

      {sessionExpired && (
        <div className="noc-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="sess-exp-title">
          <div className="noc-modal">
            <h2 id="sess-exp-title" style={{ margin: '0 0 8px', fontSize: 18 }}>
              Session Expired
            </h2>
            <p style={{ margin: '0 0 18px', color: 'var(--text-muted)', fontSize: 13.5 }}>
              Your authentication session timed out due to inactivity or token rotation. Sign in
              again to resume real-time monitoring.
            </p>
            <Button
              variant="primary"
              style={{ width: '100%' }}
              onClick={() => {
                clearSessionExpired();
                navigate('/login', { replace: true });
              }}
            >
              Return to Sign In
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
