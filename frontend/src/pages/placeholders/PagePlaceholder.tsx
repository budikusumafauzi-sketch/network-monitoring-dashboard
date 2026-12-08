import { Card, DataStateChip } from '../../components/ui/primitives';

export interface PlaceholderSpec {
  code: string;
  dm: string;
  title: string;
  subtitle: string;
  taskRef: string;
}

export function PagePlaceholder({ spec }: { spec: PlaceholderSpec }) {
  return (
    <div data-dm={spec.dm} style={{ display: 'grid', gap: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div>
          <div className="noc-micro">{spec.code} • P0 Foundation Shell</div>
          <h1 style={{ margin: '4px 0 0', fontSize: 22, fontWeight: 500 }}>{spec.title}</h1>
        </div>
        <DataStateChip
          state="not_configured"
          source="foundation"
          reason={`Full page widgets scheduled in ${spec.taskRef}`}
        />
      </div>

      <Card title={spec.title} subtitle={spec.subtitle}>
        <div
          style={{
            padding: '28px 16px',
            background: 'var(--bg-inset)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-tile)',
            fontFamily: 'var(--font-mono)',
            fontSize: 12,
            color: 'var(--text-muted)',
          }}
        >
          — Route mounted &amp; authenticated. Real telemetry panel implements in {spec.taskRef}.
        </div>
      </Card>
    </div>
  );
}

export const OverviewPlaceholder = () => (
  <PagePlaceholder
    spec={{
      code: 'PG-1',
      dm: 'OV-01',
      title: 'Global Operations Console',
      subtitle: 'Network Overview • Health, Devices, Bandwidth, Topology Preview, Live Events',
      taskRef: 'T-110',
    }}
  />
);

export const DevicesPlaceholder = () => (
  <PagePlaceholder
    spec={{
      code: 'PG-2',
      dm: 'DV-02',
      title: 'Device List: Core Network',
      subtitle: 'Inventory table, filter chips, pagination, exports, details drawer',
      taskRef: 'T-111',
    }}
  />
);

export const TopologyPlaceholder = () => (
  <PagePlaceholder
    spec={{
      code: 'PG-3',
      dm: 'TP-01',
      title: 'Network Topology Map',
      subtitle: 'Interactive React Flow graph, Topology Matrix, NetFlow diagnostics drawer',
      taskRef: 'T-112',
    }}
  />
);

export const LogsPlaceholder = () => (
  <PagePlaceholder
    spec={{
      code: 'PG-4',
      dm: 'LG-01',
      title: 'Live Logs: All Systems',
      subtitle: 'Streaming syslog & Pino warn+ logs, Inspector, Ingestion Velocity chart',
      taskRef: 'T-113',
    }}
  />
);

export const AlertsPlaceholder = () => (
  <PagePlaceholder
    spec={{
      code: 'PG-5',
      dm: 'AL-01',
      title: 'Live Alerts Dashboard',
      subtitle: 'Alert Distribution, MTTR, Triggered Incidents (Active/History), Spike Curve',
      taskRef: 'T-114',
    }}
  />
);

export const SettingsPlaceholder = () => (
  <PagePlaceholder
    spec={{
      code: 'PG-6',
      dm: 'ST-01',
      title: 'Configuration Console',
      subtitle: 'Global settings, retention, discovery, RBAC, alerts, notification channels, SLA',
      taskRef: 'T-115',
    }}
  />
);
