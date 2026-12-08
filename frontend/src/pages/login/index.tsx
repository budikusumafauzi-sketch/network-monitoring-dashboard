import { useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import axios from 'axios';
import { useAuth } from '../../app/AuthContext';
import { Button, Icon, ModeBadge } from '../../components/ui/primitives';
import { ApiErrorSchema } from '../../lib/schemas';

export default function LoginPage() {
  const { user, meta, login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (user) {
    const fromState = location.state as { from?: string } | null;
    return <Navigate to={fromState?.from || '/'} replace />;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login(email.trim(), password);
      const fromState = location.state as { from?: string } | null;
      navigate(fromState?.from || '/', { replace: true });
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data) {
        const parsed = ApiErrorSchema.safeParse(err.response.data);
        setError(parsed.success ? parsed.data.message : 'Invalid credentials');
      } else {
        setError('Unable to reach authentication service');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="noc-login" data-dm="UA-4">
      <div className="noc-login__card">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 24,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="noc-brand__mark">
              <Icon name="radar" size={22} />
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 600 }}>NOC Console</div>
              <div className="noc-micro">Global Operations Access</div>
            </div>
          </div>
          <ModeBadge mode={meta?.data_mode} />
        </div>

        {error && (
          <div className="noc-alert-banner" role="alert">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate>
          <div className="noc-field">
            <label htmlFor="login-email" className="noc-micro">
              Operator Email
            </label>
            <input
              id="login-email"
              type="email"
              className="noc-input"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="operator@enterprise.internal"
            />
          </div>

          <div className="noc-field">
            <label htmlFor="login-password" className="noc-micro">
              Password
            </label>
            <input
              id="login-password"
              type="password"
              className="noc-input"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter password"
            />
          </div>

          <Button
            type="submit"
            variant="primary"
            disabled={submitting || !email.trim() || !password}
            style={{ width: '100%', height: 40, marginTop: 6 }}
          >
            <Icon name="lock_open" size={18} />
            <span>{submitting ? 'Authenticating…' : 'Sign In'}</span>
          </Button>
        </form>

        <div
          style={{
            marginTop: 20,
            paddingTop: 14,
            borderTop: '1px solid var(--border-subtle)',
            fontSize: 11.5,
            color: 'var(--text-muted)',
            fontFamily: 'var(--font-mono)',
          }}
        >
          {meta?.data_mode === 'demo'
            ? 'DEMO MODE • Accounts: @noc.demo (see DOKUMEN INFORMASI/01-application-access.md)'
            : 'Public registration is disabled. Contact NOC Lead for account provisioning.'}
        </div>
      </div>
    </div>
  );
}
