import axios, { type AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { AuthSessionSchema, type AuthSession } from './schemas';

/**
 * In-memory-only access token holder (R-SEC-05).
 * Tokens MUST NEVER be persisted to browser storage.
 */
let memoryAccessToken: string | null = null;
let tokenListener: ((token: string | null) => void) | null = null;
let sessionExpiredListener: (() => void) | null = null;
let inflightRefresh: Promise<AuthSession | null> | null = null;

export function getAccessToken(): string | null {
  return memoryAccessToken;
}

export function setAccessToken(token: string | null): void {
  memoryAccessToken = token;
  if (tokenListener) tokenListener(token);
}

export function onAccessTokenChange(listener: ((token: string | null) => void) | null): void {
  tokenListener = listener;
}

export function onSessionExpired(listener: (() => void) | null): void {
  sessionExpiredListener = listener;
}

/**
 * Shared Axios client using relative `/api` URLs (zero frontend runtime env needed, R-INF-11).
 */
export const api = axios.create({
  baseURL: '',
  withCredentials: true,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
  },
});

/**
 * Perform a single-flight silent refresh using the HttpOnly SameSite=Strict `rt` cookie
 * plus the required `X-Requested-With: noc` CSRF header (ARCH §7).
 */
export async function refreshSession(): Promise<AuthSession | null> {
  if (inflightRefresh) return inflightRefresh;

  inflightRefresh = axios
    .post(
      '/api/auth/refresh',
      {},
      {
        withCredentials: true,
        timeout: 10000,
        headers: { 'X-Requested-With': 'noc' },
      }
    )
    .then((res) => {
      const parsed = AuthSessionSchema.safeParse(res.data);
      if (!parsed.success) {
        setAccessToken(null);
        return null;
      }
      setAccessToken(parsed.data.access_token);
      return parsed.data;
    })
    .catch(() => {
      setAccessToken(null);
      return null;
    })
    .finally(() => {
      inflightRefresh = null;
    });

  return inflightRefresh;
}

api.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  if (memoryAccessToken) {
    config.headers.Authorization = `Bearer ${memoryAccessToken}`;
  }
  return config;
});

interface RetryConfig extends InternalAxiosRequestConfig {
  _retried?: boolean;
}

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const original = error.config as RetryConfig | undefined;
    const url = original?.url || '';
    const isAuthCall =
      url.startsWith('/api/auth/login') ||
      url.startsWith('/api/auth/refresh') ||
      url.startsWith('/api/auth/logout');

    if (error.response?.status === 401 && original && !original._retried && !isAuthCall) {
      original._retried = true;
      const hadToken = Boolean(memoryAccessToken);
      const refreshed = await refreshSession();
      if (refreshed) {
        original.headers.Authorization = `Bearer ${refreshed.access_token}`;
        return api(original);
      }
      if (hadToken && sessionExpiredListener) {
        sessionExpiredListener();
      }
    }
    return Promise.reject(error);
  }
);
