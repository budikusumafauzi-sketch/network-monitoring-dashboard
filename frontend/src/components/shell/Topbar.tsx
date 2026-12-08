import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Icon, ModeBadge } from '../ui/primitives';
import { formatClock, getInitials } from '../../lib/format';
import type { DataMode, User } from '../../lib/schemas';
import type { SocketConnectionState } from '../../lib/socket';

export interface TopbarProps {
  breadcrumb: [string, string, string];
  connectionState: SocketConnectionState;
  rttMs: number | null;
  timeZone: string;
  clockOffsetMs: number;
  sysStatus: 'NOMINAL' | 'DEGRADED' | 'DOWN';
  sysReasons: string[];
  dataMode: DataMode | null;
  user: User | null;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  onLogout: () => void;
}

const STATIC_PAGES = [
  { label: 'Network Overview', path: '/', kind: 'Page' },
  { label: 'Device List: Core Network', path: '/devices', kind: 'Page' },
  { label: 'Network Topology Map', path: '/topology', kind: 'Page' },
  { label: 'Live Logs: All Systems', path: '/logs', kind: 'Page' },
  { label: 'Live Alerts Dashboard', path: '/alerts', kind: 'Page' },
  { label: 'Settings Console', path: '/settings', kind: 'Page' },
];

export function Topbar({
  breadcrumb,
  connectionState,
  rttMs,
  timeZone,
  clockOffsetMs,
  sysStatus,
  sysReasons,
  dataMode,
  user,
  menuOpen,
  onMenuOpenChange,
  onLogout,
}: TopbarProps) {
  const navigate = useNavigate();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now() + clockOffsetMs);

  // Tick live clock once per second (SH-6)
  useEffect(() => {
    setNowMs(Date.now() + clockOffsetMs);
    const id = window.setInterval(() => setNowMs(Date.now() + clockOffsetMs), 1000);
    return () => window.clearInterval(id);
  }, [clockOffsetMs]);

  // Global keyboard shortcuts `/` and `Ctrl+K` / `Cmd+K` focus search; `Esc` closes menus
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        setSearchOpen(true);
      } else if (e.key === '/' && !inInput) {
        e.preventDefault();
        searchInputRef.current?.focus();
        setSearchOpen(true);
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        onMenuOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onMenuOpenChange]);

  // Close avatar popover on outside click
  useEffect(() => {
    if (!menuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onMenuOpenChange(false);
      }
    };
    window.addEventListener('mousedown', onClick);
    return () => window.removeEventListener('mousedown', onClick);
  }, [menuOpen, onMenuOpenChange]);

  const syncLabel =
    connectionState === 'connected'
      ? 'Live Sync'
      : connectionState === 'reconnecting'
        ? 'Reconnecting…'
        : 'Offline';

  const sysClass =
    sysStatus === 'NOMINAL'
      ? 'noc-sys-pill--nominal'
      : sysStatus === 'DEGRADED'
        ? 'noc-sys-pill--degraded'
        : 'noc-sys-pill--down';

  const trimmed = query.trim().toLowerCase();
  const quickMatches = trimmed
    ? STATIC_PAGES.filter((p) => p.label.toLowerCase().includes(trimmed))
    : STATIC_PAGES;

  return (
    <header className="noc-topbar">
      <div className="noc-breadcrumb" data-dm="SH-2" aria-label="Cluster breadcrumb">
        <Icon name="hub" size={16} />
        <span>{breadcrumb[0]}</span>
        <span className="noc-breadcrumb__sep">/</span>
        <span>{breadcrumb[1]}</span>
        <span className="noc-breadcrumb__sep">/</span>
        <span className="noc-breadcrumb__leaf">{breadcrumb[2]}</span>
      </div>

      <div className="noc-search" data-dm="SH-3">
        <Icon name="search" className="noc-search__icon" />
        <input
          ref={searchInputRef}
          type="search"
          className="noc-search__input"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSearchOpen(true);
          }}
          onFocus={() => setSearchOpen(true)}
          onBlur={() => window.setTimeout(() => setSearchOpen(false), 160)}
          placeholder="Query node, ASN, IP, or telemetry metric…"
          aria-label="Global search"
        />
        <span className="noc-search__kbd" aria-hidden="true">
          /
        </span>
        {searchOpen && (
          <div className="noc-search__panel" role="listbox" aria-label="Search suggestions">
            <div className="noc-micro" style={{ marginBottom: 6 }}>
              Quick Navigation {trimmed ? `• "${query.trim()}"` : ''}
            </div>
            {quickMatches.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                No matching pages. Full device/alert/event search connects in P1.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {quickMatches.map((item) => (
                  <button
                    key={item.path}
                    type="button"
                    className="noc-btn noc-btn--ghost"
                    style={{ justifyContent: 'space-between', height: 32, padding: '0 8px' }}
                    onMouseDown={() => {
                      navigate(item.path);
                      setSearchOpen(false);
                      setQuery('');
                    }}
                  >
                    <span>{item.label}</span>
                    <span className="noc-micro">{item.kind}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="noc-topbar__telemetry">
        <div
          className="noc-meta-chip"
          data-dm="SH-4"
          title={`WebSocket status: ${syncLabel}`}
        >
          <span className={`noc-dot noc-dot--${connectionState}`} />
          <span>{syncLabel}</span>
        </div>

        <div
          className="noc-meta-chip"
          data-dm="SH-5"
          title="Browser to API WebSocket round-trip time (median of last 5 pings)"
        >
          <span style={{ color: 'var(--text-muted)' }}>RTT:</span>
          <span>{rttMs !== null ? `${rttMs}ms` : '—'}</span>
        </div>

        <div className="noc-meta-chip" data-dm="SH-6" title={`Timezone: ${timeZone}`}>
          <Icon name="schedule" size={14} />
          <span>{formatClock(nowMs, timeZone)}</span>
        </div>

        <div
          className={`noc-sys-pill ${sysClass}`}
          data-dm="SH-7"
          title={sysReasons.length > 0 ? sysReasons.join('; ') : 'All platform dependencies ready'}
        >
          <span
            className="noc-dot"
            style={{
              background:
                sysStatus === 'NOMINAL'
                  ? 'var(--accent)'
                  : sysStatus === 'DEGRADED'
                    ? 'var(--status-amber)'
                    : 'var(--sev-critical)',
            }}
          />
          <span>SYS {sysStatus}</span>
        </div>

        <ModeBadge mode={dataMode} />

        <div className="noc-avatar-wrap" ref={menuRef} data-dm="SH-9">
          <button
            type="button"
            className="noc-avatar"
            onClick={() => onMenuOpenChange(!menuOpen)}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            aria-label="Profile and sign out"
          >
            {getInitials(user?.display_name || user?.username)}
          </button>
          {menuOpen && (
            <div className="noc-popover" role="menu">
              <div className="noc-popover__name">{user?.display_name || 'Operator'}</div>
              <div className="noc-popover__meta">{user?.email}</div>
              <div className="noc-popover__meta" style={{ textTransform: 'uppercase', marginTop: 4 }}>
                Role: {user?.role}
                {user?.job_title ? ` • ${user.job_title}` : ''}
              </div>
              <div className="noc-popover__divider" />
              <Button
                variant="secondary"
                style={{ width: '100%', justifyContent: 'flex-start' }}
                onClick={() => {
                  onMenuOpenChange(false);
                  onLogout();
                }}
              >
                <Icon name="logout" size={16} />
                <span>Sign out</span>
              </Button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
