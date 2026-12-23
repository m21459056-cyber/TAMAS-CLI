import { describe, expect, it } from 'vitest';
import { OpenAICompatProvider, toOpenAIMessages } from '../src/providers/openai.js';
import { OllamaProvider } from '../src/providers/ollama.js';
import { AnthropicProvider, toAnthropic } from '../src/providers/anthropic.js';
import { GeminiProvider, sanitizeSchema, toGemini } from '../src/providers/gemini.js';
import { createProvider } from '../src/providers/registry.js';
import type { Message, StreamEvent } from '../src/providers/types.js';
import { ProviderError, ToolsUnsupportedError } from '../src/util/errors.js';
import { isolate, makeConfig, ndjsonOut, sse, startServer } from './helpers.js';

isolate();
const tools = [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }];
const convo: Message[] = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: 'checking', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }] },
  { role: 'tool', content: 'file body', toolCallId: 'c1', name: 'read_file' },
];
async function collect(it: AsyncGenerator<StreamEvent>): Promise<{ text: string; calls: any[]; usage?: any }> {
  let text = ''; const calls: any[] = []; let usage;
  for await (const e of it) { if (e.type === 'text') text += e.delta; else if (e.type === 'toolcall') calls.push(e.call); else if (e.type === 'done') usage = e.usage; }
  return { text, calls, usage };
}

describe('OpenAI-compatible provider', () => {
  it('streams text and assembles chunked tool-call arguments', async () => {
    const srv = await startServer((req, res) => {
      if (req.url === '/v1/models') { res.writeHead(200); res.end(JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }] })); return; }
      sse(res, [
        { choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { content: 'lo' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', function: { name: 'read_file', arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"x.ts"}' } }] } }] },
        { choices: [{ delta: {} }], usage: { prompt_tokens: 5, completion_tokens: 7 } },
      ], true);
    });
    const p = new OpenAICompatProvider({ id: 'o', baseUrl: srv.url + '/v1/', apiKey: 'sk-test' });
    const r = await collect(p.chat({ model: 'm', messages: convo, tools }));
    expect(r.text).toBe('Hello');
    expect(r.calls).toEqual([{ id: 'call_9', name: 'read_file', args: { path: 'x.ts' } }]);
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 7 });
    const req = srv.requests[0]!;
    expect(req.url).toBe('/v1/chat/completions');
    expect(req.headers.authorization).toBe('Bearer sk-test');
    expect(req.body.stream).toBe(true);
    expect(req.body.tools[0].function.name).toBe('read_file');
    expect(req.body.messages[2].tool_calls[0].function.arguments).toBe('{"path":"a.txt"}');
    expect(req.body.messages[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'file body' });
    expect(await p.listModels()).toEqual(['a', 'b']);
    await srv.close();
  });
  it('flags malformed tool arguments instead of crashing', async () => {
    const srv = await startServer((_q, res) => sse(res, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'read_file', arguments: '{oops' } }] } }] }], true));
    const r = await collect(new OpenAICompatProvider({ id: 'o', baseUrl: srv.url }).chat({ model: 'm', messages: convo }));
    expect(r.calls[0].parseError).toMatch(/Invalid JSON/);
    await srv.close();
  });
  it('maps auth errors to helpful messages and detects unsupported tools', async () => {
    const srv = await startServer((_q, res, body) => {
      if (body.tools) { res.writeHead(400); res.end(JSON.stringify({ error: { message: 'tools are not supported by this model' } })); return; }
      res.writeHead(401); res.end(JSON.stringify({ error: { message: 'bad key' } }));
    });
    const p = new OpenAICompatProvider({ id: 'o', baseUrl: srv.url });
    await expect(collect(p.chat({ model: 'm', messages: convo, tools }))).rejects.toBeInstanceOf(ToolsUnsupportedError);
    const err = await collect(p.chat({ model: 'm', messages: convo })).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain('bad key');
    expect(err.hint).toMatch(/API key/);
    await srv.close();
  });
  it('retries 5xx and then succeeds', async () => {
    let n = 0;
    const srv = await startServer((_q, res) => { if (n++ === 0) { res.writeHead(503, { 'retry-after': '0' }); res.end('busy'); } else sse(res, [{ choices: [{ delta: { content: 'ok' } }] }], true); });
    const r = await collect(new OpenAICompatProvider({ id: 'o', baseUrl: srv.url }).chat({ model: 'm', messages: convo }));
    expect(r.text).toBe('ok');
    expect(n).toBe(2);
    await srv.close();
  });
  it('reports connection refused clearly via check()', async () => {
    const srv = await startServer(() => undefined);
    const url = srv.url; await srv.close();
    const r = await new OpenAICompatProvider({ id: 'local', baseUrl: url + '/v1' }).check();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/connection refused|Cannot connect/i);
  });
  it('can be aborted mid-stream', async () => {
    const srv = await startServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'); });
    const ac = new AbortController();
    const it = new OpenAICompatProvider({ id: 'o', baseUrl: srv.url }).chat({ model: 'm', messages: convo, signal: ac.signal });
    const first = await it.next();
    expect((first.value as any).delta).toBe('a');
    ac.abort();
    await expect(it.next()).rejects.toBeTruthy();
    await srv.close();
  });
  it('serialises assistant messages with tool calls', () => {
    expect(toOpenAIMessages(convo)[2]).toMatchObject({ role: 'assistant', content: 'checking' });
  });
});

describe('Ollama provider', () => {
  it('streams NDJSON, passes num_ctx, parses tool calls, lists models', async () => {
    const srv = await startServer((req, res) => {
      if (req.url === '/api/tags') { res.writeHead(200); res.end(JSON.stringify({ models: [{ name: 'qwen3:4b' }, { name: 'llama3.2:3b' }] })); return; }
      ndjsonOut(res, [
        { message: { role: 'assistant', content: 'Sure' }, done: false },
        { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] }, done: false },
        { done: true, prompt_eval_count: 11, eval_count: 3 },
      ]);
    });
    const p = new OllamaProvider({ id: 'ollama', baseUrl: srv.url, numCtx: 16000, think: false });
    const r = await collect(p.chat({ model: 'qwen3:4b', messages: convo, tools }));
    expect(r.text).toBe('Sure');
    expect(r.calls[0]).toMatchObject({ name: 'read_file', args: { path: 'a.txt' } });
    expect(r.usage).toEqual({ inputTokens: 11, outputTokens: 3 });
    const body = srv.requests[0]!.body;
    expect(body.options.num_ctx).toBe(16000);
    expect(body.think).toBe(false);
    expect(body.messages[2].tool_calls[0].function.arguments).toEqual({ path: 'a.txt' });
    expect(body.messages[3]).toMatchObject({ role: 'tool', tool_name: 'read_file' });
    expect(await p.listModels()).toEqual(['llama3.2:3b', 'qwen3:4b']);
    await srv.close();
  });
  it('maps "does not support tools" and "model not found" errors', async () => {
    const srv = await startServer((_q, res, body) => {
      if (body.model === 'ghost') { res.writeHead(404); res.end(JSON.stringify({ error: 'model "ghost" not found, try pulling it first' })); return; }
      res.writeHead(400); res.end(JSON.stringify({ error: 'registry.ollama.ai/library/gemma:2b does not support tools' }));
    });
    const p = new OllamaProvider({ id: 'ollama', baseUrl: srv.url });
    await expect(collect(p.chat({ model: 'gemma:2b', messages: convo, tools }))).rejects.toBeInstanceOf(ToolsUnsupportedError);
    const e = await collect(p.chat({ model: 'ghost', messages: convo })).catch((x) => x);
    expect(e.hint).toContain('ollama pull ghost');
    await srv.close();
  });
  it('exposes reasoning as thinking events', async () => {
    const srv = await startServer((_q, res) => ndjsonOut(res, [{ message: { thinking: 'hmm' }, done: false }, { message: { content: 'ans' }, done: true }]));
    const evs: StreamEvent[] = [];
    for await (const e of new OllamaProvider({ id: 'o', baseUrl: srv.url }).chat({ model: 'm', messages: convo })) evs.push(e);
    expect(evs.map((e) => e.type)).toEqual(['thinking', 'text', 'done']);
    await srv.close();
  });
});

describe('Anthropic provider', () => {
  it('streams text and tool_use blocks over SSE', async () => {
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/v1/models')) { res.writeHead(200); res.end(JSON.stringify({ data: [{ id: 'claude-x' }] })); return; }
      sse(res, [
        { type: 'message_start', message: { usage: { input_tokens: 20 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Look' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"b.txt"}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', usage: { output_tokens: 9 } },
      ]);
    });
    const p = new AnthropicProvider({ id: 'anthropic', baseUrl: srv.url, apiKey: 'ak-1' });
    const r = await collect(p.chat({ model: 'claude-x', messages: convo, tools }));
    expect(r.text).toBe('Look');
    expect(r.calls).toEqual([{ id: 'tu_1', name: 'read_file', args: { path: 'b.txt' } }]);
    expect(r.usage).toEqual({ inputTokens: 20, outputTokens: 9 });
    const req = srv.requests[0]!;
    expect(req.headers['x-api-key']).toBe('ak-1');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(req.body.system).toBe('sys');
    expect(req.body.tools[0].input_schema.type).toBe('object');
    expect(await p.listModels()).toEqual(['claude-x']);
    await srv.close();
  });
  it('converts history: merges tool results into user turns and supports bearer auth', async () => {
    const conv = toAnthropic([...convo, { role: 'tool', content: 'second', toolCallId: 'c2', name: 'x' }, { role: 'user', content: 'next' }]);
    expect(conv.system).toBe('sys');
    expect(conv.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(conv.messages[1]!.content[1]).toMatchObject({ type: 'tool_use', id: 'c1', input: { path: 'a.txt' } });
    expect(conv.messages[2]!.content.map((b: any) => b.type)).toEqual(['tool_result', 'tool_result', 'text']);
    const srv = await startServer((_q, res) => sse(res, []));
    await collect(new AnthropicProvider({ id: 'gw', baseUrl: srv.url, apiKey: 'tok', authStyle: 'bearer' }).chat({ model: 'm', messages: convo }));
    expect(srv.requests[0]!.headers.authorization).toBe('Bearer tok');
    expect(srv.requests[0]!.headers['x-api-key']).toBeUndefined();
    await srv.close();
  });
  it('surfaces stream errors', async () => {
    const srv = await startServer((_q, res) => sse(res, [{ type: 'error', error: { message: 'overloaded' } }]));
    await expect(collect(new AnthropicProvider({ id: 'a', baseUrl: srv.url }).chat({ model: 'm', messages: convo }))).rejects.toThrow(/overloaded/);
    await srv.close();
  });
});

describe('Gemini provider', () => {
  it('streams text and functionCall parts, preserving thoughtSignature', async () => {
    const srv = await startServer((req, res) => {
      if (req.url?.startsWith('/models?')) { res.writeHead(200); res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }] })); return; }
      sse(res, [
        { candidates: [{ content: { parts: [{ text: 'Reading' }] } }] },
        { candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'c.txt' } }, thoughtSignature: 'SIG' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } },
      ]);
    });
    const p = new GeminiProvider({ id: 'gemini', baseUrl: srv.url, apiKey: 'gk' });
    const r = await collect(p.chat({ model: 'models/gemini-2.5-flash', messages: convo, tools }));
    expect(r.text).toBe('Reading');
    expect(r.calls[0]).toMatchObject({ name: 'read_file', args: { path: 'c.txt' }, extra: { thoughtSignature: 'SIG' } });
    const req = srv.requests[0]!;
    expect(req.url).toBe('/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(req.headers['x-goog-api-key']).toBe('gk');
    expect(req.body.systemInstruction.parts[0].text).toBe('sys');
    expect(req.body.tools[0].functionDeclarations[0].parameters.additionalProperties).toBeUndefined();
    expect(await p.listModels()).toEqual(['gemini-2.5-flash']);
    await srv.close();
  });
  it('converts history with functionResponse and echoes thoughtSignature', () => {
    const c = toGemini([{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'f', args: { a: 1 }, extra: { thoughtSignature: 'S' } }] }, { role: 'tool', content: 'res', toolCallId: '1', name: 'f' }]);
    expect(c.contents.map((x) => x.role)).toEqual(['user', 'model', 'user']);
    expect(c.contents[1]!.parts[0]).toMatchObject({ functionCall: { name: 'f', args: { a: 1 } }, thoughtSignature: 'S' });
    expect(c.contents[2]!.parts[0]).toEqual({ functionResponse: { name: 'f', response: { result: 'res' } } });
  });
  it('sanitises JSON Schema for Gemini', () => {
    expect(sanitizeSchema({ $schema: 'x', type: 'object', additionalProperties: false, properties: { a: { type: ['string', 'null'], default: 1 } } })).toEqual({ type: 'object', properties: { a: { type: 'string', nullable: true } } });
  });
});

describe('provider registry', () => {
  it('creates providers by type, resolves keys, and aligns Ollama num_ctx with the context size', async () => {
    process.env.OPENAI_API_KEY = 'sk-registry';
    const cfg = makeConfig({ context: { maxTokens: 12345 } });
    expect(createProvider('openai', cfg)).toBeInstanceOf(OpenAICompatProvider);
    expect(createProvider('anthropic', cfg)).toBeInstanceOf(AnthropicProvider);
    expect(createProvider('gemini', cfg)).toBeInstanceOf(GeminiProvider);
    const srv = await startServer((_q, res) => ndjsonOut(res, [{ message: { content: 'x' }, done: true }]));
    const oc = makeConfig({ providers: { ollama: { type: 'ollama', baseUrl: srv.url } }, context: { maxTokens: 12345 } });
    await collect(createProvider('ollama', oc).chat({ model: 'm', messages: convo }));
    expect(srv.requests[0]!.body.options.num_ctx).toBe(12345);
    expect(() => createProvider('nope', cfg)).toThrow(/Unknown provider/);
    delete process.env.OPENAI_API_KEY;
    await srv.close();
  });
});
