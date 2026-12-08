import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import type { FreshnessState } from '../../lib/schemas';
import {
  apiErrorMessage,
  formatCount,
  formatUptime,
  pushToast,
  triggerBlobDownload,
} from '../../lib/format';
import { useAuth } from '../../app/AuthContext';
import { Button, DataStateChip, Icon, Skeleton, StatusPill } from '../../components/ui/primitives';
import { DeviceDrawer } from './DeviceDrawer';
import { DeviceModal, type EditableDevice } from './DeviceModal';

interface DeviceRow {
  id: number;
  code: string;
  name: string;
  ip_address: string;
  device_type: 'router' | 'switch' | 'firewall' | 'access_point' | 'server';
  device_subtype: 'storage' | 'database' | 'application' | null;
  vendor: string | null;
  model: string | null;
  firmware_version: string | null;
  location: string | null;
  is_monitored: boolean;
  is_key_device: boolean;
  snmp_enabled: boolean;
  state?: {
    status: 'up' | 'down' | 'warning' | 'unknown';
    last_rtt_ms: number | null;
    uptime_seconds: number | null;
    uptime_sampled_at: string | null;
    error_code: string | null;
  } | null;
}

interface DevicesListRes {
  items: DeviceRow[];
  chips: {
    total: number;
    up: number;
    down: number;
    warning: number;
    critical: number;
    routers: number;
    switches: number;
    servers: number;
    access_points: number;
  };
  page: number;
  limit: number;
  total: number;
}

interface DevicesSummaryRes {
  meta: { as_of: string; freshness: FreshnessState };
  crumbs?: string[];
  health?: { value: number | null; label: string; state: FreshnessState };
  counts: DevicesListRes['chips'];
  telemetry: { avg_rtt_ms: number | null };
  cards?: {
    psu: { redundant: number; reporting: number; total: number; state: FreshnessState };
    firmware: { compliance_pct: number | null; core_pct: number | null; edge_pct: number | null; state: FreshnessState };
    tickets: number;
  };
}

function deviceTypeBadge(type: DeviceRow['device_type'], sub: DeviceRow['device_subtype']): { icon: string; label: string } {
  if (type === 'router') return { icon: 'router', label: 'Router' };
  if (type === 'switch') return { icon: 'hub', label: 'Switch' };
  if (type === 'firewall') return { icon: 'security', label: 'Security Gateway' };
  if (type === 'access_point') return { icon: 'wifi', label: 'Access Point' };
  if (sub === 'storage') return { icon: 'storage', label: 'Storage Server' };
  if (sub === 'database') return { icon: 'database', label: 'Database Server' };
  if (sub === 'application') return { icon: 'dns', label: 'App Server' };
  return { icon: 'dns', label: 'Server' };
}

function buildPageRange(current: number, totalPages: number): Array<number | '…'> {
  if (totalPages <= 5) return Array.from({ length: totalPages }, (_, i) => i + 1);
  if (current <= 3) return [1, 2, 3, '…', totalPages];
  if (current >= totalPages - 2) return [1, '…', totalPages - 2, totalPages - 1, totalPages];
  return [1, '…', current, '…', totalPages];
}

/**
 * PG-2 Device List: Core Network (DESIGN §6.1, DV-01…DV-22, UA-6 drawer).
 */
export default function DevicesPage() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const searchRef = useRef<HTMLInputElement>(null);

  const initialChip = searchParams.get('status') || searchParams.get('chip') || 'all';
  const initialSelected = searchParams.get('device') ? Number(searchParams.get('device')) : null;

  const [chip, setChip] = useState<string>(initialChip);
  const [rawSearch, setRawSearch] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [sort, setSort] = useState('id');
  const [order, setOrder] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(10);
  const [drawerId, setDrawerId] = useState<number | null>(initialSelected);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<EditableDevice | null>(null);

  const isAdmin = user?.role === 'admin';
  const canExport = user?.role === 'admin' || user?.role === 'operator';

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedQ(rawSearch.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [rawSearch]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA' &&
        document.activeElement?.tagName !== 'SELECT'
      ) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const queryParams = useMemo(
    () => ({
      page,
      limit,
      sort,
      order,
      ...(chip !== 'all' ? { chip } : {}),
      ...(debouncedQ ? { q: debouncedQ } : {}),
    }),
    [page, limit, sort, order, chip, debouncedQ]
  );

  // One data fetch per page/filter change (T-111 AC)
  const listQ = useQuery({
    queryKey: queryKeys.devices(queryParams),
    queryFn: async () => {
      const res = await api.get<DevicesListRes>('/api/v1/devices', { params: queryParams });
      return res.data;
    },
  });

  const sumQ = useQuery({
    queryKey: ['devices', 'summary'] as const,
    queryFn: async () => {
      const res = await api.get<DevicesSummaryRes>('/api/v1/devices/summary');
      return res.data;
    },
    staleTime: 10000,
  });

  const toggleMonMut = useMutation({
    mutationFn: async ({ id, is_monitored }: { id: number; is_monitored: boolean }) =>
      api.patch(`/api/v1/devices/${id}`, { is_monitored }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['devices'] });
      pushToast('Device monitoring state updated.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err), 'error'),
  });

  const deleteMut = useMutation({
    mutationFn: async (id: number) => api.delete(`/api/v1/devices/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['devices'] });
      qc.invalidateQueries({ queryKey: ['overview'] });
      pushToast('Device removed from inventory.', 'info');
    },
    onError: (err) => pushToast(apiErrorMessage(err), 'error'),
  });

  const handleSort = (col: string) => {
    if (sort === col) setOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(col);
      setOrder('asc');
    }
    setPage(1);
  };

  const handleExport = async (fmt: 'csv' | 'json') => {
    try {
      const res = await api.get(`/api/v1/devices/export?format=${fmt}`, { responseType: 'blob' });
      triggerBlobDownload(res.data as Blob, `noc-devices.${fmt}`);
      pushToast(`Exported device inventory (${fmt.toUpperCase()}).`, 'success');
    } catch (err) {
      pushToast(apiErrorMessage(err, 'Export failed'), 'error');
    }
  };

  const openDrawer = (id: number) => {
    setDrawerId(id);
    setSearchParams((prev) => {
      const n = new URLSearchParams(prev);
      n.set('device', String(id));
      return n;
    }, { replace: true });
  };

  const closeDrawer = () => {
    setDrawerId(null);
    setSearchParams((prev) => {
      const n = new URLSearchParams(prev);
      n.delete('device');
      return n;
    }, { replace: true });
  };

  const chips = listQ.data?.chips || sumQ.data?.counts || {
    total: 0, up: 0, down: 0, warning: 0, critical: 0, routers: 0, switches: 0, servers: 0, access_points: 0,
  };
  const items = listQ.data?.items || [];
  const totalFiltered = listQ.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / limit));
  const startRow = totalFiltered === 0 ? 0 : (page - 1) * limit + 1;
  const endRow = Math.min(totalFiltered, page * limit);
  const crumbs = sumQ.data?.crumbs || ['AS64512', 'INFRA-VLAN-10', 'CORE_SWITCH_FABRIC'];
  const healthVal = sumQ.data?.health?.value ?? null;
  const avgRtt = sumQ.data?.telemetry?.avg_rtt_ms ?? null;
  const cards = sumQ.data?.cards;

  return (
    <div className="noc-page dv-page">
      {/* Header Row (DV-01..DV-05) */}
      <header className="dv-header">
        <div>
          <div className="dv-crumb noc-mono" data-dm="DV-01">
            <span>{crumbs[0]}</span>
            <span className="dv-crumb__sep">/</span>
            <span>{crumbs[1]}</span>
            <span className="dv-crumb__sep">/</span>
            <span style={{ color: 'var(--accent)' }}>{crumbs[2]}</span>
          </div>
          <div className="dv-title-row" data-dm="DV-02">
            <h1 className="dv-title">Device List: Core Network</h1>
            <span className="dv-count-pill noc-mono">{formatCount(chips.total)} Devices Found</span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="dv-kpi-strip">
            <div className="dv-kpi-cell" data-dm="DV-03">
              <span className="noc-micro" style={{ fontSize: 9.5 }}>NETWORK HEALTH</span>
              <span className="dv-kpi-cell__val noc-mono" style={{ color: 'var(--accent)' }}>
                {healthVal !== null ? `${healthVal.toFixed(1)}%` : '—'}
              </span>
            </div>
            <div className="dv-kpi-cell" data-dm="DV-04">
              <span className="noc-micro" style={{ fontSize: 9.5 }}>AVG RTT</span>
              <span className="dv-kpi-cell__val noc-mono">
                {avgRtt !== null ? `${avgRtt.toFixed(2)} ms` : '—'}
              </span>
            </div>
            <div className="dv-kpi-cell" data-dm="DV-05">
              <span className="noc-micro" style={{ fontSize: 9.5 }}>ANOMALOUS NODES</span>
              <span className="dv-kpi-cell__val noc-mono" style={{ color: chips.down > 0 ? 'var(--sev-critical)' : 'var(--text-primary)' }}>
                {chips.down > 0 && <span className="noc-dot" style={{ background: 'var(--sev-critical)', marginRight: 6 }} />}
                {formatCount(chips.down)} Offline
              </span>
            </div>
          </div>
          {isAdmin && (
            <Button
              variant="primary"
              style={{ height: 38, padding: '0 12px', fontSize: 12 }}
              onClick={() => {
                setEditing(null);
                setModalOpen(true);
              }}
              title="Add monitored device (Admin)"
            >
              <Icon name="add" size={16} /> Add
            </Button>
          )}
        </div>
      </header>

      {/* Search + Chips Toolbar (DV-06..DV-07) */}
      <div className="dv-toolbar">
        <div className="dv-search-box" data-dm="DV-06">
          <Icon name="search" size={17} className="noc-search__icon" />
          <input
            ref={searchRef}
            className="noc-search__input"
            placeholder="Search by device name, IP, or ID..."
            value={rawSearch}
            onChange={(e) => setRawSearch(e.target.value)}
            aria-label="Search devices"
          />
          <span className="noc-search__kbd">/</span>
        </div>

        <div className="dv-chips" data-dm="DV-07" role="group" aria-label="Filter devices">
          {[
            { id: 'all', label: `All (${chips.total})`, dot: null },
            { id: 'up', label: `UP (${chips.up})`, dot: 'var(--accent)' },
            { id: 'down', label: `DOWN (${chips.down})`, dot: 'var(--sev-critical)' },
            { id: 'critical', label: `Critical (${chips.critical})`, dot: null },
            { id: 'routers', label: `Routers (${chips.routers})`, dot: null },
            { id: 'switches', label: `Switches (${chips.switches})`, dot: null },
            { id: 'servers', label: `Servers (${chips.servers})`, dot: null },
            { id: 'access_points', label: `Access Points (${chips.access_points})`, dot: null },
          ].map((c) => (
            <button
              key={c.id}
              type="button"
              aria-pressed={chip === c.id}
              className={`dv-chip noc-mono ${chip === c.id ? 'is-active' : ''}`}
              onClick={() => {
                setChip(c.id);
                setPage(1);
              }}
            >
              {c.dot && <span className="noc-dot" style={{ background: c.dot }} />}
              {c.label}
            </button>
          ))}
        </div>
      </div>

      {/* Main Devices Table (DV-08..DV-16) */}
      <section className="noc-card dv-table-card">
        {listQ.isError && (
          <div className="noc-alert-banner" style={{ margin: 14 }}>
            Failed to load devices: {apiErrorMessage(listQ.error)}
          </div>
        )}
        <div className="noc-table-wrap">
          <table className="noc-table dv-table">
            <thead>
              <tr>
                <th data-dm="DV-08" className="dv-sort-th" onClick={() => handleSort('id')}>DEVICE ID</th>
                <th data-dm="DV-09" className="dv-sort-th" onClick={() => handleSort('name')}>DEVICE NAME &amp; SPEC</th>
                <th data-dm="DV-10" className="dv-sort-th" onClick={() => handleSort('ip_address')}>IP ADDRESS</th>
                <th data-dm="DV-11" className="dv-sort-th" onClick={() => handleSort('device_type')}>TYPE</th>
                <th data-dm="DV-12" className="dv-sort-th" onClick={() => handleSort('location')}>LOCATION / RACK</th>
                <th data-dm="DV-13" className="dv-sort-th" onClick={() => handleSort('status')}>STATUS</th>
                <th data-dm="DV-14" className="dv-sort-th" onClick={() => handleSort('uptime')}>UPTIME</th>
                <th data-dm="DV-15" className="dv-sort-th noc-num" onClick={() => handleSort('latency')}>LATENCY</th>
                <th data-dm="DV-16" style={{ width: 92, textAlign: 'right' }}>ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {listQ.isLoading && items.length === 0 ? (
                Array.from({ length: 6 }).map((_, i) => (
                  <tr key={i}>
                    <td colSpan={9}><Skeleton height={28} /></td>
                  </tr>
                ))
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={9} style={{ textAlign: 'center', padding: 34, color: 'var(--text-muted)' }}>
                    No devices match the current filter.
                  </td>
                </tr>
              ) : (
                items.map((dev) => {
                  const st = dev.state?.status || 'unknown';
                  const isDown = st === 'down';
                  const badge = deviceTypeBadge(dev.device_type, dev.device_subtype);
                  const spec = [dev.vendor, dev.model].filter(Boolean).join(' ');
                  const uptimeTxt = isDown
                    ? dev.state?.error_code === 'UNREACHABLE'
                      ? '0m (No ping)'
                      : '0m (Offline)'
                    : formatUptime(dev.state?.uptime_seconds, st);
                  const latTxt = isDown
                    ? dev.state?.error_code || 'ERR_TIMEOUT'
                    : dev.state?.last_rtt_ms !== null && dev.state?.last_rtt_ms !== undefined
                      ? `${dev.state.last_rtt_ms >= 1 ? Math.round(dev.state.last_rtt_ms) : dev.state.last_rtt_ms.toFixed(1)} ms`
                      : '—';

                  return (
                    <tr
                      key={dev.id}
                      className={`${isDown ? 'is-down' : ''} ${drawerId === dev.id ? 'is-selected' : ''}`.trim()}
                      onClick={() => openDrawer(dev.id)}
                      style={{ cursor: 'pointer' }}
                    >
                      <td className="noc-mono" style={{ color: isDown ? 'var(--sev-critical)' : 'var(--accent)', fontWeight: 600, fontSize: 11.5, whiteSpace: 'nowrap' }}>
                        {dev.code}
                      </td>
                      <td>
                        <div className="dv-dev-name" style={{ color: isDown ? 'var(--sev-critical)' : 'var(--text-primary)' }}>
                          <span>{dev.name}</span>
                          {isDown && (
                            <Icon
                              name={dev.device_type === 'access_point' ? 'wifi_off' : 'warning'}
                              size={15}
                              className="dv-down-glyph"
                            />
                          )}
                        </div>
                        {spec && <div className="dv-dev-spec noc-mono">{spec}</div>}
                      </td>
                      <td className="noc-mono" style={{ color: isDown ? 'var(--sev-critical)' : 'var(--accent-soft)', fontSize: 12 }}>
                        {dev.ip_address}
                      </td>
                      <td>
                        <span className="dv-type-tag">
                          <Icon name={badge.icon} size={14} />
                          <span>{badge.label}</span>
                        </span>
                      </td>
                      <td>
                        {dev.location ? <span className="dv-loc-tag noc-mono">{dev.location}</span> : null}
                      </td>
                      <td><StatusPill status={st} /></td>
                      <td className="noc-mono" style={{ fontSize: 12, color: isDown ? 'var(--sev-critical)' : 'var(--text-primary)' }}>
                        {uptimeTxt}
                      </td>
                      <td className="noc-num" style={{ fontSize: 12, color: isDown ? 'var(--sev-critical)' : 'var(--accent)', fontWeight: isDown ? 600 : 500 }}>
                        {latTxt}
                      </td>
                      <td style={{ textAlign: 'right' }} onClick={(e) => e.stopPropagation()}>
                        <div className="dv-row-actions">
                          <button type="button" className="noc-icon-btn" title="View details" aria-label={`Inspect ${dev.name}`} onClick={() => openDrawer(dev.id)}>
                            <Icon name="visibility" size={16} />
                          </button>
                          {isAdmin && (
                            <>
                              <button
                                type="button"
                                className="noc-icon-btn"
                                title="Edit device"
                                aria-label={`Edit ${dev.name}`}
                                onClick={() => { setEditing(dev); setModalOpen(true); }}
                              >
                                <Icon name="edit" size={15} />
                              </button>
                              <button
                                type="button"
                                className="noc-icon-btn"
                                title={dev.is_monitored ? 'Disable monitoring' : 'Enable monitoring'}
                                aria-label={`Toggle monitoring for ${dev.name}`}
                                onClick={() => toggleMonMut.mutate({ id: dev.id, is_monitored: !dev.is_monitored })}
                              >
                                <Icon name={dev.is_monitored ? 'pause_circle' : 'play_circle'} size={15} />
                              </button>
                              <button
                                type="button"
                                className="noc-icon-btn"
                                title="Delete device"
                                aria-label={`Delete ${dev.name}`}
                                onClick={() => deleteMut.mutate(dev.id)}
                              >
                                <Icon name="delete" size={15} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination & Export Bar (DV-17..DV-19, resolves I-06) */}
        <footer className="dv-pager-bar">
          <div className="dv-pager-info noc-mono" data-dm="DV-17">
            <span>
              Showing {startRow}–{endRow} of {formatCount(totalFiltered)} devices
            </span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 14 }}>
              <span style={{ color: 'var(--text-muted)' }}>Rows:</span>
              <select
                className="noc-input noc-input--sm noc-mono"
                style={{ width: 66, height: 28 }}
                value={limit}
                onChange={(e) => {
                  setLimit(Number(e.target.value));
                  setPage(1);
                }}
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
            </label>
          </div>

          <nav className="dv-pages" data-dm="DV-18" aria-label="Pagination">
            <button type="button" className="dv-page-btn" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} aria-label="Previous page">
              ‹
            </button>
            {buildPageRange(page, totalPages).map((item, idx) =>
              item === '…' ? (
                <span key={`e-${idx}`} className="dv-page-ellipsis">…</span>
              ) : (
                <button
                  key={item}
                  type="button"
                  className={`dv-page-btn noc-mono ${page === item ? 'is-active' : ''}`}
                  aria-current={page === item ? 'page' : undefined}
                  onClick={() => setPage(item)}
                >
                  {item}
                </button>
              )
            )}
            <button type="button" className="dv-page-btn" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)} aria-label="Next page">
              ›
            </button>
          </nav>

          <div style={{ display: 'flex', gap: 8 }} data-dm="DV-19">
            <Button variant="secondary" style={{ height: 32, fontSize: 11.5 }} disabled={!canExport} onClick={() => handleExport('csv')}>
              <Icon name="table_chart" size={14} /> Export CSV
            </Button>
            <Button variant="secondary" style={{ height: 32, fontSize: 11.5 }} disabled={!canExport} onClick={() => handleExport('json')}>
              <Icon name="data_object" size={14} /> Export JSON
            </Button>
          </div>
        </footer>
      </section>

      {/* Bottom 3 Resiliency Info Cards (DV-20..DV-22) */}
      <div className="dv-info-grid">
        <div className="noc-card dv-info-card" data-dm="DV-20">
          <div className="dv-info-icon">
            <Icon name="power" size={20} className="ov-accent-icon" />
          </div>
          <div>
            <div className="dv-info-title">
              Dual-PSU Resiliency
              {cards && <DataStateChip state={cards.psu.state} source="snmp/psu" />}
            </div>
            <div className="dv-info-sub noc-mono">
              {cards && cards.psu.reporting > 0
                ? `${cards.psu.redundant} of ${cards.psu.total} fully redundant circuits active`
                : 'No PSU telemetry reported'}
            </div>
          </div>
        </div>

        <div className="noc-card dv-info-card" data-dm="DV-21">
          <div className="dv-info-icon">
            <Icon name="verified" size={20} className="ov-accent-icon" />
          </div>
          <div>
            <div className="dv-info-title">
              Firmware Compliance
              {cards && <DataStateChip state={cards.firmware.state} source="firmware.baselines" />}
            </div>
            <div className="dv-info-sub noc-mono">
              {cards && cards.firmware.state === 'fresh'
                ? `Latest image: ${cards.firmware.core_pct ?? cards.firmware.compliance_pct}% Core, ${cards.firmware.edge_pct ?? cards.firmware.compliance_pct}% Edge nodes`
                : 'Configure firmware.baselines in Settings'}
            </div>
          </div>
        </div>

        <div className="noc-card dv-info-card" data-dm="DV-22">
          <div className="dv-info-icon is-crit">
            <Icon name="help" size={20} />
          </div>
          <div>
            <div className="dv-info-title">Incident Tickets</div>
            <div className="dv-info-sub noc-mono">
              {formatCount(cards?.tickets ?? 0)} auto-generated tickets pending NOC ACK
            </div>
          </div>
        </div>
      </div>

      <DeviceDrawer
        deviceId={drawerId}
        onClose={closeDrawer}
        isAdmin={isAdmin}
        onEdit={(dev) => {
          setEditing(dev);
          setModalOpen(true);
        }}
      />

      <DeviceModal
        open={modalOpen}
        initial={editing}
        onClose={() => setModalOpen(false)}
      />
    </div>
  );
}
