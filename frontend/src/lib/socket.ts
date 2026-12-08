import { io, type Socket } from 'socket.io-client';

export type SocketConnectionState = 'connected' | 'reconnecting' | 'offline';

/**
 * Create an authenticated WebSocket-only Socket.IO client (R-API-05, R-SEC-05).
 * Token passes via `auth.token` (never query string).
 */
export function createNocSocket(token: string): Socket {
  return io({
    transports: ['websocket'],
    auth: { token },
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 10000,
    randomizationFactor: 0.5,
    timeout: 10000,
  });
}

/**
 * Compute median of numeric RTT samples (SH-5: median of last 5 `v1:rtt.ping` acks).
 */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid]);
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}
