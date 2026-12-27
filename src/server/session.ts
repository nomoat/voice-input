import { FRAME_BYTES, FRAME_MS, MAX_SESSION_MS, type ServerEvent, type StartMessage } from '../protocol.js';
import { DEFAULT_FORMAT_MS, type SegmentFormatter } from './format.js';
import { frameRms, PauseDetector } from './pause.js';
import { Segment } from './segment.js';
import { acceptTidy } from './tidy.js';
import type { ProviderContext, ProviderSpec } from './providers/types.js';

export interface SegmentTiming {
  minMs: number;
  maxMs: number;
  idleCutMs: number;
}

export const DEFAULT_TIMING: SegmentTiming = { minMs: 20_000, maxMs: 60_000, idleCutMs: 1_500 };

export interface FormatStats {
  used: number;
  skipped: number;
  fallback: number;
  maxMs: number;
}

export interface RelaySessionStats {
  frames: number;
  segments: number;
  failovers: number;
  providers: string[];
  outcome: 'done' | 'cancelled' | 'error' | 'closed';
  error?: string;
  format?: FormatStats;
  /** Audio position of the first voiced frame: how long after the press the person began to speak. */
  voiceMs?: number;
  /** Time to connect the speech service for the first voiced segment. */
  connectMs?: number;
  /** From the arrival of the first voiced frame to the first interim text sent. */
  firstTextMs?: number;
}

export interface RelaySessionOptions {
  start: StartMessage;
  providers: ProviderSpec[];
  context: ProviderContext;
  send: (event: ServerEvent) => void;
  close: () => void;
  maxMs?: number;
  timing?: Partial<SegmentTiming>;
  maxOpenSegments?: number;
  format?: SegmentFormatter;
  formatMs?: number;
}

export class RelaySession {
  private frame: number;
  private nextSeg: number;
  private current: Segment | undefined;
  private readonly open = new Map<number, Segment>();
  private readonly pause = new PauseDetector();
  private readonly timing: SegmentTiming;
  private readonly maxMs: number;
  private readonly maxOpen: number;
  private finishing = false;
  private closed = false;
  private ackHeld = false;
  private lastAckFrame = -1;
  private idleTimer: NodeJS.Timeout | undefined;
  private sending: Promise<void> = Promise.resolve();
  private unsent = 0;
  private readonly formatting = new Set<AbortController>();
  private readonly firstFrame: number;
  private voiceAt: number | undefined;
  readonly stats: RelaySessionStats = { frames: 0, segments: 0, failovers: 0, providers: [], outcome: 'closed' };

  constructor(private readonly options: RelaySessionOptions) {
    this.frame = options.start.fromMs / FRAME_MS;
    this.firstFrame = this.frame;
    this.nextSeg = options.start.nextSeg;
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.maxMs = options.maxMs ?? MAX_SESSION_MS;
    this.maxOpen = options.maxOpenSegments ?? 4;
    if (options.format) this.stats.format = { used: 0, skipped: 0, fallback: 0, maxMs: 0 };
    options.send({ type: 'ready', maxMs: this.maxMs });
    if (options.format?.warm) {
      try {
        options.format.warm({ providers: options.providers.map((p) => p.name), languages: options.context.languages });
      } catch {
        undefined;
      }
    }
  }

  audio(data: Buffer): void {
    if (this.closed || this.finishing) return;
    if (data.length !== FRAME_BYTES) {
      this.fail('bad_request', false);
      return;
    }
    if ((this.frame + 1) * FRAME_MS > this.maxMs + 10_000) {
      this.fail('limit', false);
      return;
    }
    const state = this.pause.update(frameRms(data));
    if (state.voice && this.voiceAt === undefined) {
      this.voiceAt = Date.now();
      this.stats.voiceMs = (this.frame - this.firstFrame) * FRAME_MS;
    }
    if (!this.current) this.current = this.newSegment();
    this.current.append(data, state.voice);
    if (this.closed) return;
    this.frame++;
    this.stats.frames++;
    const length = (this.frame - this.current.startFrame) * FRAME_MS;
    const pauseFrames = length >= 45_000 ? 2 : 3;
    if ((length >= this.timing.minMs && state.silentFrames >= pauseFrames) || length >= this.timing.maxMs) this.cut();
    this.armIdle();
    this.ack();
  }

  finish(): void {
    if (this.closed || this.finishing) return;
    this.finishing = true;
    clearTimeout(this.idleTimer);
    this.cut();
    this.checkDone();
  }

  cancel(): void {
    this.stats.outcome = 'cancelled';
    this.shutdown();
  }

  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    for (const controller of [...this.formatting]) controller.abort();
    for (const segment of this.open.values()) segment.close();
    this.open.clear();
    this.current = undefined;
    this.options.close();
  }

  private newSegment(): Segment {
    const seg = this.nextSeg++;
    const segment = new Segment({
      seg,
      startFrame: this.frame,
      providers: this.options.providers,
      context: this.options.context,
      onProvider: (name, attempt) => {
        if (attempt > 0) this.stats.failovers++;
        if (!this.stats.providers.includes(name)) this.stats.providers.push(name);
      },
      onConnected: (ms) => {
        this.stats.connectMs ??= ms;
      },
    });
    this.open.set(seg, segment);
    this.stats.segments++;
    segment.on('interim', (text: string) => {
      if (this.closed) return;
      if (text && this.voiceAt !== undefined) this.stats.firstTextMs ??= Date.now() - this.voiceAt;
      this.options.send({ type: 'interim', seg, text });
    });
    segment.on('commit', ({ text, endFrame, provider }: { text: string; endFrame: number; provider?: string }) => {
      if (this.closed) return;
      this.open.delete(seg);
      const event = { type: 'commit', seg, text, startMs: segment.startFrame * FRAME_MS, endMs: endFrame * FRAME_MS } as const;
      if (!this.unsent && (!this.options.format || !text)) {
        this.options.send(event);
      } else {
        const cleaned = this.clean(text, provider ?? '');
        this.unsent++;
        this.sending = this.sending
          .then(async () => {
            const final = await cleaned;
            if (!this.closed) this.options.send({ ...event, text: final });
          })
          .catch(() => undefined)
          .finally(() => {
            this.unsent--;
            this.checkDone();
          });
      }
      if (this.ackHeld) this.ack(true);
      this.checkDone();
    });
    segment.on('failed', ({ retryable }: { retryable: boolean }) => this.fail('providers_unavailable', retryable));
    return segment;
  }

  private clean(text: string, provider: string): Promise<string> {
    const format = this.options.format;
    const stats = this.stats.format;
    if (!format || !stats || !text) return Promise.resolve(text);
    const controller = new AbortController();
    this.formatting.add(controller);
    const began = Date.now();
    return new Promise<string>((resolve) => {
      let settled = false;
      const settle = (out: string, kind: 'used' | 'skipped' | 'fallback') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.formatting.delete(controller);
        stats[kind]++;
        stats.maxMs = Math.max(stats.maxMs, Date.now() - began);
        resolve(out);
      };
      const timer = setTimeout(() => controller.abort(), this.options.formatMs ?? DEFAULT_FORMAT_MS);
      controller.signal.addEventListener('abort', () => settle(text, 'fallback'), { once: true });
      let pending: Promise<string | null>;
      try {
        pending = format(text, { provider, languages: this.options.context.languages, signal: controller.signal });
      } catch (error) {
        pending = Promise.reject(error);
      }
      pending.then(
        (out) => {
          if (out === null) {
            settle(text, 'skipped');
            return;
          }
          const accepted = acceptTidy(text, out);
          settle(accepted ?? text, accepted ? 'used' : 'fallback');
        },
        () => settle(text, 'fallback'),
      );
    });
  }

  private cut(): void {
    const segment = this.current;
    this.current = undefined;
    this.pause.reset();
    segment?.end();
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.closed && !this.finishing) this.cut();
    }, this.timing.idleCutMs);
  }

  private ack(force = false): void {
    if (this.open.size >= this.maxOpen) {
      this.ackHeld = true;
      return;
    }
    if (!force && this.frame - this.lastAckFrame < 5) return;
    this.ackHeld = false;
    this.lastAckFrame = this.frame;
    this.options.send({ type: 'ack', ms: this.frame * FRAME_MS });
  }

  private checkDone(): void {
    if (this.closed || !this.finishing || this.open.size || this.unsent) return;
    this.options.send({ type: 'done', nextSeg: this.nextSeg });
    this.stats.outcome = 'done';
    this.shutdown();
  }

  private fail(code: 'bad_request' | 'limit' | 'providers_unavailable' | 'timeout', retryable: boolean): void {
    if (this.closed) return;
    this.options.send({ type: 'error', code, retryable });
    this.stats.outcome = 'error';
    this.stats.error = code;
    this.shutdown();
  }
}
