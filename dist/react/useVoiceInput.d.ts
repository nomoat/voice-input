import { VoiceSession, type CaptureFactory, type VoiceMode, type VoiceState, type VoiceStop } from '../client/session.js';
import { type VoiceStore } from '../client/store.js';
export interface VoiceTextInfo {
    raw: string;
    tidied: boolean;
    session: string;
    mode: VoiceMode;
    stoppedBy?: VoiceStop;
}
export interface VoiceInputConfig {
    url: string;
    token?: () => Promise<string | undefined> | string | undefined;
    languages: string[];
    target: string;
    surface?: string;
    onText: (text: string, info: VoiceTextInfo) => void | Promise<void>;
    tidy?: (text: string) => Promise<string | null>;
    tidyMinChars?: number;
    store?: VoiceStore;
    capture?: CaptureFactory;
    maxMs?: number;
    /**
     * The signed-in account (its id). When set, a socket signed in as this account
     * waits while the button is on screen, so a press starts listening at once.
     * A different account closes the old socket. Leave unset while signed out.
     */
    standbyAccount?: string;
}
export type VoiceNotice = 'empty' | 'microphone' | 'unauthorized' | 'rejected' | 'limit' | 'silence' | 'pending';
export interface VoiceInputView {
    open: boolean;
    state: VoiceState | null;
    tidying: boolean;
    cancelArmed: boolean;
    notice: VoiceNotice | null;
}
export declare function defaultVoiceStore(): VoiceStore;
export declare function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null>;
export declare function useVoiceInput(config: VoiceInputConfig): {
    view: VoiceInputView;
    active: boolean;
    begin: (mode: VoiceMode) => VoiceSession;
    finish: () => void | undefined;
    cancel: () => void;
    setMode: (mode: VoiceMode) => void | undefined;
    armCancel: (armed: boolean) => void;
    close: () => void;
    session: import("react").RefObject<VoiceSession | null>;
};
