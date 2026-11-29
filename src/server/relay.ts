import { createHmac } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { MAX_SESSION_MS, parseClientMessage, type ServerEvent, type StartMessage } from '../protocol.js';
import type { SegmentFormatter } from './format.js';
import { RelaySession, type RelaySessionStats, type SegmentTiming } from './session.js';
import type { ProviderSpec } from './providers/types.js';
import type { SpeechChoice } from './region.js';

// Audio a warm start keeps while `refresh` runs: about 16 s at 16 kHz, 16-bit mono.
const MAX_STARTING_BYTES = 512 * 1024;

export interface VoiceUser {
  userId: string;
  languages?: readonly string[];
  speech?: SpeechChoice;
}

export class VoiceRefusal extends Error {
  constructor(readonly code: 'forbidden' | 'unauthorized' = 'forbidden') {
    super(`voice ${code}`);
  }
}

export interface VoiceMetric extends RelaySessionStats {
  event: 'voice.session';
  surface?: string;
  resumed: boolean;
  /** The session started on a standby socket that had signed in before the press. */
  warm: boolean;
  /** Client time from the press (or reconnect) until `start` was sent, as the client reports it. */
  waitMs?: number;
  /** Time the host's `authenticate` took for this session (cold sessions only). */
  authMs?: number;
  /** Time the host's `refresh` took for this session (warm sessions only). */
  refreshMs?: number;
  ms: number;
}

export interface VoiceRelayOptions {
  path: string;
  authenticate: (request: IncomingMessage, token: string | undefined) => Promise<VoiceUser | null>;
  /**
   * Reads the person's current settings (languages, speech choice, consent) before each session on a
   * standby socket, without the token: the sign-in is kept, the settings are not. Return null or throw
   * `VoiceRefusal` to refuse. Without it, a standby socket uses the settings from its sign-in.
   */
  refresh?: (request: IncomingMessage, user: VoiceUser) => Promise<VoiceUser | null>;
  providers: (request: IncomingMessage, start: StartMessage, user: VoiceUser) => ProviderSpec[];
  secret: string;
  allowOrigin?: (origin: string | undefined, request: IncomingMessage) => boolean;
  streamsPerUser?: number;
  streamsTotal?: number;
  /** Signed-in standby sockets per user; a new one replaces the oldest idle one. Default 4. */
  standbyPerUser?: number;
  standbyTotal?: number;
  /** A standby socket closes this long after it signed in, at its next idle moment; the client signs in again. Default 30 min. */
  standbyMs?: number;
  maxMs?: number;
  timing?: Partial<SegmentTiming>;
  metric?: (metric: VoiceMetric) => void;
  format?: SegmentFormatter;
  formatMs?: number;
}

export interface VoiceRelay {
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): void;
  /** Running dictation sessions. */
  readonly active: number;
  /** Signed-in standby sockets, idle or running a session. */
  readonly standby: number;
}

interface StandbySocket {
  idle(): boolean;
  evict(): void;
}

export function deviceIdFor(secret: string, userId: string): string {
  const digest = createHmac('sha256', secret).update(`voice-input:${userId}`).digest('hex').slice(0, 15);
  return ((BigInt(`0x${digest}`) % 9_000_000_000_000_000n) + 1_000_000_000_000_000n).toString();
}

function reject(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createVoiceRelay(options: VoiceRelayOptions): VoiceRelay {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  const perUser = new Map<string, number>();
  const standbys = new Map<string, Set<StandbySocket>>();
  let total = 0;
  let standbyCount = 0;
  const limitPerUser = options.streamsPerUser ?? 2;
  const limitTotal = options.streamsTotal ?? 200;
  const standbyPerUser = options.standbyPerUser ?? 4;
  const standbyTotal = options.standbyTotal ?? 5000;
  const standbyMs = options.standbyMs ?? 30 * 60_000;
  const maxMs = options.maxMs ?? MAX_SESSION_MS;

  const serve = (ws: WebSocket, request: IncomingMessage) => {
    let session: RelaySession | undefined;
    let current: { start: StartMessage; began: number; warm: boolean; authMs?: number; refreshMs?: number; userId: string } | undefined;
    // A warm start waits for `refresh`: its audio, finish and cancel wait with it.
    let starting: { audio: Buffer[]; bytes: number; finish: boolean; cancel: boolean } | undefined;
    let user: VoiceUser | undefined;
    let standby: StandbySocket | undefined;
    let expired = false;
    let expireTimer: NodeJS.Timeout | undefined;
    let authenticating = false;
    const opened = Date.now();
    let alive = true;

    const send = (event: ServerEvent) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
    };
    const end = () => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000);
    };
    const refuse = (code: 'unauthorized' | 'forbidden' | 'limit' | 'providers_unavailable' | 'bad_request', retryable: boolean) => {
      send({ type: 'error', code, retryable });
      end();
    };
    const leaveStandby = () => {
      if (!standby || !user) return;
      const set = standbys.get(user.userId);
      if (set?.delete(standby)) {
        standbyCount--;
        if (!set.size) standbys.delete(user.userId);
      }
      standby = undefined;
    };

    // Called once when a session ends, from RelaySession.shutdown.
    const ended = (ending: RelaySession) => {
      if (session !== ending || !current) return;
      const info = current;
      session = undefined;
      current = undefined;
      const n = (perUser.get(info.userId) ?? 1) - 1;
      if (n > 0) perUser.set(info.userId, n);
      else perUser.delete(info.userId);
      total--;
      const metric: VoiceMetric = {
        event: 'voice.session',
        ...ending.stats,
        resumed: info.start.fromMs > 0,
        warm: info.warm,
        ms: Date.now() - info.began,
      };
      if (info.start.surface) metric.surface = info.start.surface;
      if (info.start.waitMs !== undefined) metric.waitMs = info.start.waitMs;
      if (info.authMs !== undefined) metric.authMs = info.authMs;
      if (info.refreshMs !== undefined) metric.refreshMs = info.refreshMs;
      options.metric?.(metric);
      if (!standby || expired || ending.stats.outcome === 'error') end();
    };

    const begin = (message: StartMessage, who: VoiceUser, warm: boolean, timing: { authMs?: number; refreshMs?: number } = {}) => {
      if ((perUser.get(who.userId) ?? 0) >= limitPerUser || total >= limitTotal) {
        refuse('limit', true);
        return;
      }
      const languages = who.languages?.length ? [...who.languages].slice(0, 4) : message.languages;
      const chain = options.providers(request, { ...message, languages }, who);
      if (!chain.length) {
        refuse('providers_unavailable', false);
        return;
      }
      perUser.set(who.userId, (perUser.get(who.userId) ?? 0) + 1);
      total++;
      current = { start: message, began: warm ? Date.now() : opened, warm, userId: who.userId, ...timing };
      let created: RelaySession | undefined;
      created = new RelaySession({
        start: message,
        providers: chain,
        context: { userId: who.userId, deviceId: deviceIdFor(options.secret, who.userId), languages },
        send,
        close: () => {
          if (created) ended(created);
        },
        maxMs,
        ...(options.timing ? { timing: options.timing } : {}),
        ...(options.format ? { format: options.format } : {}),
        ...(options.formatMs !== undefined ? { formatMs: options.formatMs } : {}),
      });
      session = created;
    };

    const signIn = async (token: string | undefined): Promise<{ who: VoiceUser | null; refused: 'forbidden' | 'unauthorized'; ms: number }> => {
      const t0 = Date.now();
      try {
        return { who: await options.authenticate(request, token), refused: 'unauthorized', ms: Date.now() - t0 };
      } catch (error) {
        return { who: null, refused: error instanceof VoiceRefusal ? error.code : 'unauthorized', ms: Date.now() - t0 };
      }
    };

    const warmStart = (message: StartMessage, signedIn: VoiceUser) => {
      const refresh = options.refresh;
      if (!refresh) {
        begin(message, signedIn, true);
        return;
      }
      const queued = { audio: [] as Buffer[], bytes: 0, finish: false, cancel: false };
      starting = queued;
      const t0 = Date.now();
      void (async () => {
        let who: VoiceUser | null;
        let refused: 'forbidden' | 'unauthorized' = 'unauthorized';
        try {
          who = await refresh(request, signedIn);
        } catch (error) {
          who = null;
          if (error instanceof VoiceRefusal) refused = error.code;
        }
        if (starting !== queued) return;
        starting = undefined;
        if (ws.readyState !== ws.OPEN || queued.cancel) return;
        if (!who || who.userId !== signedIn.userId) {
          leaveStandby();
          refuse(refused, false);
          return;
        }
        begin(message, who, true, { refreshMs: Date.now() - t0 });
        if (!session) return;
        for (const frame of queued.audio) session.audio(frame);
        if (queued.finish) session.finish();
      })();
    };

    const becomeStandby = (who: VoiceUser): boolean => {
      let set = standbys.get(who.userId);
      if (set && set.size >= standbyPerUser) {
        const oldest = [...set].find((s) => s.idle());
        if (!oldest) return false;
        oldest.evict();
      }
      if (standbyCount >= standbyTotal) return false;
      set = standbys.get(who.userId) ?? new Set();
      standbys.set(who.userId, set);
      standby = {
        idle: () => !session,
        evict: () => {
          leaveStandby();
          refuse('limit', false);
        },
      };
      set.add(standby);
      standbyCount++;
      expireTimer = setTimeout(() => {
        expired = true;
        if (!session) end();
      }, standbyMs);
      return true;
    };

    const authTimer = setTimeout(() => {
      if (!session && !user) {
        send({ type: 'error', code: 'timeout', retryable: true });
        end();
      }
    }, 10_000);
    const ping = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, 20_000);
    ws.on('pong', () => {
      alive = true;
    });

    ws.on('message', (data: RawData, binary: boolean) => {
      alive = true;
      if (binary) {
        if (!session && !starting) return;
        const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        if (session) session.audio(buffer);
        else if (starting && starting.bytes + buffer.length <= MAX_STARTING_BYTES) {
          starting.audio.push(buffer);
          starting.bytes += buffer.length;
        }
        return;
      }
      const message = parseClientMessage(data.toString());
      if (!message) {
        refuse('bad_request', false);
        return;
      }
      if (message.type === 'cancel') {
        if (starting) starting.cancel = true;
        starting = undefined;
        session?.cancel();
        if (!standby) end();
        return;
      }
      if (message.type === 'finish') {
        if (starting) starting.finish = true;
        session?.finish();
        return;
      }
      if (authenticating) return;
      if (message.type === 'auth') {
        if (user) return;
        authenticating = true;
        void (async () => {
          const { who, refused } = await signIn(message.token);
          authenticating = false;
          if (ws.readyState !== ws.OPEN) return;
          if (!who) {
            refuse(refused, false);
            return;
          }
          user = who;
          clearTimeout(authTimer);
          if (!becomeStandby(who)) {
            refuse('limit', false);
            return;
          }
          send({ type: 'authed' });
        })();
        return;
      }
      if (session || starting) return;
      if (standby && user) {
        warmStart(message, user);
        return;
      }
      if (user) return;
      authenticating = true;
      void (async () => {
        const { who, refused, ms } = await signIn(message.token);
        authenticating = false;
        if (ws.readyState !== ws.OPEN) return;
        if (!who) {
          refuse(refused, false);
          return;
        }
        user = who;
        clearTimeout(authTimer);
        begin(message, who, false, { authMs: ms });
      })();
    });

    ws.on('close', () => {
      starting = undefined;
      clearTimeout(authTimer);
      clearTimeout(expireTimer);
      clearInterval(ping);
      session?.shutdown();
      leaveStandby();
    });
    ws.on('error', () => ws.terminate());
  };

  return {
    handleUpgrade(request, socket, head) {
      let pathname: string;
      try {
        pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      } catch {
        return false;
      }
      if (pathname !== options.path) return false;
      const origin = request.headers.origin;
      if (options.allowOrigin && !options.allowOrigin(origin, request)) {
        reject(socket, '403 Forbidden');
        return true;
      }
      wss.handleUpgrade(request, socket, head, (ws) => serve(ws, request));
      return true;
    },
    close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
    get active() {
      return total;
    },
    get standby() {
      return standbyCount;
    },
  };
}

export function attachVoiceRelay(server: Server, options: VoiceRelayOptions): VoiceRelay {
  const relay = createVoiceRelay(options);
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    relay.handleUpgrade(request, socket, head);
  });
  return relay;
}
