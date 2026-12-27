import { PROTOCOL_VERSION, parseServerEvent } from '../protocol.js';
import { VoiceEndpointError } from './session.js';
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000, 60_000];
const AUTH_TIMEOUT_MS = 10_000;
const OPEN = 1;
/**
 * Keeps one socket signed in before the person presses the button, so a press
 * sends `start` and audio at once: no token, no TCP/TLS handshake, no sign-in.
 * A session takes the socket with `acquire` and gives it back with `release`.
 */
export class VoiceStandby {
    options;
    holds = 0;
    lingering = false;
    idle;
    opening;
    pending = false;
    busy = false;
    refused = false;
    suspended = false;
    closed = false;
    attempt = 0;
    generation = 0;
    waiters = [];
    retryTimer;
    lingerTimer;
    hiddenTimer;
    authTimer;
    unlisten;
    constructor(options) {
        this.options = options;
    }
    /** True while a signed-in socket waits for a press. */
    get ready() {
        return Boolean(this.idle);
    }
    setToken(token) {
        this.options.token = token;
    }
    /** Keep a socket ready while held. Returns the release. */
    hold() {
        if (this.closed)
            return () => undefined;
        this.holds++;
        this.lingering = false;
        clearTimeout(this.lingerTimer);
        this.listen();
        this.ensure();
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            this.holds--;
            if (this.holds > 0 || this.closed)
                return;
            this.lingering = true;
            clearTimeout(this.lingerTimer);
            this.lingerTimer = setTimeout(() => {
                this.lingering = false;
                if (!this.holds)
                    this.drop();
            }, this.options.lingerMs ?? 30_000);
        };
    }
    /** A signed-in socket for one session, or undefined. Waits up to `waitMs` for a socket that is still signing in. */
    acquire(waitMs = 2000) {
        if (this.busy || this.closed)
            return Promise.resolve(undefined);
        const ws = this.idle;
        if (ws && ws.readyState === OPEN) {
            this.idle = undefined;
            this.busy = true;
            detach(ws);
            return Promise.resolve(ws);
        }
        // Closed without its close event yet: replace it, and let this press connect on its own.
        if (ws)
            this.lost(ws);
        if (!this.pending)
            return Promise.resolve(undefined);
        return new Promise((resolve) => {
            const waiter = (socket) => {
                clearTimeout(timer);
                resolve(socket);
            };
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter((w) => w !== waiter);
                resolve(undefined);
            }, waitMs);
            this.waiters.push(waiter);
        });
    }
    /** A session gives back the socket it acquired: still open after `done` or `cancel`, or undefined when it closed. */
    release(ws) {
        this.busy = false;
        if (ws) {
            if (ws.readyState === OPEN && this.wanted() && !this.idle && !this.opening && !this.closed)
                this.adopt(ws);
            else
                close(ws);
        }
        this.ensure();
    }
    /** Sign-in works again (a cold session was accepted): forget a refusal and reconnect now. */
    poke() {
        this.refused = false;
        this.attempt = 0;
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.ensure();
    }
    /** Close for good, for example on sign-out. */
    close() {
        this.closed = true;
        this.holds = 0;
        this.lingering = false;
        clearTimeout(this.lingerTimer);
        this.drop();
        this.unlisten?.();
        this.unlisten = undefined;
    }
    wanted() {
        return (this.holds > 0 || this.lingering) && !this.suspended && !this.closed;
    }
    ensure() {
        if (!this.wanted() || this.refused || this.busy || this.idle || this.pending || this.retryTimer)
            return;
        void this.open();
    }
    async open() {
        const generation = ++this.generation;
        this.pending = true;
        let token;
        try {
            token = await this.options.token?.();
        }
        catch (error) {
            if (generation !== this.generation)
                return;
            if (error instanceof VoiceEndpointError)
                this.refused = true;
            this.failed();
            return;
        }
        if (generation !== this.generation)
            return;
        if (!this.wanted()) {
            this.settle(undefined);
            return;
        }
        let ws;
        try {
            ws = (this.options.socket ?? ((url) => new WebSocket(url)))(this.options.url);
        }
        catch {
            this.failed();
            return;
        }
        this.opening = ws;
        ws.binaryType = 'arraybuffer';
        this.authTimer = setTimeout(() => {
            if (this.opening === ws) {
                close(ws);
                this.failed();
            }
        }, AUTH_TIMEOUT_MS);
        ws.onopen = () => {
            if (this.opening !== ws)
                return;
            const auth = { type: 'auth', v: PROTOCOL_VERSION };
            if (token)
                auth.token = token;
            try {
                ws.send(JSON.stringify(auth));
            }
            catch {
                close(ws);
                this.failed();
            }
        };
        ws.onmessage = (event) => {
            if (this.opening !== ws || typeof event.data !== 'string')
                return;
            const parsed = parseServerEvent(event.data);
            if (parsed?.type === 'authed') {
                clearTimeout(this.authTimer);
                this.opening = undefined;
                this.attempt = 0;
                this.settle(ws);
            }
            else if (parsed?.type === 'error') {
                if (!parsed.retryable)
                    this.refused = true;
                close(ws);
                this.failed();
            }
        };
        ws.onclose = () => {
            if (this.opening === ws)
                this.failed();
        };
        ws.onerror = () => undefined;
    }
    // The socket signed in (or `undefined`: it did not): hand it to a waiting session, or keep it.
    settle(ws) {
        this.pending = false;
        const waiters = this.waiters;
        this.waiters = [];
        if (ws && waiters.length) {
            this.busy = true;
            detach(ws);
            waiters.shift()(ws);
        }
        else if (ws) {
            if (this.wanted())
                this.adopt(ws);
            else
                close(ws);
        }
        for (const waiter of waiters)
            waiter(undefined);
    }
    failed() {
        clearTimeout(this.authTimer);
        this.opening = undefined;
        this.settle(undefined);
        this.retry();
    }
    retry() {
        if (!this.wanted() || this.refused || this.retryTimer)
            return;
        const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
        this.attempt++;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this.ensure();
        }, delay);
    }
    // An idle signed-in socket. Events from an earlier session that still arrive are ignored.
    adopt(ws) {
        this.idle = ws;
        ws.onopen = null;
        ws.onmessage = (event) => {
            if (this.idle !== ws || typeof event.data !== 'string')
                return;
            if (parseServerEvent(event.data)?.type === 'error')
                this.lost(ws);
        };
        ws.onclose = () => this.lost(ws);
        ws.onerror = () => undefined;
    }
    lost(ws) {
        if (this.idle !== ws)
            return;
        this.idle = undefined;
        close(ws);
        this.retry();
    }
    drop() {
        this.generation++;
        clearTimeout(this.retryTimer);
        clearTimeout(this.authTimer);
        this.retryTimer = undefined;
        const idle = this.idle;
        const opening = this.opening;
        this.idle = undefined;
        this.opening = undefined;
        if (idle)
            close(idle);
        if (opening)
            close(opening);
        if (this.pending)
            this.settle(undefined);
    }
    listen() {
        if (this.unlisten || typeof document === 'undefined' || typeof window === 'undefined')
            return;
        const visibility = () => {
            clearTimeout(this.hiddenTimer);
            if (document.visibilityState === 'hidden') {
                this.hiddenTimer = setTimeout(() => {
                    this.suspended = true;
                    this.drop();
                }, this.options.hiddenMs ?? 30_000);
            }
            else {
                this.suspended = false;
                this.poke();
            }
        };
        const online = () => this.poke();
        const pagehide = () => this.drop();
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('online', online);
        window.addEventListener('pagehide', pagehide);
        this.unlisten = () => {
            clearTimeout(this.hiddenTimer);
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('online', online);
            window.removeEventListener('pagehide', pagehide);
        };
    }
}
function detach(ws) {
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.onerror = () => undefined;
}
function close(ws) {
    detach(ws);
    try {
        ws.close(1000);
    }
    catch {
        undefined;
    }
}
const shared = new Map();
/**
 * One standby per relay URL, signed in as `account`. A different account
 * closes the old socket first, so a dictation never runs as someone else.
 */
export function sharedVoiceStandby(url, account, token) {
    const entry = shared.get(url);
    if (entry && entry.account === account) {
        entry.standby.setToken(token);
        return entry.standby;
    }
    entry?.standby.close();
    const standby = new VoiceStandby({ url, ...(token ? { token } : {}) });
    shared.set(url, { account, standby });
    return standby;
}
/** Close every shared standby socket, for example on sign-out. */
export function closeVoiceStandby() {
    for (const entry of shared.values())
        entry.standby.close();
    shared.clear();
}
