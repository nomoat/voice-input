import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CLEAN_MODEL, DEFAULT_WARM_EVERY_MS, fakeFrame, fakeProvider, FORMAT_SYSTEM, openaiText, RelaySession, voiceCleanup, type FormatContext, type SegmentFormatter, type ServerEvent, type StartMessage, type WarmContext } from '../src/server/index.js';

const start: StartMessage = { type: 'start', v: 1, session: 'session-0001', languages: ['zh-CN'], fromMs: 0, nextSeg: 0 };
const context = { userId: 'u1', deviceId: '1000000000000001', languages: ['zh-CN'] };
const timing = { minMs: 1_000, maxMs: 3_000, idleCutMs: 10_000 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const longText = (frames: number[]) => frames.map((f) => `word${f}`).join(' ');

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(5);
  }
}

function harness(format: SegmentFormatter, formatMs?: number, text: (frames: number[]) => string = longText) {
  const events: ServerEvent[] = [];
  let closed = false;
  const session = new RelaySession({
    start,
    providers: [fakeProvider('gemini', { text })],
    context,
    send: (e) => events.push(e),
    close: () => {
      closed = true;
    },
    timing,
    format,
    ...(formatMs !== undefined ? { formatMs } : {}),
  });
  return { session, events, closed: () => closed };
}

function speak(session: RelaySession, segments: number) {
  let i = 0;
  for (let k = 0; k < segments; k++) {
    for (let n = 0; n < 12; n++) session.audio(fakeFrame(i++));
    for (let n = 0; n < 4; n++) session.audio(fakeFrame(i++, 0));
  }
}

const commits = (events: ServerEvent[]) => events.filter((e): e is Extract<ServerEvent, { type: 'commit' }> => e.type === 'commit');
const spoken = (events: ServerEvent[]) => commits(events).filter((c) => c.text);

describe('segment formatting', () => {
  it('cleans each committed segment and keeps the commits in order when an earlier one is slower', async () => {
    const seen: { text: string; context: FormatContext }[] = [];
    const h = harness(async (text, ctx) => {
      seen.push({ text, context: ctx });
      if (text.startsWith('word0 ')) await wait(200);
      return text.toUpperCase();
    });
    speak(h.session, 3);
    h.session.finish();
    await until(() => h.closed());
    const c = spoken(h.events);
    expect(c.length).toBeGreaterThanOrEqual(2);
    expect(c.map((x) => x.seg)).toEqual(c.map((_, n) => n));
    for (const x of c) expect(x.text).toBe(x.text.toUpperCase());
    expect(c[0]!.text.startsWith('WORD0 ')).toBe(true);
    expect(seen[0]!.context).toMatchObject({ provider: 'gemini', languages: ['zh-CN'] });
    expect(h.events.at(-1)).toEqual({ type: 'done', nextSeg: commits(h.events).length });
    expect(h.session.stats.format).toMatchObject({ used: c.length, skipped: 0, fallback: 0 });
  });

  it('leaves interim text raw', async () => {
    const h = harness(async (text) => text.toUpperCase());
    speak(h.session, 1);
    h.session.finish();
    await until(() => h.closed());
    const interims = h.events.filter((e): e is Extract<ServerEvent, { type: 'interim' }> => e.type === 'interim');
    expect(interims.length).toBeGreaterThan(0);
    for (const e of interims) expect(e.text).toBe(e.text.toLowerCase());
    expect(spoken(h.events)[0]!.text).toMatch(/^WORD0 /);
  });

  it('sends the raw text when the formatter takes longer than formatMs, and aborts it', async () => {
    const signals: AbortSignal[] = [];
    const h = harness((_text, ctx) => {
      if (ctx.signal) signals.push(ctx.signal);
      return new Promise(() => undefined);
    }, 60);
    speak(h.session, 1);
    const began = Date.now();
    h.session.finish();
    await until(() => h.closed());
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(spoken(h.events)[0]!.text).toMatch(/^word0 word1 /);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(h.session.stats.format).toMatchObject({ used: 0, fallback: 1 });
    expect(h.session.stats.format!.maxMs).toBeGreaterThanOrEqual(55);
  });

  it('sends the raw text when the cleaned text fails the guard or the formatter throws', async () => {
    const guard = harness(async () => 'short');
    speak(guard.session, 1);
    guard.session.finish();
    await until(() => guard.closed());
    expect(spoken(guard.events)[0]!.text).toMatch(/^word0 word1 /);
    expect(guard.session.stats.format).toMatchObject({ used: 0, fallback: 1 });

    const thrown = harness(async () => {
      throw new Error('model down');
    });
    speak(thrown.session, 1);
    thrown.session.finish();
    await until(() => thrown.closed());
    expect(spoken(thrown.events)[0]!.text).toMatch(/^word0 word1 /);
    expect(thrown.session.stats.format).toMatchObject({ used: 0, fallback: 1 });
  });

  it('a formatter that returns null leaves the text as it is (skipped)', async () => {
    const h = harness(async () => null);
    speak(h.session, 1);
    h.session.finish();
    await until(() => h.closed());
    expect(spoken(h.events)[0]!.text).toMatch(/^word0 word1 /);
    expect(h.session.stats.format).toMatchObject({ used: 0, skipped: 1, fallback: 0 });
  });

  it('done waits for a commit that is still being cleaned', async () => {
    let release: (() => void) | undefined;
    const h = harness((text) => new Promise((resolve) => {
      release = () => resolve(text.toUpperCase());
    }));
    speak(h.session, 1);
    h.session.finish();
    await until(() => release !== undefined);
    await wait(30);
    expect(spoken(h.events)).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'done')).toBe(false);
    release!();
    await until(() => h.closed());
    expect(h.events.slice(-2).map((e) => e.type)).toEqual(['commit', 'done']);
    expect(spoken(h.events)[0]!.text).toMatch(/^WORD0 /);
  });

  it('a cancel while a segment is being cleaned sends no commit and aborts the formatter', async () => {
    let signal: AbortSignal | undefined;
    const h = harness((_text, ctx) => {
      signal = ctx.signal;
      return new Promise(() => undefined);
    });
    speak(h.session, 1);
    h.session.finish();
    await until(() => signal !== undefined);
    h.session.cancel();
    await wait(20);
    expect(signal!.aborted).toBe(true);
    expect(spoken(h.events)).toHaveLength(0);
  });

  it('without a formatter the commit goes out as before and the metric has no format counts', async () => {
    const events: ServerEvent[] = [];
    const session = new RelaySession({ start, providers: [fakeProvider('a')], context, send: (e) => events.push(e), close: () => undefined, timing });
    speak(session, 1);
    session.finish();
    await until(() => events.some((e) => e.type === 'done'));
    expect(spoken(events)).toHaveLength(1);
    expect(session.stats.format).toBeUndefined();
  });
});

describe('openaiText and voiceCleanup', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });

  interface Seen {
    url?: string;
    headers?: IncomingHttpHeaders;
    body?: unknown;
    requests: { method: string; url: string; port: number; key: unknown }[];
  }

  const serve = async (reply: (body: unknown, method: string) => { status: number; json: unknown; delayMs?: number }) => {
    const seen: Seen = { requests: [] };
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const method = req.method ?? '';
        seen.requests.push({ method, url: req.url ?? '', port: req.socket.remotePort ?? 0, key: req.headers.authorization });
        const body = raw ? JSON.parse(raw) : undefined;
        if (method === 'POST') {
          seen.url = req.url;
          seen.headers = req.headers;
          seen.body = body;
        }
        const out = reply(body, method);
        const send = () => {
          res.writeHead(out.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(out.json));
        };
        if (out.delayMs) setTimeout(send, out.delayMs);
        else send();
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
  };

  const ctx: FormatContext = { provider: 'doubao', languages: ['zh-CN'] };
  const warmContext: WarmContext = { providers: ['doubao', 'gemini'], languages: ['zh-CN'] };
  const answer = (text: string, finish = 'stop') => ({ choices: [{ finish_reason: finish, message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 170, completion_tokens: 12 } });
  const echo = (body: unknown, method: string) => {
    if (method === 'GET') return { status: 200, json: { id: CLEAN_MODEL } };
    const messages = (body as { messages: { content: string }[] }).messages;
    return { status: 200, json: answer(messages[1]!.content.toUpperCase()) };
  };
  const cleanup = (endpoint: string, warmEveryMs?: number) => voiceCleanup(openaiText({ apiKey: 'test-key', endpoint, ...(warmEveryMs !== undefined ? { warmEveryMs } : {}) }));

  it('one plain Chat Completions call: the cheap model on the priority tier, the short-segment prompt, no reasoning, temperature 0', async () => {
    const { endpoint, seen } = await serve(() => ({ status: 200, json: answer('我想做一个三十秒的短片。') }));
    const out = await cleanup(endpoint).segment('嗯那个我想做一个就是说一个三十秒的短片啊', ctx);
    expect(out).toBe('我想做一个三十秒的短片。');
    expect(seen.url).toBe('/v1/chat/completions');
    expect(CLEAN_MODEL).toBe('gpt-6-luna');
    expect(seen.headers?.authorization).toBe('Bearer test-key');
    expect(seen.body).toEqual({
      model: 'gpt-6-luna',
      messages: [
        { role: 'system', content: FORMAT_SYSTEM },
        { role: 'user', content: '嗯那个我想做一个就是说一个三十秒的短片啊' },
      ],
      reasoning_effort: 'none',
      temperature: 0,
      max_completion_tokens: 1024,
      service_tier: 'priority',
    });
    expect(FORMAT_SYSTEM).toContain('keep only the corrected version');
  });

  it('cleans the text of every speech service the same way', async () => {
    const { endpoint, seen } = await serve(echo);
    const { segment } = cleanup(endpoint);
    for (const provider of ['doubao', 'doubao-ime', 'wetype', 'gemini']) expect(await segment('word0 word1', { provider, languages: ['zh-CN'] })).toBe('WORD0 WORD1');
    expect(seen.requests.filter((r) => r.method === 'POST')).toHaveLength(4);
  });

  it('fails on an HTTP error, a cut-off answer or an empty answer, so the relay sends the raw text', async () => {
    const replies = [
      { status: 500, json: { error: { message: 'busy' } } },
      { status: 200, json: answer('我想', 'length') },
      { status: 200, json: answer('  ') },
    ];
    let n = 0;
    const { endpoint } = await serve(() => replies[n++]!);
    const { segment } = cleanup(endpoint);
    for (let k = 0; k < replies.length; k++) await expect(segment('嗯我想做一个短片', ctx)).rejects.toThrow();
  });

  it('stops the request when the relay aborts it', async () => {
    const { endpoint } = await serve(() => ({ status: 200, json: {} }));
    server!.removeAllListeners('request');
    server!.on('request', () => undefined);
    const controller = new AbortController();
    const pending = cleanup(endpoint).segment('嗯', { ...ctx, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow();
  });

  it('warm-up GETs the model with the key, whatever service leads, and the first clean-up reuses that connection', async () => {
    const { endpoint, seen } = await serve(echo);
    const { segment } = cleanup(endpoint);
    expect(segment.warm!(warmContext)).toBeUndefined();
    await until(() => seen.requests.length === 1);
    await wait(20);
    expect(await segment('word0 word1 word2', ctx)).toBe('WORD0 WORD1 WORD2');
    expect(seen.requests.map((r) => [r.method, r.url, r.key])).toEqual([
      ['GET', `/v1/models/${CLEAN_MODEL}`, 'Bearer test-key'],
      ['POST', '/v1/chat/completions', 'Bearer test-key'],
    ]);
    expect(seen.requests[1]!.port).toBe(seen.requests[0]!.port);
  });

  it('warm-up runs at most once while one is in flight', async () => {
    const { endpoint, seen } = await serve(() => ({ status: 200, json: {}, delayMs: 200 }));
    const { segment } = cleanup(endpoint, 0);
    segment.warm!(warmContext);
    segment.warm!(warmContext);
    segment.warm!(warmContext);
    await wait(120);
    expect(seen.requests).toHaveLength(1);
    await wait(250);
    segment.warm!(warmContext);
    await until(() => seen.requests.length === 2);
  });

  it('warm-up runs at most once per warmEveryMs (default 30 s), and a recent clean-up counts as warm', async () => {
    expect(DEFAULT_WARM_EVERY_MS).toBe(30_000);
    const { endpoint, seen } = await serve(echo);
    const fresh = cleanup(endpoint).segment;
    fresh.warm!(warmContext);
    await until(() => seen.requests.length === 1);
    await wait(50);
    fresh.warm!(warmContext);
    await wait(50);
    expect(seen.requests).toHaveLength(1);

    const used = cleanup(endpoint).segment;
    await used('word0 word1', ctx);
    used.warm!(warmContext);
    await wait(50);
    expect(seen.requests.map((r) => r.method)).toEqual(['GET', 'POST']);

    const short = cleanup(endpoint, 150).segment;
    short.warm!(warmContext);
    await until(() => seen.requests.length === 3);
    await wait(250);
    short.warm!(warmContext);
    await until(() => seen.requests.length === 4);
  });

  it('a failing warm-up never throws: refused connection or HTTP error', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const refused = cleanup(`http://127.0.0.1:${port}/v1`).segment;
    expect(() => refused.warm!(warmContext)).not.toThrow();

    const { endpoint, seen } = await serve(() => ({ status: 500, json: { error: { message: 'busy' } } }));
    const failing = cleanup(endpoint).segment;
    expect(() => failing.warm!(warmContext)).not.toThrow();
    await until(() => seen.requests.length === 1);
    await wait(100);
  });

  it('tidy uses the same model with the long-text prompt and an output budget for the whole transcript', async () => {
    const said = '嗯第一场日外景老城区的天台上阿明靠着栏杆抽烟远处传来火车的声音他回头看了一眼楼梯口';
    const tidied = '第一场，日，外景。老城区的天台上，阿明靠着栏杆抽烟，远处传来火车的声音。他回头看了一眼楼梯口。';
    const { endpoint, seen } = await serve(() => ({ status: 200, json: answer(tidied) }));
    const usage: unknown[] = [];
    expect(await cleanup(endpoint).tidy({ text: said, surface: 'screenplay' }, (u) => usage.push(u))).toEqual({ markdown: tidied, tidied: true });
    const body = seen.body as { model: string; messages: { content: string }[]; max_completion_tokens: number };
    expect(body.model).toBe('gpt-6-luna');
    expect(body.messages[0]!.content).toContain('screenplay');
    expect(body.messages[1]!.content).toBe(said);
    expect(body.max_completion_tokens).toBe(Math.ceil(said.length * 1.5) + 256);
    expect((seen.body as { service_tier?: string }).service_tier).toBeUndefined();
    expect(usage).toEqual([{ input: 170, output: 12 }]);
  });

  it('tidy returns the text unchanged when the model fails', async () => {
    const { endpoint } = await serve(() => ({ status: 500, json: {} }));
    expect(await cleanup(endpoint).tidy({ text: '嗯你好' })).toEqual({ markdown: '嗯你好', tidied: false });
  });

  it('a session warms the formatter once when it starts, right after ready and before any commit', async () => {
    const calls: { context: WarmContext; events: string[] }[] = [];
    const make = () => {
      const events: ServerEvent[] = [];
      let closed = false;
      const format: SegmentFormatter = async (text) => text.toUpperCase();
      format.warm = (warm) => {
        calls.push({ context: warm, events: events.map((e) => e.type) });
      };
      const session = new RelaySession({ start, providers: [fakeProvider('gemini', { text: longText }), fakeProvider('doubao')], context, send: (e) => events.push(e), close: () => { closed = true; }, timing, format });
      return { session, closed: () => closed };
    };
    const first = make();
    expect(calls).toEqual([{ context: { providers: ['gemini', 'doubao'], languages: ['zh-CN'] }, events: ['ready'] }]);
    speak(first.session, 2);
    first.session.finish();
    await until(() => first.closed());
    expect(calls).toHaveLength(1);
    make().session.cancel();
    expect(calls).toHaveLength(2);
  });

  it('a warm-up that throws does not affect the session', async () => {
    const format: SegmentFormatter = async (text) => text.toUpperCase();
    format.warm = () => {
      throw new Error('no network');
    };
    const h = harness(format);
    speak(h.session, 1);
    h.session.finish();
    await until(() => h.closed());
    expect(spoken(h.events)[0]!.text).toMatch(/^WORD0 /);
    expect(h.events.at(-1)?.type).toBe('done');
  });

  it('with voiceCleanup the session warms first and then cleans; without format it calls nothing', async () => {
    const { endpoint, seen } = await serve(echo);
    const { segment } = cleanup(endpoint, 0);

    const events: ServerEvent[] = [];
    let closed = false;
    const plain = new RelaySession({ start, providers: [fakeProvider('gemini', { text: longText })], context, send: (e) => events.push(e), close: () => { closed = true; }, timing });
    speak(plain, 1);
    plain.finish();
    await until(() => closed);
    expect(seen.requests).toHaveLength(0);

    const h = harness(segment);
    await until(() => seen.requests.length === 1);
    speak(h.session, 1);
    h.session.finish();
    await until(() => h.closed());
    expect(seen.requests[0]!.method).toBe('GET');
    expect(seen.requests.slice(1).every((r) => r.method === 'POST')).toBe(true);
    expect(seen.requests.length).toBeGreaterThan(1);
    expect(spoken(h.events)[0]!.text).toMatch(/^WORD0 /);
  });
});
