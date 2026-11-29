export declare const PROTOCOL_VERSION = 1;
export declare const SAMPLE_RATE = 16000;
export declare const FRAME_MS = 100;
export declare const FRAME_SAMPLES: number;
export declare const FRAME_BYTES: number;
export declare const MAX_SESSION_MS: number;
export declare const SEND_WINDOW_MS = 30000;
export type ErrorCode = 'unauthorized' | 'forbidden' | 'bad_request' | 'limit' | 'providers_unavailable' | 'timeout' | 'server';
export interface StartMessage {
    type: 'start';
    v: number;
    session: string;
    token?: string;
    languages: string[];
    surface?: string;
    fromMs: number;
    nextSeg: number;
    /** Client time from the press (or the reconnect) until this message was sent: token, connection and sign-in. */
    waitMs?: number;
}
/** First message of a standby socket: sign in once, then send `start` whenever the person speaks. */
export interface AuthMessage {
    type: 'auth';
    v: number;
    token?: string;
}
export interface FinishMessage {
    type: 'finish';
    endMs: number;
}
export interface CancelMessage {
    type: 'cancel';
}
export type ClientMessage = AuthMessage | StartMessage | FinishMessage | CancelMessage;
/** The standby socket is signed in. A `start` on it needs no token, and its audio may follow at once. */
export interface AuthedEvent {
    type: 'authed';
}
export interface ReadyEvent {
    type: 'ready';
    maxMs: number;
}
export interface InterimEvent {
    type: 'interim';
    seg: number;
    text: string;
}
export interface CommitEvent {
    type: 'commit';
    seg: number;
    text: string;
    startMs: number;
    endMs: number;
}
export interface AckEvent {
    type: 'ack';
    ms: number;
}
export interface DoneEvent {
    type: 'done';
    nextSeg: number;
}
export interface ErrorEvent {
    type: 'error';
    code: ErrorCode;
    retryable: boolean;
}
export type ServerEvent = AuthedEvent | ReadyEvent | InterimEvent | CommitEvent | AckEvent | DoneEvent | ErrorEvent;
export declare function parseClientMessage(raw: string): ClientMessage | null;
export declare function parseServerEvent(raw: string): ServerEvent | null;
