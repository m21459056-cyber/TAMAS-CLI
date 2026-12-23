import type { Message } from '../providers/types.js';

/** Cheap token estimate (~3.5 chars/token); good enough for compaction decisions. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.5);

export function estimateMessages(messages: Message[]): number {
  let n = 0;
  for (const m of messages) {
    n += estimateTokens(m.content) + 6;
    for (const c of m.toolCalls ?? []) n += estimateTokens(c.name + JSON.stringify(c.args)) + 6;
  }
  return n;
}
