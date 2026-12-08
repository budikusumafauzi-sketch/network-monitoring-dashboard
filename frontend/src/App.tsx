import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppProviders } from './app/providers';
import { useAuth } from './app/AuthContext';
import { AppShell } from './components/shell/AppShell';
import { Skeleton } from './components/ui/primitives';
import { ToastViewport } from './components/ui/overlays';

const LoginPage = lazy(() => import('./pages/login'));
const OverviewPage = lazy(() => import('./pages/overview'));
const DevicesPage = lazy(() =>
  import('./pages/placeholders/PagePlaceholder').then((m) => ({ default: m.DevicesPlaceholder }))
);
const TopologyPage = lazy(() =>
  import('./pages/placeholders/PagePlaceholder').then((m) => ({ default: m.TopologyPlaceholder }))
);
const LogsPage = lazy(() =>
  import('./pages/placeholders/PagePlaceholder').then((m) => ({ default: m.LogsPlaceholder }))
);
const AlertsPage = lazy(() =>
  import('./pages/placeholders/PagePlaceholder').then((m) => ({ default: m.AlertsPlaceholder }))
);
const SettingsPage = lazy(() =>
  import('./pages/placeholders/PagePlaceholder').then((m) => ({ default: m.SettingsPlaceholder }))
);

function RouteFallback() {
  return (
    <div style={{ padding: 24, display: 'grid', gap: 16 }}>
      <Skeleton width="30%" height={24} />
      <Skeleton width="100%" height={180} />
    </div>
  );
}

function RequireAuth({ children }: { children: JSX.Element }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <div className="noc-login">
        <div style={{ width: 260, display: 'grid', gap: 12 }}>
          <div className="noc-micro" style={{ textAlign: 'center' }}>
            Initializing NOC Session…
          </div>
          <Skeleton height={8} />
        </div>
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/login" state={{ from: location.pathname }} replace />;
  }
  return children;
}

export function AppRoutes() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route
          path="/"
          element={
            <RequireAuth>
              <AppShell />
            </RequireAuth>
          }
        >
          <Route index element={<OverviewPage />} />
          <Route path="devices" element={<DevicesPage />} />
          <Route path="topology" element={<TopologyPage />} />
          <Route path="logs" element={<LogsPage />} />
          <Route path="alerts" element={<AlertsPage />} />
          <Route path="settings" element={<SettingsPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}

export default function App() {
  return (
    <AppProviders>
      <BrowserRouter>
        <AppRoutes />
        <ToastViewport />
      </BrowserRouter>
    </AppProviders>
  );
}
