import type { Message, ToolCall, ToolSpec } from '../providers/types.js';
import { newCallId } from '../providers/http.js';

export function toolProtocolPrompt(tools: ToolSpec[]): string {
  const list = tools.map((t) => `- ${t.name}: ${t.description}\n  parameters: ${JSON.stringify(t.parameters)}`).join('\n');
  return `\n\n# Tool calling protocol
You can use tools. To call a tool, output a block exactly like this (valid JSON inside):
<tool_call>
{"name": "tool_name", "arguments": {"param": "value"}}
</tool_call>
You may output several <tool_call> blocks in one reply. After emitting tool calls, STOP and wait: the results will arrive in the next message inside <tool_response> tags. Never invent tool results. When the task is finished, reply normally without any <tool_call> block.

Available tools:
${list}`;
}

/** Extract <tool_call> JSON blocks from raw model text. */
export function parsePromptedCalls(raw: string): ToolCall[] {
  const calls: ToolCall[] = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const body = m[1]!.trim();
    if (!body) continue;
    try {
      const j = JSON.parse(body) as { name?: string; arguments?: unknown; parameters?: unknown };
      if (typeof j.name === 'string') {
        const a = j.arguments ?? j.parameters ?? {};
        calls.push({ id: newCallId(), name: j.name, args: typeof a === 'string' ? (JSON.parse(a) as Record<string, unknown>) : (a as Record<string, unknown>) });
      }
    } catch (e) {
      calls.push({ id: newCallId(), name: 'invalid_tool_call', args: {}, parseError: `Could not parse tool call JSON: ${(e as Error).message}. Output valid JSON.` });
    }
  }
  return calls;
}

/** Convert native tool-call history into plain-text form for models without tool support. */
export function toPromptedWire(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks = m.toolCalls.map((c) => `<tool_call>\n${JSON.stringify({ name: c.name, arguments: c.args })}\n</tool_call>`).join('\n');
      return { role: 'assistant', content: `${m.content}${m.content ? '\n' : ''}${blocks}` };
    }
    if (m.role === 'tool') return { role: 'user', content: `<tool_response name="${m.name ?? 'tool'}"${m.isError ? ' error="true"' : ''}>\n${m.content}\n</tool_response>` };
    return m;
  });
}
