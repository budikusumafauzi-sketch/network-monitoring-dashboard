import { useEffect, useState, type ReactNode } from 'react';
import { dismissToast, subscribeToasts, type ToastItem } from '../../lib/format';
import { Icon } from './primitives';

export function ToastViewport() {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => subscribeToasts(setItems), []);

  if (items.length === 0) return null;
  return (
    <div className="noc-toasts" role="status" aria-live="polite" aria-atomic="false">
      {items.map((t) => (
        <div key={t.id} className={`noc-toast noc-toast--${t.tone}`}>
          <Icon
            name={
              t.tone === 'success'
                ? 'check_circle'
                : t.tone === 'error'
                  ? 'error'
                  : t.tone === 'warn'
                    ? 'warning'
                    : 'info'
            }
            size={16}
          />
          <span className="noc-toast__msg">{t.message}</span>
          <button
            type="button"
            className="noc-icon-btn"
            aria-label="Dismiss notification"
            onClick={() => dismissToast(t.id)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

/* ---------- Slide-over Drawer (UA-6, UA-7, UA-10, UA-14) ---------- */
export function Drawer({
  open,
  title,
  subtitle,
  width = 520,
  onClose,
  headerRight,
  footer,
  dm,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  width?: number;
  onClose: () => void;
  headerRight?: ReactNode;
  footer?: ReactNode;
  dm?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="noc-drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="noc-drawer"
        style={{ width: `min(100vw, ${width}px)` }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-dm={dm}
      >
        <header className="noc-drawer__header">
          <div style={{ minWidth: 0 }}>
            <h2 className="noc-drawer__title">{title}</h2>
            {subtitle && <div className="noc-drawer__sub">{subtitle}</div>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {headerRight}
            <button type="button" className="noc-icon-btn" aria-label="Close drawer" onClick={onClose}>
              <Icon name="close" size={18} />
            </button>
          </div>
        </header>
        <div className="noc-drawer__body">{children}</div>
        {footer && <footer className="noc-drawer__footer">{footer}</footer>}
      </aside>
    </div>
  );
}

/* ---------- Accessible Modal Dialog (UA-5, UA-10) ---------- */
export function Modal({
  open,
  title,
  subtitle,
  maxWidth = 520,
  onClose,
  footer,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  maxWidth?: number;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="noc-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="noc-modal"
        style={{ maxWidth }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="noc-modal__header">
          <div>
            <h2 className="noc-drawer__title">{title}</h2>
            {subtitle && <div className="noc-drawer__sub">{subtitle}</div>}
          </div>
          <button type="button" className="noc-icon-btn" aria-label="Close dialog" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </header>
        <div className="noc-modal__body">{children}</div>
        {footer && <footer className="noc-modal__footer">{footer}</footer>}
      </div>
    </div>
  );
}

/* ---------- Toggle Switch ---------- */
export function Toggle({
  checked,
  onChange,
  disabled = false,
  label,
  size = 'md',
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
  size?: 'sm' | 'md';
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={`noc-toggle ${checked ? 'is-on' : ''} noc-toggle--${size}`.trim()}
    >
      <span className="noc-toggle__thumb" />
    </button>
  );
}

/* ---------- Segmented Control (Low/Balanced/Aggressive, Active/History, 1h/6h/24h/7d) ---------- */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
  size = 'md',
  ariaLabel,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  ariaLabel?: string;
}) {
  return (
    <div
      className={`noc-seg noc-seg--${size}`}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          disabled={disabled}
          aria-pressed={value === opt.value}
          className={`noc-seg__btn ${value === opt.value ? 'is-active' : ''}`.trim()}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
