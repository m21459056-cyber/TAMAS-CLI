import type { ChatRequest, Message, Provider, StreamEvent, ToolCall } from './types.js';
import { http, newCallId, sseJson, trimUrl } from './http.js';
import { ProviderError } from '../util/errors.js';

export interface GeminiOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  maxOutputTokens?: number;
  temperature?: number;
}

type Part = Record<string, unknown>;

/** Gemini accepts an OpenAPI subset of JSON Schema; strip what it rejects. */
export function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (['$schema', 'additionalProperties', 'default', 'examples', '$id', 'title', 'exclusiveMinimum', 'exclusiveMaximum'].includes(k)) continue;
    if (k === 'type' && Array.isArray(v)) { out.type = v.find((t) => t !== 'null') ?? 'string'; if (v.includes('null')) out.nullable = true; continue; }
    if (k === 'properties' && v && typeof v === 'object') {
      out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, sanitizeSchema(pv)]));
      continue;
    }
    out[k] = sanitizeSchema(v);
  }
  return out;
}

export function toGemini(messages: Message[]): { system: string; contents: Array<{ role: 'user' | 'model'; parts: Part[] }> } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents: Array<{ role: 'user' | 'model'; parts: Part[] }> = [];
  const push = (role: 'user' | 'model', parts: Part[]): void => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') push('user', [{ text: m.content || '(empty)' }]);
    else if (m.role === 'assistant') {
      const parts: Part[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const c of m.toolCalls ?? []) {
        const p: Part = { functionCall: { name: c.name, args: c.args } };
        if (c.extra?.thoughtSignature) p.thoughtSignature = c.extra.thoughtSignature;
        parts.push(p);
      }
      if (parts.length) push('model', parts);
    } else push('user', [{ functionResponse: { name: m.name ?? 'tool', response: m.isError ? { error: m.content } : { result: m.content } } }]);
  }
  return { system, contents };
}

export class GeminiProvider implements Provider {
  readonly type = 'gemini';
  readonly id: string;
  readonly baseUrl: string;
  constructor(private o: GeminiOptions) {
    this.id = o.id;
    this.baseUrl = trimUrl(o.baseUrl);
  }
  private headers(): Record<string, string> {
    return { ...(this.o.apiKey ? { 'x-goog-api-key': this.o.apiKey } : {}), ...this.o.headers };
  }

  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const conv = toGemini(req.messages);
    const body: Record<string, unknown> = { contents: conv.contents, generationConfig: {} };
    const gen = body.generationConfig as Record<string, unknown>;
    if (this.o.maxOutputTokens) gen.maxOutputTokens = this.o.maxOutputTokens;
    const temp = req.temperature ?? this.o.temperature;
    if (temp !== undefined) gen.temperature = temp;
    if (conv.system) body.systemInstruction = { parts: [{ text: conv.system }] };
    if (req.tools?.length) {
      body.tools = [{
        functionDeclarations: req.tools.map((t) => {
          const params = sanitizeSchema(t.parameters) as { properties?: Record<string, unknown> };
          const hasProps = params.properties && Object.keys(params.properties).length > 0;
          return { name: t.name, description: t.description, ...(hasProps ? { parameters: params } : {}) };
        }),
      }];
    }
    const model = req.model.replace(/^models\//, '');
    const res = await http(`${this.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, { body, headers: this.headers(), signal: req.signal });
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    for await (const chunk of sseJson(res)) {
      if (chunk.error) throw new ProviderError(String(chunk.error.message ?? 'Gemini error'));
      if (chunk.usageMetadata) usage = { inputTokens: chunk.usageMetadata.promptTokenCount, outputTokens: chunk.usageMetadata.candidatesTokenCount };
      const cand = chunk.candidates?.[0];
      if (cand?.finishReason && cand.finishReason !== 'STOP' && cand.finishReason !== 'MAX_TOKENS' && !cand.content?.parts?.length) {
        throw new ProviderError(`Gemini stopped: ${cand.finishReason}`);
      }
      for (const part of (cand?.content?.parts ?? []) as Array<Record<string, any>>) {
        if (part.thought && part.text) yield { type: 'thinking', delta: part.text };
        else if (typeof part.text === 'string' && part.text) yield { type: 'text', delta: part.text };
        if (part.functionCall) {
          const call: ToolCall = { id: newCallId(), name: part.functionCall.name, args: (part.functionCall.args ?? {}) as Record<string, unknown> };
          if (part.thoughtSignature) call.extra = { thoughtSignature: part.thoughtSignature };
          yield { type: 'toolcall', call };
        }
      }
    }
    yield { type: 'done', usage };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await http(`${this.baseUrl}/models?pageSize=200`, { headers: this.headers(), signal, retries: 0, connectTimeoutMs: 8000 });
    const j = (await res.json()) as { models?: Array<{ name: string; supportedGenerationMethods?: string[] }> };
    return (j.models ?? []).filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
  }
  async check(signal?: AbortSignal): Promise<{ ok: boolean; error?: string; models?: string[] }> {
    try { return { ok: true, models: await this.listModels(signal) }; }
    catch (e) { return { ok: false, error: (e as Error).message }; }
  }
}
