import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import { AuthProvider, useAuth } from './AuthContext';
import { createNocSocket, median, type SocketConnectionState } from '../lib/socket';
import { ConfigRevisionEventSchema, HealthStatusEventSchema } from '../lib/schemas';
import { queryKeys } from '../lib/queryKeys';

export interface RealtimeContextValue {
  socket: Socket | null;
  connectionState: SocketConnectionState;
  rttMs: number | null;
  criticalOpenCount: number;
  setCriticalOpenCount: (n: number) => void;
  liveHealth: { status: 'NOMINAL' | 'DEGRADED' | 'DOWN'; reasons: string[] } | null;
}

const RealtimeContext = createContext<RealtimeContextValue>({
  socket: null,
  connectionState: 'offline',
  rttMs: null,
  criticalOpenCount: 0,
  setCriticalOpenCount: () => {},
  liveHealth: null,
});

function RealtimeProvider({ children }: { children: ReactNode }) {
  const { accessToken, user } = useAuth();
  const qc = useQueryClient();
  const socketRef = useRef<Socket | null>(null);
  const [socket, setSocket] = useState<Socket | null>(null);
  const [connectionState, setConnectionState] = useState<SocketConnectionState>('offline');
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [criticalOpenCount, setCriticalOpenCount] = useState(0);
  const [liveHealth, setLiveHealth] = useState<{
    status: 'NOMINAL' | 'DEGRADED' | 'DOWN';
    reasons: string[];
  } | null>(null);
  const rttSamplesRef = useRef<number[]>([]);

  // Connect when user authenticates; re-auth in place when access token silently rotates
  useEffect(() => {
    if (!user || !accessToken) {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
        setSocket(null);
      }
      setConnectionState('offline');
      setRttMs(null);
      rttSamplesRef.current = [];
      return;
    }

    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.auth = { token: accessToken };
      socketRef.current.emit('v1:auth.refresh', { token: accessToken });
      return;
    }

    const s = createNocSocket(accessToken);
    socketRef.current = s;
    setSocket(s);

    const measureRtt = () => {
      if (!s.connected) return;
      const t0 = performance.now();
      s.timeout(5000).emit('v1:rtt.ping', {}, (err: Error | null) => {
        if (err) return;
        const elapsed = Math.max(0, performance.now() - t0);
        const next = [...rttSamplesRef.current.slice(-4), elapsed];
        rttSamplesRef.current = next;
        setRttMs(median(next));
      });
    };

    const onConnect = () => {
      setConnectionState('connected');
      measureRtt();
      qc.invalidateQueries({ queryKey: queryKeys.platformStatus });
    };

    const onDisconnect = () => {
      setConnectionState('reconnecting');
      setRttMs(null);
    };

    const onConnectError = () => {
      setConnectionState('offline');
      setRttMs(null);
    };

    const onConfigRevision = (raw: unknown) => {
      const parsed = ConfigRevisionEventSchema.safeParse(raw);
      if (!parsed.success) return;
      qc.invalidateQueries({ queryKey: queryKeys.settings });
      qc.invalidateQueries({ queryKey: queryKeys.meta });
    };

    const onHealthStatus = (raw: unknown) => {
      const parsed = HealthStatusEventSchema.safeParse(raw);
      if (!parsed.success) return;
      setLiveHealth({ status: parsed.data.status, reasons: parsed.data.reasons });
    };

    s.on('connect', onConnect);
    s.on('disconnect', onDisconnect);
    s.on('connect_error', onConnectError);
    s.io.on('reconnect_attempt', () => setConnectionState('reconnecting'));
    s.io.on('reconnect_failed', () => setConnectionState('offline'));
    s.on('v1:config.revision', onConfigRevision);
    s.on('v1:health.status', onHealthStatus);

    const pingTimer = window.setInterval(measureRtt, 10000);

    return () => {
      window.clearInterval(pingTimer);
      s.off('connect', onConnect);
      s.off('disconnect', onDisconnect);
      s.off('connect_error', onConnectError);
      s.off('v1:config.revision', onConfigRevision);
      s.off('v1:health.status', onHealthStatus);
      s.disconnect();
      socketRef.current = null;
      setSocket(null);
    };
  }, [user?.id, qc]); // eslint-disable-line react-hooks/exhaustive-deps -- token rotation handled via separate effect below

  useEffect(() => {
    const s = socketRef.current;
    if (s && accessToken) {
      s.auth = { token: accessToken };
      if (s.connected) {
        s.emit('v1:auth.refresh', { token: accessToken });
      }
    }
  }, [accessToken]);

  const value = useMemo<RealtimeContextValue>(
    () => ({
      socket,
      connectionState,
      rttMs,
      criticalOpenCount,
      setCriticalOpenCount,
      liveHealth,
    }),
    [socket, connectionState, rttMs, criticalOpenCount, liveHealth]
  );

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

const defaultQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 3000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={defaultQueryClient}>
      <AuthProvider>
        <RealtimeProvider>{children}</RealtimeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- co-located typed context hook
export function useSocket(): Socket | null {
  return useContext(RealtimeContext).socket;
}

// eslint-disable-next-line react-refresh/only-export-components -- co-located typed context hook
export function useRealtime(): RealtimeContextValue {
  return useContext(RealtimeContext);
}
