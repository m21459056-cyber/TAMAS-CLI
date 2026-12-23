import type { ChatRequest, Message, Provider, StreamEvent } from './types.js';
import { http, ndjson, newCallId, trimUrl } from './http.js';
import { ProviderError, ToolsUnsupportedError } from '../util/errors.js';

export interface OllamaOptions {
  id: string;
  baseUrl: string;
  numCtx?: number;
  think?: boolean;
  temperature?: number;
  headers?: Record<string, string>;
  apiKey?: string;
}

export function toOllamaMessages(messages: Message[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return { role: 'assistant', content: m.content, tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args } })) };
    }
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_name: m.name };
    return { role: m.role, content: m.content };
  });
}

export class OllamaProvider implements Provider {
  readonly type = 'ollama';
  readonly id: string;
  readonly baseUrl: string;
  constructor(private o: OllamaOptions) {
    this.id = o.id;
    this.baseUrl = trimUrl(o.baseUrl);
  }
  private headers(): Record<string, string> {
    return { ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}), ...this.o.headers };
  }

  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const options: Record<string, unknown> = {};
    if (this.o.numCtx) options.num_ctx = this.o.numCtx;
    const temp = req.temperature ?? this.o.temperature;
    if (temp !== undefined) options.temperature = temp;
    const body: Record<string, unknown> = { model: req.model, messages: toOllamaMessages(req.messages), stream: true, options };
    if (this.o.think !== undefined) body.think = this.o.think;
    if (req.tools?.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

    let res: Response;
    try {
      res = await http(`${this.baseUrl}/api/chat`, { body, headers: this.headers(), signal: req.signal, connectTimeoutMs: 60000 });
    } catch (e) {
      if (e instanceof ProviderError) {
        if (/does not support tools/i.test(e.message)) throw new ToolsUnsupportedError(e.message);
        if (e.status === 404 && /not found/i.test(e.message)) {
          throw new ProviderError(e.message, 404, `Pull it first:  ollama pull ${req.model}`);
        }
      }
      throw e;
    }
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    for await (const chunk of ndjson(res)) {
      if (chunk.error) throw new ProviderError(String(chunk.error));
      const msg = chunk.message as { content?: string; thinking?: string; tool_calls?: Array<{ function: { name: string; arguments: unknown } }> } | undefined;
      if (msg?.thinking) yield { type: 'thinking', delta: msg.thinking };
      if (msg?.content) yield { type: 'text', delta: msg.content };
      for (const tc of msg?.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        let parseError: string | undefined;
        const raw = tc.function.arguments;
        if (typeof raw === 'string') {
          try { args = JSON.parse(raw) as Record<string, unknown>; } catch (e) { parseError = `Invalid JSON arguments: ${(e as Error).message}`; }
        } else if (raw && typeof raw === 'object') args = raw as Record<string, unknown>;
        yield { type: 'toolcall', call: { id: newCallId(), name: tc.function.name, args, parseError } };
      }
      if (chunk.done) usage = { inputTokens: chunk.prompt_eval_count, outputTokens: chunk.eval_count };
    }
    yield { type: 'done', usage };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await http(`${this.baseUrl}/api/tags`, { headers: this.headers(), signal, retries: 0, connectTimeoutMs: 5000 });
    const j = (await res.json()) as { models?: Array<{ name: string }> };
    return (j.models ?? []).map((m) => m.name).sort();
  }
  async check(signal?: AbortSignal): Promise<{ ok: boolean; error?: string; models?: string[] }> {
    try { return { ok: true, models: await this.listModels(signal) }; }
    catch (e) { return { ok: false, error: (e as Error).message }; }
  }
}
