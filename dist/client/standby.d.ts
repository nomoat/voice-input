import type { SocketLike } from './session.js';
export interface VoiceStandbyOptions {
    url: string;
    token?: () => Promise<string | undefined> | string | undefined;
    socket?: (url: string) => SocketLike;
    /** A released hold keeps the socket this long, so moving between screens does not reconnect. Default 30 s. */
    lingerMs?: number;
    /** A hidden page closes its socket after this long. Default 30 s. */
    hiddenMs?: number;
}
/**
 * Keeps one socket signed in before the person presses the button, so a press
 * sends `start` and audio at once: no token, no TCP/TLS handshake, no sign-in.
 * A session takes the socket with `acquire` and gives it back with `release`.
 */
export declare class VoiceStandby {
    private readonly options;
    private holds;
    private lingering;
    private idle;
    private opening;
    private pending;
    private busy;
    private refused;
    private suspended;
    private closed;
    private attempt;
    private generation;
    private waiters;
    private retryTimer;
    private lingerTimer;
    private hiddenTimer;
    private authTimer;
    private unlisten;
    constructor(options: VoiceStandbyOptions);
    /** True while a signed-in socket waits for a press. */
    get ready(): boolean;
    setToken(token: VoiceStandbyOptions['token']): void;
    /** Keep a socket ready while held. Returns the release. */
    hold(): () => void;
    /** A signed-in socket for one session, or undefined. Waits up to `waitMs` for a socket that is still signing in. */
    acquire(waitMs?: number): Promise<SocketLike | undefined>;
    /** A session gives back the socket it acquired: still open after `done` or `cancel`, or undefined when it closed. */
    release(ws?: SocketLike): void;
    /** Sign-in works again (a cold session was accepted): forget a refusal and reconnect now. */
    poke(): void;
    /** Close for good, for example on sign-out. */
    close(): void;
    private wanted;
    private ensure;
    private open;
    private settle;
    private failed;
    private retry;
    private adopt;
    private lost;
    private drop;
    private listen;
}
/**
 * One standby per relay URL, signed in as `account`. A different account
 * closes the old socket first, so a dictation never runs as someone else.
 */
export declare function sharedVoiceStandby(url: string, account: string, token?: VoiceStandbyOptions['token']): VoiceStandby;
/** Close every shared standby socket, for example on sign-out. */
export declare function closeVoiceStandby(): void;
