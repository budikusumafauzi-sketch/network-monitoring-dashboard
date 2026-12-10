import { useEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import type { FreshnessState } from '../../lib/schemas';
import { apiErrorMessage, formatCount, pushToast } from '../../lib/format';
import { useAuth } from '../../app/AuthContext';
import { useSocket } from '../../app/providers';
import { Button, DataStateChip, Icon, Skeleton } from '../../components/ui/primitives';
import { Toggle } from '../../components/ui/overlays';
import { VelocityAreaChart } from '../../components/ui/charts';

type Severity = 'critical' | 'warning' | 'info';
type RangeKey = '15m' | '1h' | '6h' | '24h' | '7d';

export interface LogItem {
  id: number;
  code: string;
  device_id: number | null;
  device_name: string | null;
  device_type: string | null;
  device_ip?: string | null;
  device_location?: string | null;
  mac_address?: string | null;
  subnet_label?: string | null;
  subnet_cidr?: string | null;
  source_type: 'syslog' | 'application' | 'monitor' | 'alert_engine' | 'system' | 'topology';
  severity: Severity;
  hostname: string | null;
  source_ip: string | null;
  app_name: string | null;
  event_class: string;
  message: string;
  raw_payload: Record<string, unknown> | null;
  trace_id: string | null;
  alert_id: number | null;
  alert_code: string | null;
  occurrence_count: number;
  occurred_at: string | null;
  anonymized?: boolean;
  incident_state?: string;
  response_status?: string;
  sla?: { triggered_at: string | null; limit_min: number } | null;
  alert?: {
    id: number;
    code: string;
    status: 'open' | 'acknowledged' | 'resolved';
    severity: Severity;
    priority: string;
    title: string;
    escalated: boolean;
    assignee_name?: string | null;
    triggered_at?: string | null;
  };
}

interface LogsListResponse {
  meta: { data_mode: 'demo' | 'live'; as_of: string; freshness: FreshnessState };
  anonymize: boolean;
  items: LogItem[];
  displayed: number;
  total_filtered: number;
  has_more: boolean;
  next_cursor: string | null;
}

interface LogsStatsResponse {
  meta: { data_mode: 'demo' | 'live'; as_of: string; freshness: FreshnessState };
  window_hours: number;
  anonymize: boolean;
  counts: { critical: number; warning: number; info: number; total: number; total_occurrences: number };
  collector_status: string;
  raw_ingest_rate_per_sec: number | null;
  buffer_pct: number | null;
  buffer_clean_pct?: number | null;
  peak_eps?: number | null;
  velocity: Array<{ ts: string; critical: number; warning: number; info: number; total: number }>;
}

const RANGE_HOURS: Record<RangeKey, number> = {
  '15m': 0.25,
  '1h': 1,
  '6h': 6,
  '24h': 24,
  '7d': 168,
};

const ROW_H = 58;
const VIEWPORT_H = 468;
const OVERSCAN = 6;

function formatMsTimestamp(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(11, 23);
}

function formatHmsClock(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function renderJsonValue(val: unknown, indent = 2): ReactNode {
  if (val === null) return <span className="lg-json-null">null</span>;
  if (typeof val === 'boolean') return <span className="lg-json-bool">{String(val)}</span>;
  if (typeof val === 'number') return <span className="lg-json-num">{val}</span>;
  if (typeof val === 'string') return <span className="lg-json-str">&quot;{val}&quot;</span>;
  if (Array.isArray(val)) {
    if (val.length === 0) return '[]';
    return (
      <>
        {'[\n'}
        {val.map((it, idx) => (
          <span key={idx}>
            {' '.repeat(indent)}
            {renderJsonValue(it, indent + 2)}
            {idx < val.length - 1 ? ',\n' : '\n'}
          </span>
        ))}
        {' '.repeat(Math.max(0, indent - 2))}
        {']'}
      </>
    );
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return (
      <>
        {'{\n'}
        {entries.map(([k, v], idx) => (
          <span key={k}>
            {' '.repeat(indent)}
            <span className="lg-json-key">&quot;{k}&quot;</span>: {renderJsonValue(v, indent + 2)}
            {idx < entries.length - 1 ? ',\n' : '\n'}
          </span>
        ))}
        {' '.repeat(Math.max(0, indent - 2))}
        {'}'}
      </>
    );
  }
  return String(val);
}

function parseFilterInput(raw: string): { q: string; regex: boolean; clientError: string | null } {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('/') && trimmed.endsWith('/')) {
    const body = trimmed.slice(1, -1);
    if (!body) return { q: '', regex: false, clientError: 'Empty regex pattern' };
    if (body.length > 200) return { q: body, regex: true, clientError: 'Regex exceeds 200 characters (R-SEC-11)' };
    try {
      new RegExp(body);
      return { q: body, regex: true, clientError: null };
    } catch {
      return { q: body, regex: true, clientError: 'Malformed regular expression' };
    }
  }
  return { q: trimmed, regex: false, clientError: null };
}

/**
 * PG-4 Live Logs: All Systems (`4 Live Logs_ All Systems.png`, DESIGN §7.1 LG-01…LG-16).
 */
export default function LogsPage() {
  const { user } = useAuth();
  const socket = useSocket();
  const qc = useQueryClient();

  const canTriage = user?.role === 'admin' || user?.role === 'operator' || user?.role === 'triage';
  const canExport = user?.role === 'admin' || user?.role === 'operator';

  const [sevFilter, setSevFilter] = useState<'all' | Severity>('all');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [range, setRange] = useState<RangeKey>('24h');
  const [autoScroll, setAutoScroll] = useState(true);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [extraRows, setExtraRows] = useState<LogItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [livePrepended, setLivePrepended] = useState<LogItem[]>([]);
  const [bufferedLive, setBufferedLive] = useState<LogItem[]>([]);
  const [scrollTop, setScrollTop] = useState(0);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [exportOpen, setExportOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQ(searchInput), 220);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    const t = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(t);
  }, []);

  const parsedFilter = useMemo(() => parseFilterInput(debouncedQ), [debouncedQ]);

  const timeBounds = useMemo(() => {
    const to = new Date();
    const from = new Date(to.getTime() - RANGE_HOURS[range] * 3600 * 1000);
    return { from: from.toISOString(), to: to.toISOString() };
    // Recompute bounds when filter/range changes so cursor stays consistent within a view
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, sevFilter, parsedFilter.q, parsedFilter.regex]);

  useEffect(() => {
    setExtraRows([]);
    setNextCursor(null);
    setLivePrepended([]);
    setBufferedLive([]);
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [range, sevFilter, parsedFilter.q, parsedFilter.regex]);

  const statsQ = useQuery({
    queryKey: queryKeys.logsStats(range),
    queryFn: async () => {
      const res = await api.get<LogsStatsResponse>('/api/v1/logs/stats', { params: { range } });
      return res.data;
    },
    refetchInterval: 10000,
  });

  const listParams = useMemo(() => {
    const p: Record<string, string | number> = {
      limit: 60,
      range,
    };
    if (parsedFilter.regex) {
      p.from = timeBounds.from;
      p.to = timeBounds.to;
    }
    if (sevFilter !== 'all') p.severity = sevFilter;
    if (parsedFilter.q) p.q = parsedFilter.q;
    if (parsedFilter.regex) p.regex = 'true';
    return p;
  }, [range, timeBounds, sevFilter, parsedFilter]);

  const listQ = useQuery({
    queryKey: queryKeys.logs(listParams),
    enabled: !parsedFilter.clientError,
    queryFn: async () => {
      const res = await api.get<LogsListResponse>('/api/v1/logs', { params: listParams });
      setNextCursor(res.data.next_cursor);
      return res.data;
    },
  });

  // Subscribe to realtime `v1:log.batch` stream
  useEffect(() => {
    if (!socket) return;
    socket.emit('v1:room.subscribe', { rooms: ['page:logs'] });
    const onBatch = (payload: { items?: LogItem[] }) => {
      if (!payload?.items || !Array.isArray(payload.items)) return;
      const matching = payload.items.filter((it) => sevFilter === 'all' || it.severity === sevFilter);
      if (matching.length === 0) return;
      if (autoScroll) {
        setLivePrepended((prev) => [...matching, ...prev].slice(0, 200));
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
      } else {
        setBufferedLive((prev) => [...matching, ...prev].slice(0, 500));
      }
    };
    socket.on('v1:log.batch', onBatch);
    return () => {
      socket.off('v1:log.batch', onBatch);
    };
  }, [socket, autoScroll, sevFilter]);

  const allItems = useMemo(() => {
    const seen = new Set<number>();
    const merged: LogItem[] = [];
    for (const it of [...livePrepended, ...(listQ.data?.items || []), ...extraRows]) {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        merged.push(it);
      }
    }
    return merged;
  }, [livePrepended, listQ.data?.items, extraRows]);

  // Default Inspector selection to first visible row
  useEffect(() => {
    if (allItems.length > 0 && (selectedId === null || !allItems.some((i) => i.id === selectedId))) {
      setSelectedId(allItems[0].id);
    } else if (allItems.length === 0) {
      setSelectedId(null);
    }
  }, [allItems, selectedId]);

  const detailQ = useQuery({
    queryKey: ['logs', 'detail', selectedId] as const,
    enabled: selectedId !== null,
    queryFn: async () => {
      const res = await api.get<{ item: LogItem }>(`/api/v1/logs/${selectedId}`);
      return res.data.item;
    },
  });

  const loadMoreMut = useMutation({
    mutationFn: async (cursor: string) => {
      const res = await api.get<LogsListResponse>('/api/v1/logs', {
        params: { ...listParams, cursor },
      });
      return res.data;
    },
    onSuccess: (res) => {
      setExtraRows((prev) => [...prev, ...res.items]);
      setNextCursor(res.next_cursor);
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to load older logs'), 'error'),
  });

  const ackMut = useMutation({
    mutationFn: async (id: number) => api.post(`/api/v1/logs/${id}/ack`, {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['logs', 'detail', selectedId] });
      qc.invalidateQueries({ queryKey: ['alerts'] });
      pushToast('Linked incident acknowledged.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to acknowledge'), 'error'),
  });

  const escMut = useMutation({
    mutationFn: async (id: number) => api.post(`/api/v1/logs/${id}/escalate`, {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['logs', 'detail', selectedId] });
      qc.invalidateQueries({ queryKey: ['logs'] });
      qc.invalidateQueries({ queryKey: ['alerts'] });
      pushToast('Event escalated to active incident.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to escalate event'), 'error'),
  });

  const handleExport = async (fmt: 'csv' | 'json') => {
    setExportOpen(false);
    try {
      const res = await api.get('/api/v1/logs/export', {
        params: { ...listParams, format: fmt },
        responseType: 'blob',
      });
      const anon = res.headers['x-log-anonymized'] === 'true';
      const url = URL.createObjectURL(res.data as Blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `noc-logs-${range}.${fmt}`;
      a.click();
      URL.revokeObjectURL(url);
      pushToast(`Exported logs (${fmt.toUpperCase()})${anon ? ' · anonymized' : ''}.`, 'info');
    } catch (err) {
      pushToast(apiErrorMessage(err, 'Export failed'), 'error');
    }
  };

  const handleScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const top = el.scrollTop;
    setScrollTop(top);
    if (top > 36 && autoScroll) {
      setAutoScroll(false);
    }
    if (nextCursor && !loadMoreMut.isPending && el.scrollHeight - top - el.clientHeight < 140) {
      loadMoreMut.mutate(nextCursor);
    }
  };

  const flushBuffered = () => {
    setLivePrepended((prev) => [...bufferedLive, ...prev].slice(0, 300));
    setBufferedLive([]);
    setAutoScroll(true);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  // Windowed row slice (virtualization for 200+ rows)
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const visibleCount = Math.ceil(VIEWPORT_H / ROW_H) + OVERSCAN * 2;
  const endIdx = Math.min(allItems.length, startIdx + visibleCount);
  const topPad = startIdx * ROW_H;
  const bottomPad = Math.max(0, (allItems.length - endIdx) * ROW_H);
  const visibleItems = allItems.slice(startIdx, endIdx);

  const counts = statsQ.data?.counts || { total: 0, critical: 0, warning: 0, info: 0, total_occurrences: 0 };
  const totalFiltered = (listQ.data?.total_filtered ?? counts.total) + livePrepended.length;
  const activeEvent = detailQ.data || allItems.find((i) => i.id === selectedId) || null;

  const rawRate = statsQ.data?.raw_ingest_rate_per_sec ?? null;
  const bufClean =
    statsQ.data?.buffer_clean_pct ??
    (statsQ.data?.buffer_pct !== null && statsQ.data?.buffer_pct !== undefined
      ? Number((100 - statsQ.data.buffer_pct).toFixed(1))
      : null);

  const velocityBuckets = statsQ.data?.velocity || [];
  const peakEps =
    statsQ.data?.peak_eps ??
    (velocityBuckets.length > 0 ? Math.max(...velocityBuckets.map((b) => b.total)) : null);

  const slaInfo = useMemo(() => {
    const trig = activeEvent?.sla?.triggered_at || activeEvent?.alert?.triggered_at;
    if (!activeEvent?.alert_id || !trig || activeEvent?.alert?.status === 'resolved') return null;
    const tMs = Date.parse(trig);
    if (!Number.isFinite(tMs)) return null;
    const elapsedSec = Math.max(0, nowSec - Math.floor(tMs / 1000));
    const limitMin = activeEvent?.sla?.limit_min ?? (activeEvent?.alert?.priority === 'P1' ? 15 : 60);
    return { elapsedSec, limitMin };
  }, [activeEvent, nowSec]);

  const payloadObject = useMemo(() => {
    if (!activeEvent) return null;
    const base: Record<string, unknown> = {
      timestamp: activeEvent.occurred_at,
      source_type: activeEvent.source_type,
      event_class: activeEvent.event_class,
      ...(activeEvent.raw_payload && typeof activeEvent.raw_payload === 'object' ? activeEvent.raw_payload : {}),
    };
    if (!base.host && (activeEvent.hostname || activeEvent.device_name)) {
      base.host = activeEvent.hostname || activeEvent.device_name;
    }
    if (!base.ip && (activeEvent.source_ip || activeEvent.device_ip)) {
      base.ip = activeEvent.source_ip || activeEvent.device_ip;
    }
    if (activeEvent.trace_id && !base.trace_id) {
      base.trace_id = activeEvent.trace_id;
    }
    return base;
  }, [activeEvent]);

  const regexErr =
    parsedFilter.clientError || (listQ.isError ? apiErrorMessage(listQ.error, 'Invalid filter query') : null);

  return (
    <div className="noc-page lg-page">
      {/* Filter Toolbar Card (LG-01..LG-05) */}
      <div className="noc-card lg-toolbar">
        <div className="lg-chips" data-dm="LG-01" role="group" aria-label="Filter logs by severity">
          <button
            type="button"
            className={`lg-chip noc-mono ${sevFilter === 'all' ? 'is-active' : ''}`}
            aria-pressed={sevFilter === 'all'}
            onClick={() => setSevFilter('all')}
          >
            <span className="noc-dot" style={{ background: 'var(--accent)' }} />
            ALL ({formatCount(counts.total)})
          </button>
          <button
            type="button"
            className={`lg-chip lg-chip--crit noc-mono ${sevFilter === 'critical' ? 'is-active' : ''}`}
            aria-pressed={sevFilter === 'critical'}
            onClick={() => setSevFilter('critical')}
          >
            <span className="noc-dot" style={{ background: 'var(--sev-critical)' }} />
            CRITICAL ({formatCount(counts.critical)})
          </button>
          <button
            type="button"
            className={`lg-chip lg-chip--warn noc-mono ${sevFilter === 'warning' ? 'is-active' : ''}`}
            aria-pressed={sevFilter === 'warning'}
            onClick={() => setSevFilter('warning')}
          >
            <span className="noc-dot" style={{ background: 'var(--accent)' }} />
            WARNING ({formatCount(counts.warning)})
          </button>
          <button
            type="button"
            className={`lg-chip lg-chip--info noc-mono ${sevFilter === 'info' ? 'is-active' : ''}`}
            aria-pressed={sevFilter === 'info'}
            onClick={() => setSevFilter('info')}
          >
            <span className="noc-dot" style={{ background: 'var(--sev-info)' }} />
            INFO ({formatCount(counts.info)})
          </button>
        </div>

        <div className="lg-controls">
          <div className="lg-search-wrap" data-dm="LG-02">
            <Icon name="filter_alt" size={16} className="noc-search__icon" />
            <input
              type="text"
              className="noc-search__input noc-mono"
              placeholder="Filter log payload, regex, device, or trace..."
              aria-label="Filter logs"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
            {searchInput && (
              <button type="button" className="noc-icon-btn" aria-label="Clear log filter" onClick={() => setSearchInput('')}>
                <Icon name="close" size={14} />
              </button>
            )}
          </div>

          <label className="lg-range-box noc-mono" data-dm="LG-03">
            <Icon name="history" size={15} className="ov-muted-icon" />
            <select
              aria-label="Log time range"
              className="lg-range-select noc-mono"
              value={range}
              onChange={(e) => setRange(e.target.value as RangeKey)}
            >
              <option value="15m">Last 15 Min</option>
              <option value="1h">Last 1 Hour</option>
              <option value="6h">Last 6 Hours</option>
              <option value="24h">Last 24 Hours</option>
              <option value="7d">Last 7 Days</option>
            </select>
          </label>

          <div className="lg-autoscroll noc-mono" data-dm="LG-04">
            <Toggle
              size="sm"
              checked={autoScroll}
              onChange={(next) => {
                setAutoScroll(next);
                if (next && bufferedLive.length > 0) flushBuffered();
              }}
              label="Auto-scroll"
            />
            <span>
              Auto-scroll:{' '}
              <strong style={{ color: autoScroll ? 'var(--accent)' : 'var(--text-muted)' }}>
                {autoScroll ? 'ON' : 'OFF'}
              </strong>
            </span>
            {bufferedLive.length > 0 && (
              <button type="button" className="lg-new-pill noc-mono" onClick={flushBuffered}>
                {bufferedLive.length} new events ↑
              </button>
            )}
          </div>

          <div style={{ position: 'relative' }} data-dm="LG-05">
            <Button
              variant="ghost"
              disabled={!canExport}
              title={canExport ? 'Export filtered logs' : 'Operator or Admin role required'}
              onClick={() => setExportOpen((o) => !o)}
              style={{ height: 34, padding: '0 12px', fontSize: 12 }}
            >
              <Icon name="download" size={15} /> Export
            </Button>
            {exportOpen && canExport && (
              <div className="tp-ctx-menu" style={{ position: 'absolute', right: 0, top: 38, minWidth: 150 }}>
                <button type="button" onClick={() => handleExport('csv')}>Export CSV</button>
                <button type="button" onClick={() => handleExport('json')}>Export JSON</button>
              </div>
            )}
          </div>
        </div>
      </div>

      {regexErr && <div className="noc-alert-banner" style={{ marginBottom: 0 }}>{regexErr}</div>}

      {/* Main Split: Virtualized Table (~66%) + Diagnostic Inspector (~34%) */}
      <div className="lg-split">
        <section className="noc-card lg-table-card">
          {listQ.isLoading && allItems.length === 0 ? (
            <div style={{ padding: 18 }}>
              <Skeleton height={380} />
            </div>
          ) : (
            <div
              ref={scrollRef}
              className="lg-table-scroll"
              style={{ maxHeight: VIEWPORT_H }}
              onScroll={handleScroll}
              data-testid="logs-virtual-viewport"
            >
              <table className="noc-table lg-table" data-dm="LG-06">
                <thead>
                  <tr>
                    <th style={{ width: 124 }}>TIMESTAMP ↓</th>
                    <th style={{ width: 112 }}>SEVERITY</th>
                    <th style={{ width: 170 }}>SOURCE DEVICE</th>
                    <th style={{ width: 96 }}>EVENT ID</th>
                    <th>DIAGNOSTIC TRACE MESSAGE</th>
                  </tr>
                </thead>
                <tbody>
                  {allItems.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', padding: '38px 16px' }}>
                        <DataStateChip
                          state="no_data"
                          asOf={listQ.data?.meta.as_of}
                          source="EventLogs"
                          reason="No log records match the current time window and filter"
                        />
                        {/* Ensure LG-07 anchor present even on empty state */}
                        <span data-dm="LG-07" style={{ display: 'none' }} />
                      </td>
                    </tr>
                  ) : (
                    <>
                      {topPad > 0 && (
                        <tr className="lg-spacer" aria-hidden="true">
                          <td colSpan={5} style={{ height: topPad, padding: 0, border: 'none' }} />
                        </tr>
                      )}
                      {visibleItems.map((ev) => {
                        const isSel = ev.id === selectedId;
                        const isCrit = ev.severity === 'critical';
                        const devName = ev.device_name || ev.hostname || ev.app_name || 'NOC Platform';
                        const devIp = ev.device_ip || ev.source_ip || ev.source_type;
                        return (
                          <tr
                            key={ev.id}
                            className={isSel ? 'is-selected' : ''}
                            style={{ height: ROW_H, cursor: 'pointer' }}
                            onClick={() => setSelectedId(ev.id)}
                          >
                            <td className="noc-mono" style={{ fontSize: 12 }}>
                              {formatMsTimestamp(ev.occurred_at)}
                            </td>
                            <td>
                              <span
                                data-dm="LG-07"
                                className={`lg-sev-pill lg-sev-pill--${ev.severity} noc-mono`}
                              >
                                <span className="lg-sev-dot" />
                                {ev.severity.toUpperCase()}
                              </span>
                            </td>
                            <td>
                              <div style={{ fontWeight: 600, fontSize: 12.5 }}>{devName}</div>
                              <div className="noc-mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                                {devIp}
                              </div>
                            </td>
                            <td className="noc-mono" style={{ fontSize: 12, color: 'var(--accent-soft)' }}>
                              {ev.code}
                            </td>
                            <td
                              className="noc-mono lg-msg-cell"
                              style={{ color: isCrit ? 'var(--sev-critical)' : 'var(--text-primary)' }}
                              title={ev.message}
                            >
                              {ev.message}
                              {ev.occurrence_count > 1 && (
                                <span className="lg-occ-badge">×{ev.occurrence_count}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {bottomPad > 0 && (
                        <tr className="lg-spacer" aria-hidden="true">
                          <td colSpan={5} style={{ height: bottomPad, padding: 0, border: 'none' }} />
                        </tr>
                      )}
                    </>
                  )}
                </tbody>
              </table>
            </div>
          )}

          <footer className="lg-table-foot noc-mono">
            <div data-dm="LG-08" className="lg-foot-rate">
              {rawRate !== null ? (
                <>
                  <span>
                    Ingest Rate:{' '}
                    <strong>
                      {rawRate < 10 && rawRate > 0 ? rawRate.toFixed(1) : formatCount(Math.round(rawRate))} msgs/sec
                    </strong>
                  </span>
                  <span className="tp-sep">•</span>
                  <span>
                    Buffer: <strong>{bufClean !== null ? `${bufClean.toFixed(1)}% Clean` : '100.0% Clean'}</strong>
                  </span>
                </>
              ) : (
                <>
                  <span>Ingest Rate: </span>
                  <DataStateChip
                    state={statsQ.data?.collector_status === 'disconnected' ? 'collector_disconnected' : 'not_configured'}
                    source="Syslog Collector"
                    reason="No active syslog ingest heartbeat"
                  />
                </>
              )}
              {listQ.data?.anonymize && (
                <span className="lg-anon-pill" title="IP addresses pseudonymized via keyed HMAC-SHA256 (R-SEC-21)">
                  ANONYMIZED
                </span>
              )}
            </div>

            <div data-dm="LG-09" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {nextCursor && (
                <button
                  type="button"
                  className="lg-load-more noc-mono"
                  disabled={loadMoreMut.isPending}
                  onClick={() => loadMoreMut.mutate(nextCursor)}
                >
                  {loadMoreMut.isPending ? 'Loading…' : 'Load more'}
                </button>
              )}
              <span>
                Displaying <strong>{formatCount(allItems.length)}</strong> of{' '}
                <strong>{formatCount(totalFiltered)}</strong>
              </span>
            </div>
          </footer>
        </section>

        {/* Right Diagnostic Inspector Pane (LG-10..LG-15) */}
        <aside className="noc-card lg-inspector">
          <div className="lg-inspector__head" data-dm="LG-10">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="troubleshoot" size={18} className="ov-accent-icon" />
              <h2 className="lg-inspector__title">
                Inspector: {activeEvent ? activeEvent.code : '—'}
              </h2>
            </div>
            {activeEvent && (
              <span className={`lg-sev-pill lg-sev-pill--${activeEvent.severity} noc-mono`}>
                {activeEvent.severity.toUpperCase()}
              </span>
            )}
          </div>

          {!activeEvent ? (
            <div style={{ padding: '24px 0', display: 'grid', gap: 12 }}>
              <DataStateChip state="no_data" reason="Select an event row to inspect diagnostic payload" />
              <div data-dm="LG-11" />
              <div data-dm="LG-12" />
              <div data-dm="LG-13" />
              <div data-dm="LG-14" />
              <div data-dm="LG-15" />
            </div>
          ) : (
            <>
              <div className="lg-meta-grid" data-dm="LG-11">
                <div>
                  <span className="noc-micro">SOURCE DEVICE</span>
                  <strong>{activeEvent.device_name || activeEvent.hostname || activeEvent.app_name || '—'}</strong>
                  <small>{activeEvent.device_location || activeEvent.source_type}</small>
                </div>
                <div>
                  <span className="noc-micro">SUBNET / FABRIC</span>
                  <strong style={{ color: 'var(--accent)' }}>
                    {activeEvent.subnet_label || activeEvent.subnet_cidr || '—'}
                  </strong>
                  <small>{activeEvent.subnet_cidr || activeEvent.event_class}</small>
                </div>
                <div>
                  <span className="noc-micro">IP ADDRESS</span>
                  <strong className="noc-mono">{activeEvent.device_ip || activeEvent.source_ip || '—'}</strong>
                </div>
                <div>
                  <span className="noc-micro">HARDWARE MAC</span>
                  <strong className="noc-mono">{activeEvent.mac_address || '—'}</strong>
                </div>
                <div className="lg-meta-full">
                  <span className="noc-micro">INCIDENT STATE</span>
                  <div className="lg-inc-state" style={{ color: activeEvent.alert_id ? 'var(--sev-critical)' : 'var(--text-muted)' }}>
                    <span
                      className="noc-dot"
                      style={{
                        background: !activeEvent.alert_id
                          ? 'var(--border-strong)'
                          : activeEvent.alert?.status === 'resolved'
                            ? 'var(--status-live)'
                            : activeEvent.alert?.status === 'acknowledged'
                              ? 'var(--accent)'
                              : 'var(--sev-critical)',
                      }}
                    />
                    {activeEvent.incident_state || (activeEvent.alert_id ? `Linked (${activeEvent.alert_code})` : 'No incident')}
                  </div>
                </div>
              </div>

              <div className="lg-payload-sec" data-dm="LG-12">
                <div className="lg-payload-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="noc-micro">
                      {activeEvent.source_type === 'syslog' ? 'RAW SYSLOG PAYLOAD (JSON)' : 'RAW EVENT PAYLOAD (JSON)'}
                    </span>
                    <span className="lg-tag noc-mono">{activeEvent.source_type}</span>
                    <span className="lg-tag noc-mono">{activeEvent.event_class}</span>
                  </div>
                  <button
                    type="button"
                    className="lg-copy-btn noc-mono"
                    onClick={() => {
                      navigator.clipboard?.writeText(JSON.stringify(payloadObject, null, 2));
                      pushToast('Payload JSON copied to clipboard.', 'info');
                    }}
                  >
                    <Icon name="content_copy" size={13} /> Copy
                  </button>
                </div>
                <pre className="lg-json-box noc-mono">{renderJsonValue(payloadObject)}</pre>
              </div>

              <div className="lg-status-rows">
                <div className="lg-status-line" data-dm="LG-13">
                  <span>Response Status:</span>
                  <strong style={{ color: activeEvent.alert_id ? 'var(--accent)' : 'var(--text-muted)' }}>
                    {activeEvent.response_status || (activeEvent.alert_id ? 'Awaiting NOC Operator' : 'No linked alert')}
                  </strong>
                </div>
                <div className="lg-status-line" data-dm="LG-14" style={{ display: slaInfo ? 'flex' : 'none' }}>
                  <span>SLA Timer:</span>
                  {slaInfo && (
                    <span className="noc-mono">
                      <strong style={{ color: 'var(--text-primary)' }}>{formatHmsClock(slaInfo.elapsedSec)} elapsed</strong>{' '}
                      <span style={{ color: 'var(--text-muted)' }}>(SLA: {slaInfo.limitMin}m)</span>
                    </span>
                  )}
                </div>
              </div>

              <div className="lg-actions" data-dm="LG-15">
                <Button
                  variant="primary"
                  disabled={!canTriage || !activeEvent.alert_id || activeEvent.alert?.status === 'acknowledged' || ackMut.isPending}
                  title={
                    !canTriage
                      ? 'Triage, Operator, or Admin role required'
                      : !activeEvent.alert_id
                        ? 'No linked alert'
                        : 'Acknowledge linked incident'
                  }
                  onClick={() => ackMut.mutate(activeEvent.id)}
                  style={{ flex: 1, justifyContent: 'center', fontWeight: 700 }}
                >
                  <Icon name="verified" size={16} /> Acknowledge
                </Button>
                <Button
                  variant="ghost"
                  disabled={!canTriage || (!activeEvent.alert_id && !activeEvent.device_id) || escMut.isPending}
                  title={!canTriage ? 'Triage, Operator, or Admin role required' : 'Escalate event to L3 Engineering'}
                  onClick={() => escMut.mutate(activeEvent.id)}
                  style={{ flex: 1, justifyContent: 'center' }}
                >
                  <Icon name="call_split" size={16} /> Escalate
                </Button>
              </div>
            </>
          )}
        </aside>
      </div>

      {/* Bottom Stacked Velocity Area Chart (LG-16) */}
      <section className="noc-card lg-vel-card" data-dm="LG-16">
        <div className="lg-vel-head">
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="ssid_chart" size={18} className="ov-accent-icon" />
              <h2 className="ov-card-title">Real-Time Ingestion Velocity</h2>
            </div>
            <span className="noc-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              (Events / Second stacked by Severity)
            </span>
          </div>
          <div className="lg-vel-legend noc-mono">
            <span><i style={{ background: '#ffb4ab' }} /> Critical</span>
            <span><i style={{ background: '#00e5ff' }} /> Warning</span>
            <span><i style={{ background: '#bdd0ff' }} /> Info</span>
            <span style={{ color: 'var(--text-primary)', marginLeft: 8 }}>
              ⚡ Peak: <strong>{peakEps !== null ? `${formatCount(peakEps)} eps` : '—'}</strong>
            </span>
          </div>
        </div>
        <VelocityAreaChart buckets={velocityBuckets} />
      </section>
    </div>
  );
}
