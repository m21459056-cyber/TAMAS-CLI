import type { Message, Provider } from '../providers/types.js';
import { estimateMessages } from './tokens.js';

const KEEP_RECENT_TURNS = 2;
export const SUMMARY_PREFIX = '[Summary of earlier conversation]\n';

/** Replace verbose tool outputs older than the last few messages with a stub. Returns number of messages shrunk. */
export function pruneToolOutputs(messages: Message[], keepLast = 8, minLen = 600): number {
  let n = 0;
  for (let i = 0; i < messages.length - keepLast; i++) {
    const m = messages[i]!;
    if (m.role === 'tool' && m.content.length > minLen) {
      m.content = `[earlier output of ${m.name ?? 'tool'} removed to save context (${m.content.length} chars)]`;
      n++;
    }
  }
  return n;
}

/** Index of the first message to keep so the kept tail starts at a user message (never splits tool call/result pairs). */
export function splitPoint(messages: Message[], keepTurns = KEEP_RECENT_TURNS): number {
  const users: number[] = [];
  messages.forEach((m, i) => { if (m.role === 'user') users.push(i); });
  if (users.length <= keepTurns) return 0;
  return users[users.length - keepTurns]!;
}

function transcript(messages: Message[]): string {
  return messages.map((m) => {
    if (m.role === 'tool') return `TOOL(${m.name}): ${m.content.slice(0, 400)}`;
    const calls = m.toolCalls?.map((c) => `${c.name}(${JSON.stringify(c.args).slice(0, 200)})`).join('; ');
    return `${m.role.toUpperCase()}: ${m.content.slice(0, 1500)}${calls ? ` [calls: ${calls}]` : ''}`;
  }).join('\n');
}

export interface CompactResult { compacted: boolean; before: number; after: number; method?: 'prune' | 'summary' }

/**
 * Keep the conversation under budget: first prune old tool outputs, then summarise older turns with the model.
 * Mutates `messages` in place.
 */
export async function compactMessages(
  messages: Message[],
  opts: { limitTokens: number; threshold: number; provider: Provider; model: string; signal?: AbortSignal; force?: boolean },
): Promise<CompactResult> {
  const before = estimateMessages(messages);
  const budget = opts.limitTokens * opts.threshold;
  if (!opts.force && before <= budget) return { compacted: false, before, after: before };
  pruneToolOutputs(messages);
  let after = estimateMessages(messages);
  if (!opts.force && after <= budget) return { compacted: true, before, after, method: 'prune' };

  const cut = splitPoint(messages);
  if (cut <= 0) return { compacted: after < before, before, after, method: after < before ? 'prune' : undefined };
  const old = messages.slice(0, cut);
  let summary = '';
  try {
    const prompt: Message[] = [
      { role: 'system', content: 'You compress conversations between a user and an AI coding/assistant agent. Write a dense factual summary (max 350 words) preserving: the user\'s goals and constraints, decisions made, files created/changed and why, commands run and their outcomes, open problems and next steps. No preamble.' },
      { role: 'user', content: transcript(old) },
    ];
    for await (const ev of opts.provider.chat({ model: opts.model, messages: prompt, signal: opts.signal, temperature: 0.2 })) if (ev.type === 'text') summary += ev.delta;
  } catch { /* fall back below */ }
  summary = summary.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!summary) summary = 'Earlier turns were dropped to save context:\n' + old.filter((m) => m.role === 'user').map((m) => `- User asked: ${m.content.slice(0, 160)}`).join('\n');
  messages.splice(0, cut, { role: 'user', content: SUMMARY_PREFIX + summary }, { role: 'assistant', content: 'Understood. I will continue with that context in mind.' });
  after = estimateMessages(messages);
  return { compacted: true, before, after, method: 'summary' };
}
