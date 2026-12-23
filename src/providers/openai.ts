import type { ChatRequest, Message, Provider, StreamEvent, ToolCall } from './types.js';
import { http, newCallId, sseJson, trimUrl } from './http.js';
import { ProviderError, ToolsUnsupportedError } from '../util/errors.js';

export interface OpenAIOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  temperature?: number;
  maxOutputTokens?: number;
}

export function toOpenAIMessages(messages: Message[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })),
      };
    }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    return { role: m.role, content: m.content };
  });
}

export class OpenAICompatProvider implements Provider {
  readonly type = 'openai-compatible';
  readonly id: string;
  readonly baseUrl: string;
  constructor(private o: OpenAIOptions) {
    this.id = o.id;
    this.baseUrl = trimUrl(o.baseUrl);
  }
  private headers(): Record<string, string> {
    return { ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}), ...this.o.headers };
  }

  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOpenAIMessages(req.messages),
      stream: true,
    };
    const temp = req.temperature ?? this.o.temperature;
    if (temp !== undefined) body.temperature = temp;
    if (this.o.maxOutputTokens) body.max_tokens = this.o.maxOutputTokens;
    if (req.tools?.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

    let res: Response;
    try {
      res = await http(`${this.baseUrl}/chat/completions`, { body, headers: this.headers(), signal: req.signal });
    } catch (e) {
      if (e instanceof ProviderError && e.status && e.status >= 400 && e.status < 500 && req.tools?.length && /tool|function/i.test(e.message)) {
        throw new ToolsUnsupportedError(e.message);
      }
      throw e;
    }
    const acc = new Map<number, { id?: string; name: string; args: string }>();
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    for await (const chunk of sseJson(res)) {
      if (chunk.error) throw new ProviderError(String(chunk.error.message ?? JSON.stringify(chunk.error)));
      if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) yield { type: 'thinking', delta: reasoning };
      if (typeof delta.content === 'string' && delta.content) yield { type: 'text', delta: delta.content };
      for (const tc of (delta.tool_calls ?? []) as Array<Record<string, any>>) {
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const cur = acc.get(idx) ?? { name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        acc.set(idx, cur);
      }
    }
    for (const [, c] of [...acc.entries()].sort((a, b) => a[0] - b[0])) {
      if (!c.name) continue;
      const call: ToolCall = { id: c.id || newCallId(), name: c.name, args: {} };
      if (c.args.trim()) {
        try {
          const parsed = JSON.parse(c.args) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) call.args = parsed as Record<string, unknown>;
          else call.parseError = 'Tool arguments must be a JSON object';
        } catch (e) { call.parseError = `Invalid JSON arguments: ${(e as Error).message}`; }
      }
      yield { type: 'toolcall', call };
    }
    yield { type: 'done', usage };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await http(`${this.baseUrl}/models`, { headers: this.headers(), signal, retries: 0, connectTimeoutMs: 8000 });
    const j = (await res.json()) as { data?: Array<{ id: string }> };
    return (j.data ?? []).map((m) => m.id).sort();
  }
  async check(signal?: AbortSignal): Promise<{ ok: boolean; error?: string; models?: string[] }> {
    try { return { ok: true, models: await this.listModels(signal) }; }
    catch (e) { return { ok: false, error: (e as Error).message }; }
  }
}
