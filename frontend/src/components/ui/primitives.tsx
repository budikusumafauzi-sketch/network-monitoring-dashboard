import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import type { DataMode, FreshnessState } from '../../lib/schemas';
import { formatStaleAge } from '../../lib/format';

export function Icon({
  name,
  size,
  className = '',
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  return (
    <span
      className={`material-symbols-outlined ${className}`.trim()}
      style={size ? { fontSize: `${size}px` } : undefined}
      aria-hidden="true"
    >
      {name}
    </span>
  );
}

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  dm?: string;
  title?: string;
  subtitle?: string;
  right?: ReactNode;
  children: ReactNode;
}

export function Card({ dm, title, subtitle, right, className = '', children, ...rest }: CardProps) {
  return (
    <section
      className={`noc-card ${className}`.trim()}
      data-dm={dm}
      {...rest}
    >
      {(title || right) && (
        <header className="noc-card__header">
          <div>
            {title && <div className="noc-micro">{title}</div>}
            {subtitle && (
              <div style={{ color: 'var(--text-muted)', fontSize: 12, marginTop: 2 }}>
                {subtitle}
              </div>
            )}
          </div>
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost';
}

export function Button({
  variant = 'secondary',
  className = '',
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`noc-btn noc-btn--${variant} ${className}`.trim()}
      {...rest}
    />
  );
}

export function Chip({
  label,
  count,
  active = false,
  onClick,
}: {
  label: string;
  count?: number;
  active?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      className={`noc-chip ${active ? 'is-active' : ''}`.trim()}
      onClick={onClick}
      aria-pressed={active}
    >
      <span>{label}</span>
      {count !== undefined && <span style={{ opacity: 0.85 }}>({count})</span>}
    </button>
  );
}

export function Badge({
  tone = 'neutral',
  children,
}: {
  tone?: 'critical' | 'warning' | 'info' | 'neutral';
  children: ReactNode;
}) {
  return <span className={`noc-badge noc-badge--${tone}`}>{children}</span>;
}

export function StatusPill({
  status,
}: {
  status: 'up' | 'down' | 'warning' | 'unknown';
}) {
  const label =
    status === 'up' ? 'UP' : status === 'down' ? 'DOWN' : status === 'warning' ? 'WARN' : '—';
  return <span className={`noc-status-pill noc-status-pill--${status}`}>{label}</span>;
}

export function Skeleton({
  width = '100%',
  height = 16,
}: {
  width?: number | string;
  height?: number | string;
}) {
  return (
    <div
      className="noc-skeleton"
      style={{ width, height }}
      aria-hidden="true"
    />
  );
}

/**
 * Honest per-component data-quality state chip (DESIGN §4.4, UA-2, R-DATA-07).
 * Hidden when state === 'fresh'.
 */
export function DataStateChip({
  state,
  asOf,
  source,
  reason,
}: {
  state: FreshnessState;
  asOf?: string;
  source?: string;
  reason?: string;
}) {
  if (state === 'fresh') return null;

  const staleAge = state === 'stale' ? formatStaleAge(asOf) : null;
  const copyMap: Record<Exclude<FreshnessState, 'fresh'>, string> = {
    stale: staleAge ? `STALE · ${staleAge}` : 'STALE',
    no_data: 'NO DATA',
    unsupported: 'UNSUPPORTED',
    not_configured: 'NOT CONFIGURED',
    collector_disconnected: 'COLLECTOR OFFLINE',
    error: 'COLLECTION ERROR',
  };

  const toneClass =
    state === 'error' || state === 'collector_disconnected'
      ? 'noc-state-chip--error'
      : state === 'stale'
        ? 'noc-state-chip--warn'
        : '';

  const tooltip = [
    source ? `Source: ${source}` : null,
    asOf ? `As of: ${asOf}` : null,
    reason || null,
  ]
    .filter(Boolean)
    .join(' • ');

  return (
    <span
      className={`noc-state-chip ${toneClass}`.trim()}
      title={tooltip || copyMap[state]}
      data-state={state}
    >
      {copyMap[state]}
    </span>
  );
}

/**
 * Persistent deployment mode pill in the topbar & login page (DESIGN SH-8, UA-1, R-DATA-01).
 */
export function ModeBadge({ mode }: { mode: DataMode | undefined | null }) {
  if (!mode) return null;
  const isDemo = mode === 'demo';
  return (
    <span
      className={`noc-mode-badge ${isDemo ? 'noc-mode-badge--demo' : 'noc-mode-badge--live'}`}
      data-dm="SH-8"
      title={
        isDemo
          ? 'Deterministic simulated DEMO dataset (collectors disabled)'
          : 'Real-time LIVE telemetry mode'
      }
    >
      <span
        className="noc-dot"
        style={{ background: isDemo ? 'var(--status-amber)' : 'var(--status-live)' }}
      />
      {isDemo ? 'DEMO DATA' : 'LIVE'}
    </span>
  );
}
