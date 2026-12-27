import { EventEmitter } from 'node:events';
export class Segment extends EventEmitter {
    options;
    seg;
    startFrame;
    frames = [];
    voiced = false;
    ended = false;
    settled = false;
    attempt = -1;
    provider;
    providerReady = false;
    cursor = 0;
    finishSent = false;
    timer;
    pumpTimer;
    incomplete = false;
    lastLength = 0;
    heard = false;
    constructor(options) {
        super();
        this.options = options;
        this.seg = options.seg;
        this.startFrame = options.startFrame;
    }
    get endFrame() {
        return this.startFrame + this.frames.length;
    }
    get attempts() {
        return Math.max(0, this.attempt + 1);
    }
    append(frame, voice) {
        if (this.ended || this.settled)
            return;
        this.frames.push(frame);
        if (!this.voiced && voice) {
            this.voiced = true;
            this.next();
            return;
        }
        this.pump();
    }
    end() {
        if (this.ended || this.settled)
            return;
        this.ended = true;
        if (!this.voiced) {
            this.commit('');
            return;
        }
        this.pump();
    }
    close() {
        if (this.settled)
            return;
        this.settled = true;
        this.disconnect();
        this.frames = [];
    }
    next() {
        if (this.settled)
            return;
        this.disconnect();
        this.attempt++;
        this.cursor = 0;
        this.providerReady = false;
        this.finishSent = false;
        const spec = this.options.providers[this.attempt];
        if (!spec) {
            this.close();
            this.emit('failed', { retryable: !this.incomplete });
            return;
        }
        let provider;
        try {
            provider = spec.create(this.options.context);
        }
        catch {
            queueMicrotask(() => this.next());
            return;
        }
        this.provider = provider;
        this.options.onProvider?.(spec.name, this.attempt);
        const began = Date.now();
        const attempt = this.attempt;
        // A final belongs only to this attempt, after it received the entire segment.
        let finalText = '';
        const current = () => !this.settled && this.attempt === attempt && this.provider === provider;
        provider.on('error', () => {
            if (current())
                this.next();
        });
        provider.on('ready', () => {
            if (!current() || this.providerReady)
                return;
            clearTimeout(this.timer);
            this.timer = undefined;
            this.providerReady = true;
            this.options.onConnected?.(Date.now() - began, attempt);
            this.pump();
        });
        provider.on('transcript', (result) => {
            if (!current())
                return;
            finalText = this.finishSent && result.final ? result.text.trim() : '';
            if (this.attempt > 0 && !result.final && result.text.length < this.lastLength)
                return;
            this.heard = true;
            this.lastLength = result.text.length;
            this.emit('interim', result.text);
        });
        provider.on('done', () => {
            if (!current())
                return;
            if (finalText)
                this.commit(finalText);
            else
                this.retryIncomplete();
        });
        this.timer = setTimeout(() => {
            if (current())
                this.next();
        }, spec.connectMs ?? 8_000);
        try {
            provider.start();
        }
        catch {
            if (current())
                this.next();
        }
    }
    retryIncomplete() {
        // Do not let automatic reconnect replay the same unrecognizable audio forever.
        this.incomplete = true;
        this.next();
    }
    pump() {
        const provider = this.provider;
        if (this.settled || !provider || !this.providerReady)
            return;
        clearTimeout(this.pumpTimer);
        try {
            let sent = 0;
            while (this.cursor < this.frames.length && provider.writable && sent < 50) {
                provider.audio(this.frames[this.cursor++]);
                sent++;
                if (this.provider !== provider || this.settled)
                    return;
            }
            if (this.ended && !this.finishSent && !this.timer) {
                // Include a stalled write queue in the deadline.
                const spec = this.options.providers[this.attempt];
                this.timer = setTimeout(() => {
                    if (this.provider === provider && !this.settled)
                        this.retryIncomplete();
                }, spec?.finishMs ?? 8_000);
            }
            if (this.cursor < this.frames.length) {
                this.pumpTimer = setTimeout(() => this.pump(), 5);
                return;
            }
            if (this.ended && !this.finishSent) {
                this.finishSent = true;
                provider.finish();
            }
        }
        catch {
            if (this.provider === provider)
                this.next();
        }
    }
    commit(text) {
        if (this.settled)
            return;
        const endFrame = this.endFrame;
        const provider = this.attempt >= 0 ? this.options.providers[this.attempt]?.name : undefined;
        this.close();
        this.emit('commit', { text: text.trim(), endFrame, heard: this.heard, provider });
    }
    disconnect() {
        clearTimeout(this.timer);
        clearTimeout(this.pumpTimer);
        const provider = this.provider;
        this.provider = undefined;
        provider?.removeAllListeners();
        provider?.on('error', () => undefined);
        provider?.close();
    }
}
