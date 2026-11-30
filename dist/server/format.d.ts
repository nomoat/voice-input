import { type TidyRequest } from './tidy.js';
export declare const DEFAULT_FORMAT_MS = 1200;
export declare const DEFAULT_WARM_EVERY_MS = 30000;
/** OpenAI's cheapest current model. Every recognizer's text is cleaned by this one model. */
export declare const CLEAN_MODEL = "gpt-6-luna";
export declare const OPENAI_API = "https://api.openai.com/v1";
export declare const FORMAT_SYSTEM = "You clean up a short dictated message. A speech recognizer wrote it down.\n- Fix punctuation. Remove filler words and false starts (\u55EF, \u554A, \u90A3\u4E2A, \u5C31\u662F\u8BF4, \u7136\u540E\u7136\u540E, um, uh, like, you know) when they carry no meaning.\n- When the person corrects themselves (\"\u4E0D\u5BF9\", \"I mean\", \"\u6539\u6210\"), keep only the corrected version.\n- Fix words the recognizer clearly misheard, when the right word is obvious.\n- Keep the person's words, order, language and tone. Keep mixed-language text mixed. Do not summarize, translate, answer or add anything.\nReturn only the cleaned text, no quotes, no preamble.";
export interface FormatContext {
    provider: string;
    languages: readonly string[];
    signal?: AbortSignal;
}
export interface WarmContext {
    providers: readonly string[];
    languages: readonly string[];
}
export interface SegmentFormatter {
    (text: string, context: FormatContext): Promise<string | null>;
    warm?: (context: WarmContext) => void;
}
export interface TextRequest {
    system: string;
    user: string;
    maxOutputTokens?: number;
    signal?: AbortSignal;
    /** Longest wait for the answer. Default 30 s. */
    timeoutMs?: number;
    /** OpenAI's priority tier: about 0.5 s instead of 0.7–2.3 s from AWS, at a higher price. For waits a person feels. */
    priority?: boolean;
}
export interface TextReply {
    text: string;
    usage?: {
        input: number;
        output: number;
    };
}
/** One model call: system + user text in, text out. */
export interface TextModel {
    (request: TextRequest): Promise<TextReply>;
    readonly model: string;
    /** Opens the connection ahead of the first call. Sends no user text, never throws. */
    warm: () => void;
}
export interface OpenAITextOptions {
    apiKey: string;
    model?: string;
    endpoint?: string;
    warmEveryMs?: number;
}
/** A plain HTTP call to OpenAI's Chat Completions, on a kept-alive connection. */
export declare function openaiText(options: OpenAITextOptions): TextModel;
export interface VoiceCleanup {
    readonly model: string;
    /** Cleans every committed segment, whichever speech service heard it. */
    segment: SegmentFormatter;
    /** Cleans a whole transcript into Markdown; returns it unchanged when the model fails or drops or adds content. */
    tidy: (request: TidyRequest, onUsage?: (usage: TextReply['usage']) => void) => Promise<{
        markdown: string;
        tidied: boolean;
    }>;
}
/** The one clean-up every product uses after speech-to-text: the same model and rules for every recognizer. */
export declare function voiceCleanup(model: TextModel): VoiceCleanup;
