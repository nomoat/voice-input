import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { tidyDictation, type TidyRequest } from './tidy.js';

export const DEFAULT_FORMAT_MS = 1_200;
export const DEFAULT_WARM_EVERY_MS = 30_000;
/** OpenAI's cheapest current model. Every recognizer's text is cleaned by this one model. */
export const CLEAN_MODEL = 'gpt-6-luna';
export const OPENAI_API = 'https://api.openai.com/v1';
const MAX_REPLY_BYTES = 1024 * 1024;

export const FORMAT_SYSTEM = `You clean up a short dictated message. A speech recognizer wrote it down.
- Fix punctuation. Remove filler words and false starts (嗯, 啊, 那个, 就是说, 然后然后, um, uh, like, you know) when they carry no meaning.
- When the person corrects themselves ("不对", "I mean", "改成"), keep only the corrected version.
- Fix words the recognizer clearly misheard, when the right word is obvious.
- Keep the person's words, order, language and tone. Keep mixed-language text mixed. Do not summarize, translate, answer or add anything.
Return only the cleaned text, no quotes, no preamble.`;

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
  usage?: { input: number; output: number };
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

interface ChatReply {
  choices?: { finish_reason?: string; message?: { content?: unknown } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

let httpAgent: HttpAgent | undefined;
let httpsAgent: HttpsAgent | undefined;

const AGENT_OPTIONS = { keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 32, maxFreeSockets: 8, scheduling: 'lifo' } as const;

function transport(url: URL) {
  return url.protocol === 'https:'
    ? { agent: (httpsAgent ??= new HttpsAgent(AGENT_OPTIONS)), send: httpsRequest }
    : { agent: (httpAgent ??= new HttpAgent(AGENT_OPTIONS)), send: httpRequest };
}

function getAndDiscard(url: URL, headers: Record<string, string>): Promise<void> {
  const { agent, send } = transport(url);
  return new Promise((resolve, reject) => {
    const req = send(url, { method: 'GET', agent, headers }, (res) => {
      res.on('error', reject);
      res.on('end', () => resolve());
      res.resume();
    });
    req.setTimeout(10_000, () => req.destroy(new Error('warm-up timed out')));
    req.on('error', reject);
    req.end();
  });
}

function postJson(url: URL, payload: unknown, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const body = Buffer.from(JSON.stringify(payload));
  const { agent, send } = transport(url);
  return new Promise((resolve, reject) => {
    const onReply = (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_REPLY_BYTES) {
          res.destroy(new Error('model reply too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          reject(new Error(`model HTTP ${res.statusCode ?? 0}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('invalid model reply'));
        }
      });
    };
    const req = send(url, { method: 'POST', agent, headers: { 'content-type': 'application/json', 'content-length': String(body.length), ...headers }, ...(signal ? { signal } : {}) }, onReply);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('model timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

/** A plain HTTP call to OpenAI's Chat Completions, on a kept-alive connection. */
export function openaiText(options: OpenAITextOptions): TextModel {
  const model = options.model ?? CLEAN_MODEL;
  const base = (options.endpoint ?? OPENAI_API).replace(/\/$/, '');
  const url = new URL(`${base}/chat/completions`);
  const modelUrl = new URL(`${base}/models/${model}`);
  const headers = { authorization: `Bearer ${options.apiKey}` };
  const every = options.warmEveryMs ?? DEFAULT_WARM_EVERY_MS;
  let warming = false;
  let lastAt = Number.NEGATIVE_INFINITY;
  const call = async (request: TextRequest): Promise<TextReply> => {
    lastAt = Math.max(lastAt, Date.now());
    const reply = (await postJson(
      url,
      {
        model,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        reasoning_effort: 'none',
        temperature: 0,
        max_completion_tokens: request.maxOutputTokens ?? 1024,
        ...(request.priority ? { service_tier: 'priority' } : {}),
      },
      headers,
      request.timeoutMs ?? 30_000,
      request.signal,
    )) as ChatReply;
    const choice = reply.choices?.[0];
    if (!choice || (choice.finish_reason !== undefined && choice.finish_reason !== 'stop')) throw new Error('model did not finish the text');
    const text = typeof choice.message?.content === 'string' ? choice.message.content.trim() : '';
    if (!text) throw new Error('model returned no text');
    const usage = reply.usage;
    return usage ? { text, usage: { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0 } } : { text };
  };
  const warm = () => {
    const now = Date.now();
    if (warming || now - lastAt < every) return;
    warming = true;
    lastAt = now;
    let pending: Promise<void>;
    try {
      pending = getAndDiscard(modelUrl, headers);
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending
      .catch(() => undefined)
      .finally(() => {
        warming = false;
      });
  };
  return Object.assign(call, { model, warm });
}

export interface VoiceCleanup {
  readonly model: string;
  /** Cleans every committed segment, whichever speech service heard it. */
  segment: SegmentFormatter;
  /** Cleans a whole transcript into Markdown; returns it unchanged when the model fails or drops or adds content. */
  tidy: (request: TidyRequest, onUsage?: (usage: TextReply['usage']) => void) => Promise<{ markdown: string; tidied: boolean }>;
}

/** The one clean-up every product uses after speech-to-text: the same model and rules for every recognizer. */
export function voiceCleanup(model: TextModel): VoiceCleanup {
  const segment: SegmentFormatter = async (text, context) =>
    (await model({ system: FORMAT_SYSTEM, user: text, maxOutputTokens: 1024, timeoutMs: 10_000, priority: true, ...(context.signal ? { signal: context.signal } : {}) })).text;
  segment.warm = () => model.warm();
  const tidy: VoiceCleanup['tidy'] = (request, onUsage) =>
    tidyDictation(request, async (prompt) => {
      const maxOutputTokens = Math.min(32_768, Math.ceil(prompt.user.length * 1.5) + 256);
      const reply = await model({ system: prompt.system, user: prompt.user, maxOutputTokens, timeoutMs: 120_000 });
      onUsage?.(reply.usage);
      return reply.text;
    });
  return { model: model.model, segment, tidy };
}
