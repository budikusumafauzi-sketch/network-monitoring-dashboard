import { NavLink } from 'react-router-dom';
import { Icon } from '../ui/primitives';
import { getInitials } from '../../lib/format';
import type { User } from '../../lib/schemas';

const NAV_ITEMS = [
  { to: '/', label: 'Overview', icon: 'dashboard', end: true },
  { to: '/devices', label: 'Devices', icon: 'dns', end: false },
  { to: '/topology', label: 'Topology', icon: 'hub', end: false },
  { to: '/logs', label: 'Logs', icon: 'terminal', end: false },
  { to: '/alerts', label: 'Alerts', icon: 'notifications_active', end: false, hasAlertDot: true },
  { to: '/settings', label: 'Settings', icon: 'settings', end: false },
] as const;

export function Sidebar({
  user,
  criticalOpenCount,
  onAvatarClick,
}: {
  user: User | null;
  criticalOpenCount: number;
  onAvatarClick?: () => void;
}) {
  return (
    <aside className="noc-sidebar" aria-label="Primary navigation" data-dm="SH-1">
      <div className="noc-brand">
        <div className="noc-brand__mark">
          <Icon name="radar" size={22} />
        </div>
        <span className="noc-brand__text">NOC</span>
      </div>

      <nav className="noc-nav">
        {NAV_ITEMS.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            className={({ isActive }) => `noc-nav__item ${isActive ? 'is-active' : ''}`.trim()}
          >
            <Icon name={item.icon} size={21} />
            <span className="noc-nav__label">{item.label}</span>
            {'hasAlertDot' in item && item.hasAlertDot && criticalOpenCount > 0 && (
              <span
                className="noc-nav__dot"
                aria-label={`${criticalOpenCount} critical alerts open`}
                data-testid="alerts-critical-dot"
              />
            )}
          </NavLink>
        ))}
      </nav>

      <button
        type="button"
        className="noc-avatar"
        title={user ? `${user.display_name} (${user.role})` : 'Account'}
        onClick={onAvatarClick}
        aria-label="Open account menu"
      >
        {getInitials(user?.display_name || user?.username)}
      </button>
    </aside>
  );
}
