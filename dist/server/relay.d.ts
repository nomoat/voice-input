import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { type StartMessage } from '../protocol.js';
import type { SegmentFormatter } from './format.js';
import { type RelaySessionStats, type SegmentTiming } from './session.js';
import type { ProviderSpec } from './providers/types.js';
import type { SpeechChoice } from './region.js';
export interface VoiceUser {
    userId: string;
    languages?: readonly string[];
    speech?: SpeechChoice;
}
export declare class VoiceRefusal extends Error {
    readonly code: 'forbidden' | 'unauthorized';
    constructor(code?: 'forbidden' | 'unauthorized');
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
export declare function deviceIdFor(secret: string, userId: string): string;
export declare function createVoiceRelay(options: VoiceRelayOptions): VoiceRelay;
export declare function attachVoiceRelay(server: Server, options: VoiceRelayOptions): VoiceRelay;
