import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import {
  api,
  onAccessTokenChange,
  onSessionExpired,
  refreshSession,
  setAccessToken,
} from '../lib/api';
import {
  AppMetaSchema,
  AuthSessionSchema,
  type AppMeta,
  type User,
} from '../lib/schemas';

export interface AuthContextValue {
  user: User | null;
  accessToken: string | null;
  meta: AppMeta | null;
  clockOffsetMs: number;
  loading: boolean;
  sessionExpired: boolean;
  clearSessionExpired: () => void;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [meta, setMeta] = useState<AppMeta | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [loading, setLoading] = useState(true);
  const [sessionExpired, setSessionExpired] = useState(false);

  useEffect(() => {
    onAccessTokenChange((next) => setToken(next));
    onSessionExpired(() => {
      setUser(null);
      setToken(null);
      setSessionExpired(true);
    });
    return () => {
      onAccessTokenChange(null);
      onSessionExpired(null);
    };
  }, []);

  // Load public /api/meta (mode badge + server clock offset) and attempt silent refresh on boot
  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const metaRes = await api.get('/api/meta');
        const parsedMeta = AppMetaSchema.safeParse(metaRes.data);
        if (active && parsedMeta.success) {
          setMeta(parsedMeta.data);
          if (parsedMeta.data.server_time) {
            const srvMs = Date.parse(parsedMeta.data.server_time);
            if (Number.isFinite(srvMs)) setClockOffsetMs(srvMs - Date.now());
          }
        }
      } catch {
        // Keep null meta; UI displays honest unavailable state
      }

      const session = await refreshSession();
      if (active) {
        if (session) {
          setUser(session.user);
          setToken(session.access_token);
        }
        setLoading(false);
      }
    }
    init();
    return () => {
      active = false;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.post('/api/auth/login', { email, password });
    let sessionPayload = res.data;
    if (sessionPayload && sessionPayload.mfa_required === true && sessionPayload.challenge_token && sessionPayload.options) {
      const assertion = await startAuthentication({ optionsJSON: sessionPayload.options });
      const verified = await api.post('/api/auth/mfa/authenticate/verify', {
        challenge_token: sessionPayload.challenge_token,
        response: assertion,
      });
      sessionPayload = verified.data;
    }
    const parsed = AuthSessionSchema.parse(sessionPayload);
    setAccessToken(parsed.access_token);
    setUser(parsed.user);
    setSessionExpired(false);
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.post('/api/auth/logout', {}, { headers: { 'X-Requested-With': 'noc' } });
    } catch {
      // Clear local in-memory session even if request fails
    } finally {
      setAccessToken(null);
      setUser(null);
      setSessionExpired(false);
    }
  }, []);

  const clearSessionExpired = useCallback(() => setSessionExpired(false), []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      accessToken: token,
      meta,
      clockOffsetMs,
      loading,
      sessionExpired,
      clearSessionExpired,
      login,
      logout,
    }),
    [user, token, meta, clockOffsetMs, loading, sessionExpired, clearSessionExpired, login, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- co-located typed context hook
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
