import type { ChatRequest, Message, Provider, StreamEvent, ToolCall } from './types.js';
import { http, newCallId, sseJson, trimUrl } from './http.js';
import { ProviderError } from '../util/errors.js';

export interface AnthropicOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  authStyle?: 'x-api-key' | 'bearer';
  headers?: Record<string, string>;
  maxOutputTokens?: number;
  temperature?: number;
}

type Block = Record<string, unknown>;

export function toAnthropic(messages: Message[]): { system: string; messages: Array<{ role: 'user' | 'assistant'; content: Block[] }> } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];
  const push = (role: 'user' | 'assistant', blocks: Block[]): void => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') push('user', [{ type: 'text', text: m.content || '(empty)' }]);
    else if (m.role === 'assistant') {
      const blocks: Block[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
      if (blocks.length) push('assistant', blocks);
    } else push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || '(no output)', ...(m.isError ? { is_error: true } : {}) }]);
  }
  return { system, messages: out };
}

export class AnthropicProvider implements Provider {
  readonly type = 'anthropic';
  readonly id: string;
  readonly baseUrl: string;
  constructor(private o: AnthropicOptions) {
    this.id = o.id;
    this.baseUrl = trimUrl(o.baseUrl);
  }
  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'anthropic-version': '2023-06-01' };
    if (this.o.apiKey) {
      if (this.o.authStyle === 'bearer') h.authorization = `Bearer ${this.o.apiKey}`;
      else h['x-api-key'] = this.o.apiKey;
    }
    return { ...h, ...this.o.headers };
  }

  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const conv = toAnthropic(req.messages);
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: this.o.maxOutputTokens ?? 8192,
      messages: conv.messages,
      stream: true,
    };
    if (conv.system) body.system = conv.system;
    const temp = req.temperature ?? this.o.temperature;
    if (temp !== undefined) body.temperature = temp;
    if (req.tools?.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));

    const res = await http(`${this.baseUrl}/v1/messages`, { body, headers: this.headers(), signal: req.signal });
    const blocks = new Map<number, { type: string; id?: string; name?: string; json: string }>();
    const usage: { inputTokens?: number; outputTokens?: number } = {};
    for await (const ev of sseJson(res)) {
      switch (ev.type) {
        case 'message_start': usage.inputTokens = ev.message?.usage?.input_tokens; break;
        case 'content_block_start': blocks.set(ev.index, { type: ev.content_block?.type, id: ev.content_block?.id, name: ev.content_block?.name, json: '' }); break;
        case 'content_block_delta': {
          const d = ev.delta ?? {};
          if (d.type === 'text_delta' && d.text) yield { type: 'text', delta: d.text };
          else if (d.type === 'thinking_delta' && d.thinking) yield { type: 'thinking', delta: d.thinking };
          else if (d.type === 'input_json_delta') { const b = blocks.get(ev.index); if (b) b.json += d.partial_json ?? ''; }
          break;
        }
        case 'content_block_stop': {
          const b = blocks.get(ev.index);
          if (b?.type === 'tool_use' && b.name) {
            const call: ToolCall = { id: b.id || newCallId(), name: b.name, args: {} };
            if (b.json.trim()) {
              try { call.args = JSON.parse(b.json) as Record<string, unknown>; } catch (e) { call.parseError = `Invalid JSON arguments: ${(e as Error).message}`; }
            }
            yield { type: 'toolcall', call };
          }
          break;
        }
        case 'message_delta': usage.outputTokens = ev.usage?.output_tokens; break;
        case 'error': throw new ProviderError(String(ev.error?.message ?? 'Anthropic stream error'));
      }
    }
    yield { type: 'done', usage };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await http(`${this.baseUrl}/v1/models?limit=100`, { headers: this.headers(), signal, retries: 0, connectTimeoutMs: 8000 });
    const j = (await res.json()) as { data?: Array<{ id: string }> };
    return (j.data ?? []).map((m) => m.id);
  }
  async check(signal?: AbortSignal): Promise<{ ok: boolean; error?: string; models?: string[] }> {
    try { return { ok: true, models: await this.listModels(signal) }; }
    catch (e) { return { ok: false, error: (e as Error).message }; }
  }
}
