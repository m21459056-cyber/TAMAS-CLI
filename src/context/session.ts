import { promises as fs, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sessionsDir } from '../config/paths.js';
import type { Message } from '../providers/types.js';
import { atomicWriteFileSync } from '../util/fsutil.js';
import { TamasError } from '../util/errors.js';

export interface SessionData {
  id: string;
  title: string;
  workspace: string;
  created: string;
  updated: string;
  provider: string;
  model: string;
  agent: string;
  messages: Message[];
  plan?: string;
  /** Rolling summary produced by context compaction. */
  summary?: string;
  /** Persisted token counters, so /usage survives a restart. */
  usage?: { totals?: { requests?: number; inputTokens?: number; outputTokens?: number }; byModel?: Array<{ provider: string; model: string; requests?: number; inputTokens?: number; outputTokens?: number }> };
}

export interface SessionMeta { id: string; title: string; workspace: string; updated: string; messageCount: number; model: string }

export function newSessionId(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(2).toString('hex')}`;
}

const validId = (id: string): boolean => /^[A-Za-z0-9_-]+$/.test(id);

export class SessionStore {
  constructor(private dir: string = sessionsDir()) {}
  private file(id: string): string {
    if (!validId(id)) throw new TamasError(`Invalid session id "${id}"`);
    return join(this.dir, `${id}.json`);
  }

  create(init: { workspace: string; provider: string; model: string; agent: string }): SessionData {
    const now = new Date().toISOString();
    return { id: newSessionId(), title: 'New session', created: now, updated: now, messages: [], ...init };
  }

  save(s: SessionData): void {
    s.updated = new Date().toISOString();
    atomicWriteFileSync(this.file(s.id), JSON.stringify(s));
  }

  load(id: string): SessionData {
    const exact = this.resolveId(id);
    try { return JSON.parse(readFileSync(this.file(exact), 'utf8')) as SessionData; }
    catch { throw new TamasError(`Session "${id}" could not be loaded.`); }
  }

  /** Accepts a full id or a unique prefix. */
  resolveId(idOrPrefix: string): string {
    const all = this.ids();
    if (all.includes(idOrPrefix)) return idOrPrefix;
    const hits = all.filter((i) => i.startsWith(idOrPrefix));
    if (hits.length === 1) return hits[0]!;
    throw new TamasError(hits.length ? `Ambiguous session id "${idOrPrefix}" (${hits.length} matches)` : `No session matches "${idOrPrefix}"`);
  }
  private ids(): string[] {
    try { return readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch { return []; }
  }

  list(workspace?: string, limit = 30): SessionMeta[] {
    const metas: SessionMeta[] = [];
    for (const id of this.ids()) {
      try {
        const s = JSON.parse(readFileSync(this.file(id), 'utf8')) as SessionData;
        if (workspace && s.workspace !== workspace) continue;
        metas.push({ id: s.id, title: s.title, workspace: s.workspace, updated: s.updated, messageCount: s.messages.length, model: s.model });
      } catch { /* skip corrupt file */ }
    }
    return metas.sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, limit);
  }

  latest(workspace: string): SessionData | undefined {
    const m = this.list(workspace, 1)[0];
    return m ? this.load(m.id) : undefined;
  }

  async delete(id: string): Promise<void> { await fs.rm(this.file(this.resolveId(id))); }
}

export function titleFrom(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 60 ? t.slice(0, 57) + '…' : t || 'New session';
}

/** Ensure every assistant tool call has a matching tool result (needed after aborts/errors so the next request is valid). */
export function repairToolPairs(messages: Message[]): number {
  let added = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j]!.role === 'tool') { answered.add(messages[j]!.toolCallId ?? ''); j++; }
    const missing = m.toolCalls.filter((c) => !answered.has(c.id));
    if (missing.length) {
      messages.splice(j, 0, ...missing.map((c) => ({ role: 'tool' as const, content: 'Interrupted before this tool ran.', toolCallId: c.id, name: c.name, isError: true })));
      added += missing.length;
    }
  }
  return added;
}

export const RETRIEVED_BLOCK = /\n\n<relevant_files[\s\S]*?<\/relevant_files>/;
