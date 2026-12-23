import type { AgentUi } from './types.js';
import type { ToolKind } from '../security/permissions.js';

export type JsonEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'tool_start'; agent: string; name: string; label: string; kind: ToolKind }
  | { type: 'tool_end'; name: string; ok: boolean; summary: string; denied?: boolean }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'result'; [k: string]: unknown };

/** Streams every UI event as one JSON object per line (NDJSON) — for editors, CI and integrations. */
export class JsonStreamUi implements AgentUi {
  constructor(private emit: (ev: JsonEvent) => void) {}
  text(delta: string): void { this.emit({ type: 'text', delta }); }
  endText(): void { /* events are self-delimiting */ }
  thinking(delta: string): void { this.emit({ type: 'thinking', delta }); }
  toolStart(i: { agent: string; depth: number; name: string; label: string; kind: ToolKind }): void {
    this.emit({ type: 'tool_start', agent: i.agent, name: i.name, label: i.label, kind: i.kind });
  }
  toolEnd(i: { name: string; ok: boolean; summary: string; denied?: boolean }): void {
    this.emit({ type: 'tool_end', name: i.name, ok: i.ok, summary: i.summary, denied: i.denied });
  }
  notice(message: string, level: 'info' | 'warn' | 'error' = 'info'): void { this.emit({ type: 'notice', level, message }); }
  busy(): void { /* no spinner in machine output */ }
  idle(): void { /* no-op */ }
}

/** Collects events for a single final JSON document; nothing is written while the agent works. */
export class CapturingUi implements AgentUi {
  public textOut = '';
  public tools: Array<{ name: string; ok: boolean; summary: string; denied?: boolean }> = [];
  public notices: Array<{ level: string; message: string }> = [];
  text(delta: string): void { this.textOut += delta; }
  endText(): void { /* no-op */ }
  thinking(): void { /* not included in json output */ }
  toolStart(): void { /* recorded on end */ }
  toolEnd(i: { name: string; ok: boolean; summary: string; denied?: boolean }): void {
    this.tools.push({ name: i.name, ok: i.ok, summary: i.summary, ...(i.denied ? { denied: true } : {}) });
  }
  notice(message: string, level: 'info' | 'warn' | 'error' = 'info'): void { this.notices.push({ level, message }); }
  busy(): void { /* no-op */ }
  idle(): void { /* no-op */ }
}
