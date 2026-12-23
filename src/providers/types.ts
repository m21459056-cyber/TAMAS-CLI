export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Set when the model produced unparsable arguments. */
  parseError?: string;
  /** Opaque provider-specific data that must be echoed back (e.g. Gemini thoughtSignature). */
  extra?: Record<string, unknown>;
}

export interface Message {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  /** For role=tool: the id of the call this answers, and the tool name. */
  toolCallId?: string;
  name?: string;
  isError?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'toolcall'; call: ToolCall }
  | { type: 'done'; usage?: { inputTokens?: number; outputTokens?: number } };

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: ToolSpec[];
  signal?: AbortSignal;
  temperature?: number;
}

export interface Provider {
  readonly id: string;
  readonly type: string;
  readonly baseUrl: string;
  chat(req: ChatRequest): AsyncGenerator<StreamEvent>;
  listModels(signal?: AbortSignal): Promise<string[]>;
  check(signal?: AbortSignal): Promise<{ ok: boolean; error?: string; models?: string[] }>;
}
