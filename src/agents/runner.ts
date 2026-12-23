import type { Message, Provider, ToolCall } from '../providers/types.js';
import type { Tool, ToolContext } from '../tools/types.js';
import type { PermissionManager } from '../security/permissions.js';
import type { AgentUi } from '../ui/types.js';
import { StreamFilter } from './stream-filter.js';
import { parsePromptedCalls, toPromptedWire, toolProtocolPrompt } from './prompted-tools.js';
import { AbortedError, errMsg, isAbort, PermissionDeniedError, ToolInputError, ToolsUnsupportedError } from '../util/errors.js';
import { logger } from '../util/logger.js';
import { truncateMiddle } from '../util/fsutil.js';

export interface RunOptions {
  agentName: string;
  provider: Provider;
  model: string;
  systemPrompt: string;
  /** Conversation (without the system message); mutated in place. */
  messages: Message[];
  tools: Tool[];
  ctx: ToolContext;
  permissions: PermissionManager;
  ui: AgentUi;
  maxSteps: number;
  /** Shared flag per model: true once the model proved not to support native tool calling. */
  promptedState: { prompted: boolean };
  beforeStep?: () => Promise<void>;
  onMessage?: (m: Message) => void;
  /** Called once per completed model request with whatever token counts the provider reported. */
  onUsage?: (usage: { inputTokens?: number; outputTokens?: number }) => void;
  showThinking?: boolean;
}

export interface RunResult { finalText: string; steps: number; stopped: 'done' | 'max_steps' | 'aborted'; toolCalls: number }

const MAX_TOOL_RESULT = 20_000;

export async function runAgentLoop(o: RunOptions): Promise<RunResult> {
  const { ui, ctx } = o;
  const push = (m: Message): void => { o.messages.push(m); o.onMessage?.(m); };
  const specs = o.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  const failures = new Map<string, number>();
  let totalCalls = 0;
  let finalText = '';
  let retriedEmpty = false;

  for (let step = 1; step <= o.maxSteps; step++) {
    if (ctx.signal.aborted) return { finalText, steps: step - 1, stopped: 'aborted', toolCalls: totalCalls };
    await o.beforeStep?.();
    const prompted = o.promptedState.prompted && specs.length > 0;
    const system: Message = { role: 'system', content: prompted ? o.systemPrompt + toolProtocolPrompt(specs) : o.systemPrompt };
    const wire = prompted ? toPromptedWire(o.messages) : o.messages;
    const filter = new StreamFilter({ hideToolCalls: prompted, onText: (s) => { ui.idle(); ui.text(s); }, onThinking: (s) => { if (o.showThinking) ui.thinking(s); } });
    const nativeCalls: ToolCall[] = [];
    let reported: { inputTokens?: number; outputTokens?: number } | undefined;
    let sawDone = false;
    ui.busy('thinking');
    try {
      for await (const ev of o.provider.chat({ model: o.model, messages: [system, ...wire], tools: prompted || !specs.length ? undefined : specs, signal: ctx.signal })) {
        if (ev.type === 'text') filter.push(ev.delta);
        else if (ev.type === 'thinking') { if (o.showThinking) { ui.idle(); ui.thinking(ev.delta); } }
        else if (ev.type === 'toolcall') nativeCalls.push(ev.call);
        else if (ev.type === 'done') { sawDone = true; reported = ev.usage; }
      }
      filter.flush();
    } catch (e) {
      ui.idle();
      ui.endText();
      if (e instanceof ToolsUnsupportedError && !o.promptedState.prompted && specs.length) {
        o.promptedState.prompted = true;
        ui.notice(`Model "${o.model}" has no native tool calling; switching to the prompted tool protocol.`, 'warn');
        step--;
        continue;
      }
      if (isAbort(e) || ctx.signal.aborted) return { finalText, steps: step, stopped: 'aborted', toolCalls: totalCalls };
      throw e;
    } finally {
      // A completed request consumed tokens even when the user interrupted us while the stream
      // was still open; count it once and only when the provider said the request finished.
      if (sawDone) o.onUsage?.(reported ?? {});
    }
    ui.idle();
    ui.endText();

    let calls = nativeCalls;
    let text = filter.visible.trim();
    if (!calls.length && /<tool_call>/.test(filter.raw)) {
      // Model emitted Hermes/Qwen-style tool calls as text even though native mode is active.
      calls = parsePromptedCalls(filter.raw);
      text = filter.raw.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, '').trim();
    } else if (prompted) {
      calls = parsePromptedCalls(filter.raw);
    }
    push({ role: 'assistant', content: text, toolCalls: calls.length ? calls : undefined });

    if (!calls.length) {
      if (!text && !retriedEmpty && o.messages.length && o.messages[o.messages.length - 2]?.role === 'tool') {
        retriedEmpty = true;
        push({ role: 'user', content: 'Please continue: summarise the outcome for the user or call the next tool.' });
        continue;
      }
      if (!text) ui.notice('The model returned an empty response.', 'warn');
      finalText = text;
      return { finalText, steps: step, stopped: 'done', toolCalls: totalCalls };
    }
    finalText = text;

    for (const call of calls) {
      totalCalls++;
      const res = await executeCall(call, o, failures);
      push({ role: 'tool', content: res.content, toolCallId: call.id, name: call.name, isError: res.isError });
      if (ctx.signal.aborted) return { finalText, steps: step, stopped: 'aborted', toolCalls: totalCalls };
    }
  }
  ui.notice(`Stopped after ${o.maxSteps} steps. Say "continue" to keep going.`, 'warn');
  return { finalText, steps: o.maxSteps, stopped: 'max_steps', toolCalls: totalCalls };
}

async function executeCall(call: ToolCall, o: RunOptions, failures: Map<string, number>): Promise<{ content: string; isError: boolean }> {
  const { ui, ctx } = o;
  const tool = o.tools.find((t) => t.name === call.name);
  const depth = ctx.depth;
  if (!tool) {
    ui.toolStart({ agent: o.agentName, depth, name: call.name, label: '', kind: 'meta' });
    ui.toolEnd({ name: call.name, ok: false, summary: 'unknown tool', depth });
    return { content: `Unknown tool "${call.name}". Available tools: ${o.tools.map((t) => t.name).join(', ')}`, isError: true };
  }
  if (call.parseError) {
    ui.toolStart({ agent: o.agentName, depth, name: call.name, label: '', kind: tool.kind });
    ui.toolEnd({ name: call.name, ok: false, summary: 'bad arguments', depth });
    return { content: `${call.parseError}`, isError: true };
  }
  let args: unknown;
  try { args = tool.parse(call.args); }
  catch (e) {
    ui.toolStart({ agent: o.agentName, depth, name: call.name, label: '', kind: tool.kind });
    ui.toolEnd({ name: call.name, ok: false, summary: 'invalid arguments', depth });
    return { content: errMsg(e), isError: true };
  }
  const label = tool.label(args);
  ui.toolStart({ agent: o.agentName, depth, name: tool.name, label, kind: tool.kind });
  const sig = `${tool.name}:${JSON.stringify(call.args)}`;
  const done = (content: string, ok: boolean, summary: string, denied = false): { content: string; isError: boolean } => {
    if (!ok) {
      const n = (failures.get(sig) ?? 0) + 1;
      failures.set(sig, n);
      if (n >= 3 && !denied) content += `\n[TAMAS: this exact call has failed ${n} times. Change your approach or ask the user.]`;
    }
    ui.toolEnd({ name: tool.name, ok, summary, depth, denied });
    logger.debug('tool', { tool: tool.name, ok, summary });
    return { content: truncateMiddle(content, MAX_TOOL_RESULT), isError: !ok };
  };
  try {
    if (ctx.signal.aborted) return done('Aborted by user.', false, 'aborted');
    const req = await tool.describe?.(args, ctx);
    if (req) {
      ui.idle();
      const d = await o.permissions.check(req);
      if (!d.allowed) return done(d.reason ?? 'Permission denied.', false, 'denied', true);
      if (ctx.signal.aborted) return done('Aborted by user before the tool ran.', false, 'aborted');
    }
    const r = await tool.execute(args, ctx);
    return done(r.content, !r.isError, r.summary ?? (r.isError ? 'error' : 'ok'));
  } catch (e) {
    if (e instanceof AbortedError || isAbort(e)) return done('Aborted by user.', false, 'aborted');
    if (e instanceof PermissionDeniedError) return done(`${e.message}${e.hint ? ` ${e.hint}` : ''}`, false, 'blocked', true);
    if (e instanceof ToolInputError) return done(e.message, false, 'invalid');
    logger.error('tool crashed', { tool: tool.name, error: errMsg(e) });
    return done(`Tool error: ${errMsg(e)}`, false, 'error');
  }
}
