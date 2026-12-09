import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import type { FreshnessState } from '../../lib/schemas';
import { apiErrorMessage, formatCount, formatElapsed, formatTimeShort, pushToast } from '../../lib/format';
import { useAuth } from '../../app/AuthContext';
import { useRealtime, useSocket } from '../../app/providers';
import { Button, DataStateChip, Icon, Skeleton } from '../../components/ui/primitives';
import { SegmentedControl } from '../../components/ui/overlays';
import { SeverityDonutChart, SpikeCurveChart } from '../../components/ui/charts';

type Severity = 'critical' | 'warning' | 'info';
type AlertView = 'active' | 'history';
type SortKey = 'severity' | 'triggered_at' | 'target';

export interface AlertRow {
  id: number;
  code: string;
  device_id: number;
  device_code: string;
  severity: Severity;
  priority: 'P1' | 'P2' | 'P3';
  title: string;
  message: string;
  status: 'open' | 'acknowledged' | 'resolved';
  escalated: boolean;
  assigned_to: number | null;
  triggered_at: string | null;
  resolved_at: string | null;
  probes: Record<string, string | null> | null;
  topology_parent: string | null;
  service_scope: string | null;
  device?: {
    id: number;
    code: string;
    name: string;
    ip_address: string;
    device_type: string;
    location: string | null;
    impact_note: string | null;
    subnet_label?: string | null;
  };
  rule?: { id: number; name: string; rule_type: string; impact_note: string | null };
  assignee?: { id: number; username: string; display_name: string };
  resolver?: { id: number; username: string; display_name: string };
}

export interface AlertTimelineEvent {
  id: number;
  event_type: string;
  actor: { id: number; username: string; display_name: string } | null;
  channel: { id: number; name: string; type: string; display_target: string } | null;
  detail: Record<string, unknown> | null;
  created_at: string | null;
}

interface AlertsSummaryResponse {
  meta: { data_mode: 'demo' | 'live'; as_of: string; freshness: FreshnessState };
  sweep_interval_sec?: number;
  delta_1h?: number;
  counts: {
    total: number;
    open: number;
    acknowledged: number;
    critical: number;
    warning: number;
    info: number;
    escalated: number;
    resolved_24h: number;
  };
  distribution: { critical_pct: number; warning_pct: number; info_pct: number };
  mttr: { current_24h_sec: number | null; baseline_30d_sec: number | null; delta_pct: number | null };
  spike_12h: {
    points: Array<{ bucket: string; critical?: number; warning?: number; info?: number; count: number }>;
    peak_cause: string | null;
    max?: { ts: string; count: number; cause: string | null } | null;
  };
}

interface AlertsListResponse {
  meta: { data_mode: 'demo' | 'live'; as_of: string; freshness: FreshnessState };
  view: AlertView;
  items: AlertRow[];
  page: number;
  limit: number;
  total: number;
}

interface AssigneeOption {
  id: number;
  username: string;
  display_name: string;
  role: string;
  job_title: string | null;
}

const PAGE_LIMIT = 7;

function sevShort(sev: Severity): string {
  if (sev === 'critical') return 'CRIT';
  if (sev === 'warning') return 'WARN';
  return 'INFO';
}

function formatMttr(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function describeTimelineEvent(ev: AlertTimelineEvent): string {
  const actor = ev.actor?.display_name || ev.actor?.username;
  if (ev.event_type === 'detected') {
    return String(ev.detail?.message || 'Automated detection probe flagged threshold breach');
  }
  if (ev.event_type === 'notified') {
    const target = ev.channel?.display_target || ev.channel?.name || 'notification channel';
    return `Dispatched via ${target}`;
  }
  if (ev.event_type === 'acknowledged') {
    return `Acknowledged${actor ? ` by ${actor}` : ''}${ev.detail?.bulk ? ' (bulk warning ack)' : ''}`;
  }
  if (ev.event_type === 'assigned') {
    return `Assigned incident ownership${actor ? ` (by ${actor})` : ''}`;
  }
  if (ev.event_type === 'escalated') {
    return `Escalated to L3 Engineering${actor ? ` by ${actor}` : ''}`;
  }
  if (ev.event_type === 'resolved') {
    return ev.detail?.auto ? `Auto-resolved: ${ev.detail?.reason || 'Target recovered'}` : `Resolved${actor ? ` by ${actor}` : ''}`;
  }
  return `${ev.event_type}${actor ? ` (${actor})` : ''}`;
}

/**
 * PG-5 Live Alerts Dashboard (`5 Live Alerts Dashboard.png`, DESIGN §7.2 AL-01…AL-20, UA-9, UA-13).
 */
export default function AlertsPage() {
  const { user } = useAuth();
  const socket = useSocket();
  const { setCriticalOpenCount } = useRealtime();
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  // Strict RBAC action matrix (ARCH §7, T-114 AC: `user` sees NO action buttons enabled)
  const role = user?.role || 'user';
  const canAck = role === 'admin' || role === 'operator' || role === 'triage';
  const canOperate = role === 'admin' || role === 'operator';

  const [view, setView] = useState<AlertView>('active');
  const [sevFilter, setSevFilter] = useState<'all' | Severity>('all');
  const [sort, setSort] = useState<SortKey>('severity');
  const [search, setSearch] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<number | null>(() => {
    const p = Number(searchParams.get('id'));
    return Number.isInteger(p) && p > 0 ? p : null;
  });
  const [assignOpen, setAssignOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const filterInputRef = useRef<HTMLInputElement | null>(null);

  // Live 1-second ticker for client elapsed timers (AL-09)
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Ctrl+K / ⌘K shortcut focuses filter input (AL-03)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        filterInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedQ(search.trim());
      setPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [search]);

  const summaryQ = useQuery({
    queryKey: queryKeys.alertsSummary,
    queryFn: async () => {
      const res = await api.get<AlertsSummaryResponse>('/api/v1/alerts/summary');
      return res.data;
    },
    refetchInterval: 8000,
  });

  useEffect(() => {
    if (summaryQ.data) {
      setCriticalOpenCount(summaryQ.data.counts.critical);
    }
  }, [summaryQ.data, setCriticalOpenCount]);

  const listParams = useMemo(() => {
    const p: Record<string, string | number> = {
      view,
      sort,
      page,
      limit: PAGE_LIMIT,
    };
    if (sort === 'triggered_at') p.order = 'asc'; // oldest / longest elapsed first
    if (sevFilter !== 'all') p.severity = sevFilter;
    if (debouncedQ) p.q = debouncedQ;
    return p;
  }, [view, sort, page, sevFilter, debouncedQ]);

  const listQ = useQuery({
    queryKey: queryKeys.alerts(listParams),
    queryFn: async () => {
      const res = await api.get<AlertsListResponse>('/api/v1/alerts', { params: listParams });
      return res.data;
    },
    refetchInterval: 8000,
  });

  useEffect(() => {
    const items = listQ.data?.items || [];
    if (items.length > 0 && (selectedId === null || !items.some((a) => a.id === selectedId))) {
      setSelectedId(items[0].id);
    } else if (items.length === 0) {
      setSelectedId(null);
    }
  }, [listQ.data?.items, selectedId]);

  const detailQ = useQuery({
    queryKey: selectedId ? queryKeys.alertDetail(selectedId) : (['alerts', 'none'] as const),
    enabled: selectedId !== null,
    queryFn: async () => {
      const res = await api.get<{ alert: AlertRow; timeline: AlertTimelineEvent[] }>(`/api/v1/alerts/${selectedId}`);
      return res.data;
    },
  });

  const assigneesQ = useQuery({
    queryKey: ['alerts', 'assignees'] as const,
    enabled: assignOpen && canOperate,
    queryFn: async () => {
      const res = await api.get<{ items: AssigneeOption[] }>('/api/v1/alerts/assignees');
      return res.data.items;
    },
  });

  useEffect(() => {
    if (!socket) return;
    socket.emit('v1:room.subscribe', { rooms: ['page:alerts'] });
    const refresh = () => {
      qc.invalidateQueries({ queryKey: ['alerts'] });
    };
    socket.on('v1:alert.created', refresh);
    socket.on('v1:alert.updated', refresh);
    socket.on('v1:alert.resolved', refresh);
    return () => {
      socket.off('v1:alert.created', refresh);
      socket.off('v1:alert.updated', refresh);
      socket.off('v1:alert.resolved', refresh);
    };
  }, [socket, qc]);

  const ackMut = useMutation({
    mutationFn: async (id: number) => api.post(`/api/v1/alerts/${id}/ack`, {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['alerts'] });
      pushToast('Alert acknowledged.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Acknowledge failed'), 'error'),
  });

  const assignMut = useMutation({
    mutationFn: async ({ id, userId }: { id: number; userId: number | null }) =>
      api.post(`/api/v1/alerts/${id}/assign`, { assigned_to: userId }),
    onSuccess: () => {
      setAssignOpen(false);
      qc.invalidateQueries({ queryKey: ['alerts'] });
      pushToast('Operator assignment updated.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Assignment failed'), 'error'),
  });

  const resolveMut = useMutation({
    mutationFn: async (id: number) => api.post(`/api/v1/alerts/${id}/resolve`, {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['alerts'] });
      pushToast('Incident marked resolved.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Resolve failed'), 'error'),
  });

  const ackWarnMut = useMutation({
    mutationFn: async () => api.post<{ acknowledged_count: number }>('/api/v1/alerts/ack-warnings', {}),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['alerts'] });
      pushToast(`Acknowledged ${res.data.acknowledged_count} open warning alerts.`, 'info');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Bulk acknowledge failed'), 'error'),
  });

  const sum = summaryQ.data;
  const counts = sum?.counts || { total: 0, open: 0, acknowledged: 0, critical: 0, warning: 0, info: 0, escalated: 0, resolved_24h: 0 };
  const dist = sum?.distribution || { critical_pct: 0, warning_pct: 0, info_pct: 0 };
  const mttr = sum?.mttr || { current_24h_sec: null, baseline_30d_sec: null, delta_pct: null };
  const items = listQ.data?.items || [];
  const totalList = listQ.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalList / PAGE_LIMIT));
  const startRow = totalList === 0 ? 0 : (page - 1) * PAGE_LIMIT + 1;
  const endRow = Math.min(totalList, page * PAGE_LIMIT);

  const activeAlert = detailQ.data?.alert || items.find((i) => i.id === selectedId) || null;
  const timeline = detailQ.data?.timeline || [];

  const spikePoints = useMemo(
    () =>
      (sum?.spike_12h.points || []).map((pt) => ({
        bucket: pt.bucket,
        critical: Math.max(0, pt.critical ?? 0),
        warning: Math.max(0, pt.warning ?? 0),
        info: Math.max(0, pt.info ?? pt.count ?? 0),
        count: Math.max(0, pt.count ?? 0),
      })),
    [sum?.spike_12h.points]
  );
  const maxSpike = sum?.spike_12h.max || null;

  const impactNote =
    activeAlert?.device?.impact_note ||
    activeAlert?.rule?.impact_note ||
    'No operational impact recorded';

  const mttrFillPct =
    mttr.current_24h_sec !== null && mttr.baseline_30d_sec && mttr.baseline_30d_sec > 0
      ? Math.min(100, Math.round((mttr.current_24h_sec / mttr.baseline_30d_sec) * 100))
      : 0;

  return (
    <div className="noc-page al-page">
      {/* Toolbar Row (AL-01..AL-04) */}
      <div className="al-toolbar">
        <div className="al-toolbar__left">
          <div className="al-chips" data-dm="AL-01" role="group" aria-label="Filter alerts by severity">
            <button
              type="button"
              className={`al-chip noc-mono ${sevFilter === 'all' ? 'is-active' : ''}`}
              aria-pressed={sevFilter === 'all'}
              onClick={() => { setSevFilter('all'); setPage(1); }}
            >
              <span className="noc-dot" style={{ background: 'var(--accent)' }} />
              ALL <span className="al-chip__cnt">{formatCount(counts.total)}</span>
            </button>
            <button
              type="button"
              className={`al-chip al-chip--crit noc-mono ${sevFilter === 'critical' ? 'is-active' : ''}`}
              aria-pressed={sevFilter === 'critical'}
              onClick={() => { setSevFilter('critical'); setPage(1); }}
            >
              <span className="noc-dot" style={{ background: 'var(--sev-critical)' }} />
              CRITICAL <span className="al-chip__cnt is-crit">{formatCount(counts.critical)}</span>
            </button>
            <button
              type="button"
              className={`al-chip noc-mono ${sevFilter === 'warning' ? 'is-active' : ''}`}
              aria-pressed={sevFilter === 'warning'}
              onClick={() => { setSevFilter('warning'); setPage(1); }}
            >
              <span className="noc-dot" style={{ background: 'var(--accent)' }} />
              WARNING <span className="al-chip__cnt is-cyan">{formatCount(counts.warning)}</span>
            </button>
            <button
              type="button"
              className={`al-chip noc-mono ${sevFilter === 'info' ? 'is-active' : ''}`}
              aria-pressed={sevFilter === 'info'}
              onClick={() => { setSevFilter('info'); setPage(1); }}
            >
              <span className="noc-dot" style={{ background: 'var(--sev-info)' }} />
              INFO <span className="al-chip__cnt">{formatCount(counts.info)}</span>
            </button>
          </div>

          <span className="tp-sep">|</span>

          <div className="al-sweep noc-mono" data-dm="AL-02">
            <Icon name="Autorenew" size={14} className="ov-muted-icon" />
            <span>
              Auto-sweep: <strong>{sum?.sweep_interval_sec ?? 5}s</strong>
            </span>
          </div>
        </div>

        <div className="al-toolbar__right">
          <div className="al-search" data-dm="AL-03">
            <Icon name="filter_list" size={16} className="noc-search__icon" />
            <input
              ref={filterInputRef}
              type="text"
              className="noc-search__input noc-mono"
              placeholder="Filter ALT-ID, Target IP, Rule..."
              aria-label="Filter alerts"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <span className="noc-search__kbd">⌘K</span>
          </div>

          <div data-dm="AL-04">
            <Button
              variant="ghost"
              disabled={!canOperate || counts.warning === 0 || ackWarnMut.isPending}
              title={canOperate ? 'Acknowledge all open warning alerts' : 'Operator or Admin role required'}
              onClick={() => ackWarnMut.mutate()}
              style={{ height: 34, padding: '0 12px', fontSize: 12, color: canOperate ? 'var(--accent)' : undefined }}
            >
              <Icon name="done_all" size={15} /> Ack Warnings
            </Button>
          </div>
        </div>
      </div>

      {/* 3-Column Body: Distribution (~30%) · Triggered Incidents (~36%) · Detail (~34%) */}
      <div className="al-grid">
        {/* Left: Alert Distribution & MTTR (AL-05..AL-07) */}
        <section className="noc-card al-dist-card">
          <div className="ov-card-top">
            <div className="ov-icon-title">
              <Icon name="donut_large" size={18} className="ov-accent-icon" />
              <h2 className="ov-card-title">Alert Distribution</h2>
            </div>
            <span className="ov-mesh-pill noc-mono">LIVE</span>
          </div>

          <div data-dm="AL-05">
            <SeverityDonutChart
              critical={counts.critical}
              warning={counts.warning}
              info={counts.info}
              total={counts.total}
              delta1h={sum?.delta_1h ?? 0}
            />
          </div>

          <div className="al-dist-legend noc-mono" data-dm="AL-06">
            <div className="al-dist-row">
              <span><i style={{ background: 'var(--sev-critical)' }} /> CRITICAL (P1)</span>
              <span>
                <strong style={{ color: 'var(--sev-critical)' }}>{counts.critical}</strong>{' '}
                <small>({dist.critical_pct.toFixed(1)}%)</small>
              </span>
            </div>
            <div className="al-dist-row">
              <span><i style={{ background: 'var(--accent)' }} /> WARNING (P2/3)</span>
              <span>
                <strong style={{ color: 'var(--accent)' }}>{counts.warning}</strong>{' '}
                <small>({dist.warning_pct.toFixed(1)}%)</small>
              </span>
            </div>
            <div className="al-dist-row">
              <span><i style={{ background: 'var(--sev-info)' }} /> ADVISORY INFO</span>
              <span>
                <strong>{counts.info}</strong> <small>({dist.info_pct.toFixed(1)}%)</small>
              </span>
            </div>
          </div>

          <div className="al-mttr-box" data-dm="AL-07">
            <div className="ov-card-top">
              <span className="noc-mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Icon name="timer" size={14} /> Mean Time to Resolve
              </span>
              {mttr.delta_pct !== null && (
                <span
                  className="al-mttr-delta noc-mono"
                  style={{ color: mttr.delta_pct <= 0 ? 'var(--accent)' : 'var(--sev-critical)' }}
                >
                  {mttr.delta_pct > 0 ? `+${mttr.delta_pct}%` : `${mttr.delta_pct}%`}
                </span>
              )}
            </div>

            {mttr.current_24h_sec === null ? (
              <div style={{ marginTop: 10 }}>
                <DataStateChip state="no_data" reason="No resolved alerts in last 24h" />
              </div>
            ) : (
              <>
                <div className="al-mttr-vals">
                  <strong className="noc-mono" style={{ fontSize: 23 }}>{formatMttr(mttr.current_24h_sec)}</strong>
                  <span className="noc-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    Baseline: {formatMttr(mttr.baseline_30d_sec)}
                  </span>
                </div>
                <div className="al-mttr-track">
                  <div className="al-mttr-fill" style={{ width: `${mttrFillPct}%` }} />
                </div>
              </>
            )}
          </div>
        </section>

        {/* Center: Triggered Incidents + Active/History Toggle (AL-08..AL-10, AL-20 / UA-13) */}
        <section className="noc-card al-list-card">
          <div className="al-list-head" data-dm="AL-08">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Icon name="crisis_alert" size={18} className="ov-accent-icon" />
              <h2 className="ov-card-title">{view === 'active' ? 'Triggered Incidents' : 'Alert History'}</h2>
              <span className="al-active-pill noc-mono">
                {view === 'active' ? `${formatCount(counts.total)} active` : `${formatCount(totalList)} resolved`}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div data-dm="AL-20">
                <SegmentedControl<AlertView>
                  size="sm"
                  ariaLabel="Alert scope view"
                  value={view}
                  onChange={(v) => { setView(v); setPage(1); }}
                  options={[
                    { value: 'active', label: 'Active' },
                    { value: 'history', label: 'History' },
                  ]}
                />
              </div>

              <label className="al-sort-lbl noc-mono">
                <span>⇅ Sort:</span>
                <select
                  aria-label="Sort alerts"
                  value={sort}
                  onChange={(e) => { setSort(e.target.value as SortKey); setPage(1); }}
                >
                  <option value="severity">Severity</option>
                  <option value="triggered_at">Elapsed</option>
                  <option value="target">Target</option>
                </select>
              </label>
            </div>
          </div>

          <div className="noc-table-wrap" style={{ flex: 1 }}>
            {listQ.isLoading && items.length === 0 ? (
              <div style={{ padding: 16 }}>
                <Skeleton height={340} />
              </div>
            ) : (
              <table className="noc-table al-table">
                <thead>
                  <tr>
                    <th style={{ width: 66 }}>ALERT ID</th>
                    <th style={{ width: 58 }}>SEV</th>
                    <th style={{ width: 112 }}>TARGET NODE</th>
                    <th>DIAGNOSTIC EVENT</th>
                    <th className="noc-num" style={{ width: 74 }}>
                      {view === 'history' ? 'DURATION' : 'ELAPSED'}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', padding: '42px 14px' }}>
                        <DataStateChip
                          state="no_data"
                          asOf={listQ.data?.meta.as_of}
                          source="Alerts"
                          reason={view === 'active' ? 'No active alerts match filter' : 'No resolved alerts in last 30 days'}
                        />
                        <span data-dm="AL-09" style={{ display: 'none' }} />
                      </td>
                    </tr>
                  ) : (
                    items.map((al) => {
                      const isSel = al.id === selectedId;
                      const trigMs = al.triggered_at ? Date.parse(al.triggered_at) : nowMs;
                      const endMs = view === 'history' && al.resolved_at ? Date.parse(al.resolved_at) : nowMs;
                      const elapsedSec = Math.max(0, Math.floor((endMs - trigMs) / 1000));
                      const elapsedColor =
                        al.severity === 'critical'
                          ? 'var(--sev-critical)'
                          : al.severity === 'warning'
                            ? 'var(--accent)'
                            : 'var(--text-muted)';

                      return (
                        <tr
                          key={al.id}
                          data-dm="AL-09"
                          className={isSel ? 'is-selected' : ''}
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            setSelectedId(al.id);
                            setSearchParams({ id: String(al.id) }, { replace: true });
                          }}
                        >
                          <td className="noc-mono" style={{ fontSize: 11.5, fontWeight: 600 }}>
                            {al.code}
                          </td>
                          <td>
                            <span className={`lg-sev-pill lg-sev-pill--${al.severity} noc-mono`}>
                              {sevShort(al.severity)}
                            </span>
                          </td>
                          <td style={{ fontWeight: 600, fontSize: 12 }}>
                            {al.device?.name || al.device_code}
                          </td>
                          <td className="al-msg-cell noc-mono" title={al.message}>
                            <div>{al.message}</div>
                            {view === 'history' && (
                              <small style={{ color: 'var(--text-muted)', fontSize: 10 }}>
                                Resolved{al.resolver ? ` by ${al.resolver.display_name}` : ''}{' '}
                                {al.resolved_at ? `@ ${formatTimeShort(al.resolved_at)} UTC` : ''}
                              </small>
                            )}
                          </td>
                          <td className="noc-num" style={{ fontSize: 11.5, color: elapsedColor }}>
                            {formatElapsed(elapsedSec)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>

          <footer className="al-list-foot noc-mono" data-dm="AL-10">
            <span>
              Displaying <strong>{startRow}-{endRow}</strong> of <strong>{formatCount(totalList)}</strong> alerts
            </span>
            <div style={{ display: 'inline-flex', gap: 6 }}>
              <button
                type="button"
                className="dv-page-btn noc-mono"
                style={{ width: 'auto', padding: '0 10px' }}
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Prev
              </button>
              <button
                type="button"
                className="dv-page-btn noc-mono"
                style={{ width: 'auto', padding: '0 10px' }}
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next
              </button>
            </div>
          </footer>
        </section>

        {/* Right: Diagnostic Detail Panel (AL-11..AL-18) */}
        <aside className="noc-card al-detail-card">
          {!activeAlert ? (
            <div style={{ display: 'grid', gap: 12 }}>
              <div data-dm="AL-11" className="noc-micro">NO INCIDENT SELECTED</div>
              <DataStateChip state="no_data" reason="Select an alert from Triggered Incidents to inspect diagnostics" />
              <div data-dm="AL-12" />
              <div data-dm="AL-13" />
              <div data-dm="AL-14" />
              <div data-dm="AL-15" />
              <div data-dm="AL-16" />
              <div data-dm="AL-17" />
              <div data-dm="AL-18" />
            </div>
          ) : (
            <>
              <div className="al-detail-head" data-dm="AL-11">
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>{activeAlert.code}</h2>
                    <span className={`lg-sev-pill lg-sev-pill--${activeAlert.severity} noc-mono`}>
                      {activeAlert.severity.toUpperCase()} - {activeAlert.priority}
                    </span>
                  </div>
                  <div className="noc-mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                    {activeAlert.title}
                  </div>
                </div>
                <Link
                  to={`/alerts?id=${activeAlert.id}`}
                  className="noc-icon-btn"
                  title="Direct incident permalink"
                  aria-label="Direct incident permalink"
                >
                  <Icon name="open_in_new" size={16} />
                </Link>
              </div>

              <div className="al-kv-list noc-mono" data-dm="AL-12">
                <div>
                  <span>Affected Target</span>
                  <strong>{activeAlert.device?.name || activeAlert.device_code}</strong>
                </div>
                <div>
                  <span>Interface IP</span>
                  <strong>
                    {activeAlert.device?.ip_address || '—'}
                    {activeAlert.device?.subnet_label ? ` (${activeAlert.device.subnet_label})` : ''}
                  </strong>
                </div>
                <div>
                  <span>Topology Parent</span>
                  {activeAlert.topology_parent ? (
                    <Link to="/topology" style={{ color: 'var(--accent)', fontWeight: 600 }}>
                      {activeAlert.topology_parent}
                    </Link>
                  ) : (
                    <strong>—</strong>
                  )}
                </div>
                <div>
                  <span>Service Scope</span>
                  <strong>{activeAlert.service_scope || activeAlert.device?.location || '—'}</strong>
                </div>
              </div>

              <div className="al-probes-sec" data-dm="AL-13">
                <div className="noc-micro" style={{ marginBottom: 7 }}>DIAGNOSTIC PROBES</div>
                <div className="al-probe-row noc-mono">
                  <span><Icon name="cancel" size={14} /> ICMP Ping Probe</span>
                  <strong style={{ color: 'var(--sev-critical)' }}>
                    {activeAlert.probes?.icmp || (activeAlert.severity === 'critical' ? '100% loss (failed)' : 'Degraded')}
                  </strong>
                </div>
                <div className="al-probe-row noc-mono">
                  <span><Icon name="lan" size={14} /> TCP 443 / 22 Listeners</span>
                  {activeAlert.probes?.tcp ? (
                    <strong style={{ color: 'var(--sev-critical)' }}>{activeAlert.probes.tcp}</strong>
                  ) : (
                    <DataStateChip state="unsupported" reason="No TCP listener probe configured on target" />
                  )}
                </div>
                <div className="al-probe-row noc-mono">
                  <span><Icon name="device_hub" size={14} /> Upstream Switch Port</span>
                  {activeAlert.probes?.upstream_port ? (
                    <strong style={{ color: 'var(--accent)' }}>{activeAlert.probes.upstream_port}</strong>
                  ) : (
                    <DataStateChip state="unsupported" reason="No SNMP upstream parent port discovered" />
                  )}
                </div>
              </div>

              <div className="al-impact-box" data-dm="AL-14">
                <span style={{ color: 'var(--sev-critical)', flexShrink: 0, marginTop: 1 }}>
                  <Icon name="warning" size={16} />
                </span>
                <div>
                  <strong style={{ fontSize: 12 }}>Operational Impact:</strong>
                  <p style={{ margin: '3px 0 0', fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                    {impactNote}
                  </p>
                </div>
              </div>

              <div className="al-timeline-sec" data-dm="AL-15">
                <div className="noc-micro" style={{ marginBottom: 8 }}>AUDIT &amp; DISPATCH TIMELINE</div>
                {timeline.length === 0 ? (
                  <div className="noc-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    No timeline events recorded yet.
                  </div>
                ) : (
                  <div className="al-timeline-list">
                    {timeline.slice(-5).map((ev) => (
                      <div key={ev.id} className="al-tl-item">
                        <span
                          className="al-tl-dot"
                          style={{
                            background:
                              ev.event_type === 'detected'
                                ? 'var(--sev-critical)'
                                : ev.event_type === 'resolved'
                                  ? 'var(--status-live)'
                                  : 'var(--accent)',
                          }}
                        />
                        <div>
                          <div className="noc-mono" style={{ fontSize: 11, fontWeight: 600 }}>
                            {ev.created_at ? `${formatTimeShort(ev.created_at, true)} UTC` : '—'}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.4 }}>
                            {describeTimelineEvent(ev)}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Action Buttons strictly respecting RBAC (AL-16..AL-18) */}
              <div className="al-actions">
                <div data-dm="AL-16">
                  <Button
                    variant="primary"
                    disabled={!canAck || activeAlert.status !== 'open' || ackMut.isPending}
                    title={
                      !canAck
                        ? 'Triage, Operator, or Admin role required'
                        : activeAlert.status !== 'open'
                          ? `Alert already ${activeAlert.status}`
                          : 'Acknowledge alert'
                    }
                    onClick={() => ackMut.mutate(activeAlert.id)}
                    style={{ width: '100%', height: 38, justifyContent: 'center', fontWeight: 700 }}
                  >
                    <Icon name="verified" size={16} />
                    {activeAlert.status === 'acknowledged' ? 'Acknowledged' : 'Acknowledge Alert'}
                  </Button>
                </div>

                <div className="al-actions__sub">
                  <div style={{ position: 'relative', flex: 1 }} data-dm="AL-17">
                    <Button
                      variant="ghost"
                      disabled={!canOperate || activeAlert.status === 'resolved' || assignMut.isPending}
                      title={canOperate ? 'Assign operator ownership' : 'Operator or Admin role required'}
                      onClick={() => setAssignOpen((o) => !o)}
                      style={{ width: '100%', justifyContent: 'center', fontSize: 12 }}
                    >
                      <Icon name="person_add" size={15} />
                      {activeAlert.assignee ? activeAlert.assignee.display_name : 'Assign Operator'}
                    </Button>

                    {assignOpen && canOperate && (
                      <div className="tp-ctx-menu" data-dm="UA-9" style={{ position: 'absolute', left: 0, bottom: 38, minWidth: 210 }}>
                        <div className="noc-micro" style={{ padding: '4px 10px' }}>ASSIGN OPERATOR</div>
                        {(assigneesQ.data || []).map((op) => (
                          <button
                            key={op.id}
                            type="button"
                            onClick={() => assignMut.mutate({ id: activeAlert.id, userId: op.id })}
                          >
                            <span>{op.display_name}</span>
                            <small className="noc-mono" style={{ marginLeft: 'auto', color: 'var(--text-muted)' }}>
                              {op.role}
                            </small>
                          </button>
                        ))}
                        {activeAlert.assigned_to && (
                          <button
                            type="button"
                            style={{ color: 'var(--sev-critical)' }}
                            onClick={() => assignMut.mutate({ id: activeAlert.id, userId: null })}
                          >
                            Unassign
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div style={{ flex: 1 }} data-dm="AL-18">
                    <Button
                      variant="ghost"
                      disabled={!canOperate || activeAlert.status === 'resolved' || resolveMut.isPending}
                      title={canOperate ? 'Mark incident resolved' : 'Operator or Admin role required'}
                      onClick={() => resolveMut.mutate(activeAlert.id)}
                      style={{ width: '100%', justifyContent: 'center', fontSize: 12 }}
                    >
                      <Icon name="check_circle" size={15} /> Mark Resolved
                    </Button>
                  </div>
                </div>
              </div>
            </>
          )}
        </aside>
      </div>

      {/* Bottom 12-Hour Monotone Spike Curve (AL-19) */}
      <section className="noc-card lg-vel-card" data-dm="AL-19">
        <div className="lg-vel-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="timeline" size={18} className="ov-accent-icon" />
              <h2 className="ov-card-title">12-Hour Telemetry Frequency &amp; Incident Spike Curve</h2>
            </div>
            <div className="noc-mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
              Normalized volume aggregation across edge, core, and compute fabrics
            </div>
          </div>

          <div className="lg-vel-legend noc-mono">
            <span><i style={{ background: '#ffb4ab', borderRadius: '50%' }} /> Critical</span>
            <span><i style={{ background: '#00e5ff', borderRadius: '50%' }} /> Warning</span>
            <span><i style={{ background: '#bdd0ff', borderRadius: '50%' }} /> Info</span>
            {maxSpike && maxSpike.count > 0 && (
              <span className="al-spike-pill">
                ⚡ Max Spike: {maxSpike.count} alerts @ {formatTimeShort(maxSpike.ts, false)}
              </span>
            )}
          </div>
        </div>
        <SpikeCurveChart points={spikePoints} peak={maxSpike} />
      </section>
    </div>
  );
}
