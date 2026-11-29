import { createHmac } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { MAX_SESSION_MS, parseClientMessage } from '../protocol.js';
import { RelaySession } from './session.js';
// Audio a warm start keeps while `refresh` runs: about 16 s at 16 kHz, 16-bit mono.
const MAX_STARTING_BYTES = 512 * 1024;
export class VoiceRefusal extends Error {
    code;
    constructor(code = 'forbidden') {
        super(`voice ${code}`);
        this.code = code;
    }
}
export function deviceIdFor(secret, userId) {
    const digest = createHmac('sha256', secret).update(`voice-input:${userId}`).digest('hex').slice(0, 15);
    return ((BigInt(`0x${digest}`) % 9000000000000000n) + 1000000000000000n).toString();
}
function reject(socket, status) {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
export function createVoiceRelay(options) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
    const perUser = new Map();
    const standbys = new Map();
    let total = 0;
    let standbyCount = 0;
    const limitPerUser = options.streamsPerUser ?? 2;
    const limitTotal = options.streamsTotal ?? 200;
    const standbyPerUser = options.standbyPerUser ?? 4;
    const standbyTotal = options.standbyTotal ?? 5000;
    const standbyMs = options.standbyMs ?? 30 * 60_000;
    const maxMs = options.maxMs ?? MAX_SESSION_MS;
    const serve = (ws, request) => {
        let session;
        let current;
        // A warm start waits for `refresh`: its audio, finish and cancel wait with it.
        let starting;
        let user;
        let standby;
        let expired = false;
        let expireTimer;
        let authenticating = false;
        const opened = Date.now();
        let alive = true;
        const send = (event) => {
            if (ws.readyState === ws.OPEN)
                ws.send(JSON.stringify(event));
        };
        const end = () => {
            if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING)
                ws.close(1000);
        };
        const refuse = (code, retryable) => {
            send({ type: 'error', code, retryable });
            end();
        };
        const leaveStandby = () => {
            if (!standby || !user)
                return;
            const set = standbys.get(user.userId);
            if (set?.delete(standby)) {
                standbyCount--;
                if (!set.size)
                    standbys.delete(user.userId);
            }
            standby = undefined;
        };
        // Called once when a session ends, from RelaySession.shutdown.
        const ended = (ending) => {
            if (session !== ending || !current)
                return;
            const info = current;
            session = undefined;
            current = undefined;
            const n = (perUser.get(info.userId) ?? 1) - 1;
            if (n > 0)
                perUser.set(info.userId, n);
            else
                perUser.delete(info.userId);
            total--;
            const metric = {
                event: 'voice.session',
                ...ending.stats,
                resumed: info.start.fromMs > 0,
                warm: info.warm,
                ms: Date.now() - info.began,
            };
            if (info.start.surface)
                metric.surface = info.start.surface;
            if (info.start.waitMs !== undefined)
                metric.waitMs = info.start.waitMs;
            if (info.authMs !== undefined)
                metric.authMs = info.authMs;
            if (info.refreshMs !== undefined)
                metric.refreshMs = info.refreshMs;
            options.metric?.(metric);
            if (!standby || expired || ending.stats.outcome === 'error')
                end();
        };
        const begin = (message, who, warm, timing = {}) => {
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
            let created;
            created = new RelaySession({
                start: message,
                providers: chain,
                context: { userId: who.userId, deviceId: deviceIdFor(options.secret, who.userId), languages },
                send,
                close: () => {
                    if (created)
                        ended(created);
                },
                maxMs,
                ...(options.timing ? { timing: options.timing } : {}),
                ...(options.format ? { format: options.format } : {}),
                ...(options.formatMs !== undefined ? { formatMs: options.formatMs } : {}),
            });
            session = created;
        };
        const signIn = async (token) => {
            const t0 = Date.now();
            try {
                return { who: await options.authenticate(request, token), refused: 'unauthorized', ms: Date.now() - t0 };
            }
            catch (error) {
                return { who: null, refused: error instanceof VoiceRefusal ? error.code : 'unauthorized', ms: Date.now() - t0 };
            }
        };
        const warmStart = (message, signedIn) => {
            const refresh = options.refresh;
            if (!refresh) {
                begin(message, signedIn, true);
                return;
            }
            const queued = { audio: [], bytes: 0, finish: false, cancel: false };
            starting = queued;
            const t0 = Date.now();
            void (async () => {
                let who;
                let refused = 'unauthorized';
                try {
                    who = await refresh(request, signedIn);
                }
                catch (error) {
                    who = null;
                    if (error instanceof VoiceRefusal)
                        refused = error.code;
                }
                if (starting !== queued)
                    return;
                starting = undefined;
                if (ws.readyState !== ws.OPEN || queued.cancel)
                    return;
                if (!who || who.userId !== signedIn.userId) {
                    leaveStandby();
                    refuse(refused, false);
                    return;
                }
                begin(message, who, true, { refreshMs: Date.now() - t0 });
                if (!session)
                    return;
                for (const frame of queued.audio)
                    session.audio(frame);
                if (queued.finish)
                    session.finish();
            })();
        };
        const becomeStandby = (who) => {
            let set = standbys.get(who.userId);
            if (set && set.size >= standbyPerUser) {
                const oldest = [...set].find((s) => s.idle());
                if (!oldest)
                    return false;
                oldest.evict();
            }
            if (standbyCount >= standbyTotal)
                return false;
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
                if (!session)
                    end();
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
        ws.on('message', (data, binary) => {
            alive = true;
            if (binary) {
                if (!session && !starting)
                    return;
                const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
                if (session)
                    session.audio(buffer);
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
                if (starting)
                    starting.cancel = true;
                starting = undefined;
                session?.cancel();
                if (!standby)
                    end();
                return;
            }
            if (message.type === 'finish') {
                if (starting)
                    starting.finish = true;
                session?.finish();
                return;
            }
            if (authenticating)
                return;
            if (message.type === 'auth') {
                if (user)
                    return;
                authenticating = true;
                void (async () => {
                    const { who, refused } = await signIn(message.token);
                    authenticating = false;
                    if (ws.readyState !== ws.OPEN)
                        return;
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
            if (session || starting)
                return;
            if (standby && user) {
                warmStart(message, user);
                return;
            }
            if (user)
                return;
            authenticating = true;
            void (async () => {
                const { who, refused, ms } = await signIn(message.token);
                authenticating = false;
                if (ws.readyState !== ws.OPEN)
                    return;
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
            let pathname;
            try {
                pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
            }
            catch {
                return false;
            }
            if (pathname !== options.path)
                return false;
            const origin = request.headers.origin;
            if (options.allowOrigin && !options.allowOrigin(origin, request)) {
                reject(socket, '403 Forbidden');
                return true;
            }
            wss.handleUpgrade(request, socket, head, (ws) => serve(ws, request));
            return true;
        },
        close() {
            for (const client of wss.clients)
                client.terminate();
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
export function attachVoiceRelay(server, options) {
    const relay = createVoiceRelay(options);
    server.on('upgrade', (request, socket, head) => {
        relay.handleUpgrade(request, socket, head);
    });
    return relay;
}
