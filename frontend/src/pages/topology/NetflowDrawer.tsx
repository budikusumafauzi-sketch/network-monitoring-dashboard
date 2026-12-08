import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { FreshnessState } from '../../lib/schemas';
import { apiErrorMessage, formatBytes, formatCount, formatTimeShort } from '../../lib/format';
import { Badge, DataStateChip, Skeleton } from '../../components/ui/primitives';
import { Drawer } from '../../components/ui/overlays';

interface FlowDiagResponse {
  meta: { data_mode: 'demo' | 'live'; as_of: string; freshness: FreshnessState };
  window_hours: number;
  collectors: Array<{ collector_type: string; instance_id: string; status: string; last_data_at: string | null }>;
  top_talkers: Array<{ src_ip: string; dst_ip: string; protocol: number; total_bytes: number; total_packets: number; flow_count: number }>;
  items: Array<{
    id: number;
    exporter_ip: string;
    exporter_name: string | null;
    flow_type: string;
    src_ip: string;
    dst_ip: string;
    src_port: number;
    dst_port: number;
    protocol: number;
    bytes: number;
    packets: number;
    received_at: string;
  }>;
}

const PROTO_NAME: Record<number, string> = { 1: 'ICMP', 6: 'TCP', 17: 'UDP', 47: 'GRE', 50: 'ESP', 89: 'OSPF' };

/**
 * Raw NetFlow / IPFIX / sFlow Diagnostics drawer (DESIGN TP-15, UA-7, OQ-06, 560 px).
 */
export function NetflowDrawer({
  open,
  deviceId,
  onClose,
}: {
  open: boolean;
  deviceId?: number | null;
  onClose: () => void;
}) {
  const q = useQuery({
    queryKey: ['topology', 'flows', deviceId ?? 'all'] as const,
    enabled: open,
    queryFn: async () => {
      const params: Record<string, string | number> = { limit: 100, hours: 24 };
      if (deviceId) params.device = deviceId;
      const res = await api.get<FlowDiagResponse>('/api/v1/topology/flows', { params });
      return res.data;
    },
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={560}
      dm="UA-7"
      title="Raw NetFlow / IPFIX / sFlow Diagnostics"
      subtitle={deviceId ? `Filtered to exporter device #${deviceId} · last 24h` : 'Latest 100 decoded flow records · last 24h'}
      headerRight={q.data && <DataStateChip state={q.data.meta.freshness} asOf={q.data.meta.as_of} source="TrafficFlows" />}
    >
      {q.isLoading && (
        <div style={{ display: 'grid', gap: 10 }}>
          <Skeleton height={60} />
          <Skeleton height={160} />
        </div>
      )}
      {q.isError && <div className="noc-alert-banner">{apiErrorMessage(q.error)}</div>}
      {q.data && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {q.data.top_talkers.length > 0 && (
            <section>
              <div className="noc-micro" style={{ marginBottom: 8 }}>TOP TALKERS (BY VOLUME)</div>
              <div style={{ display: 'grid', gap: 6 }}>
                {q.data.top_talkers.slice(0, 5).map((t, idx) => (
                  <div key={`${t.src_ip}-${t.dst_ip}-${idx}`} className="dv-mini-row noc-mono" style={{ fontSize: 11 }}>
                    <span style={{ color: 'var(--accent-soft)' }}>{t.src_ip}</span>
                    <span style={{ color: 'var(--text-muted)' }}>→</span>
                    <span>{t.dst_ip}</span>
                    <Badge tone="info">{PROTO_NAME[t.protocol] || `P${t.protocol}`}</Badge>
                    <span style={{ marginLeft: 'auto', fontWeight: 600 }}>{formatBytes(t.total_bytes)}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section>
            <div className="noc-micro" style={{ marginBottom: 8 }}>RECENT FLOW RECORDS ({q.data.items.length})</div>
            {q.data.items.length === 0 ? (
              <div className="noc-chart-empty" style={{ height: 110 }}>
                No NetFlow/IPFIX/sFlow exporter packets recorded yet.
              </div>
            ) : (
              <div className="noc-table-wrap">
                <table className="noc-table" style={{ fontSize: 11 }}>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Src → Dst</th>
                      <th>Proto</th>
                      <th className="noc-num">Bytes</th>
                      <th className="noc-num">Pkts</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.items.map((fl) => (
                      <tr key={fl.id}>
                        <td className="noc-mono" style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                          {formatTimeShort(fl.received_at)}
                        </td>
                        <td className="noc-mono">
                          <div>{fl.src_ip}:{fl.src_port}</div>
                          <div style={{ color: 'var(--text-muted)' }}>→ {fl.dst_ip}:{fl.dst_port}</div>
                        </td>
                        <td>
                          <Badge tone="neutral">{PROTO_NAME[fl.protocol] || String(fl.protocol)}</Badge>
                        </td>
                        <td className="noc-num">{formatBytes(fl.bytes)}</td>
                        <td className="noc-num">{formatCount(fl.packets)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
