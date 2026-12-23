/** Splits a model's streamed text into visible text, <think> reasoning, and (optionally) hidden <tool_call> blocks. */
export class StreamFilter {
  private buf = '';
  private mode: 'text' | 'think' | 'tool' = 'text';
  public visible = '';
  public thought = '';
  public raw = '';

  constructor(private o: { hideToolCalls: boolean; onText: (s: string) => void; onThinking: (s: string) => void }) {}

  push(s: string): void { this.raw += s; this.buf += s; this.drain(false); }
  flush(): void { this.drain(true); }

  private emit(s: string): void {
    if (!s) return;
    if (this.mode === 'text') { this.visible += s; this.o.onText(s); }
    else if (this.mode === 'think') { this.thought += s; this.o.onThinking(s); }
  }

  private drain(final: boolean): void {
    for (;;) {
      const tags = this.mode === 'text' ? ['<think>', ...(this.o.hideToolCalls ? ['<tool_call>'] : [])] : this.mode === 'think' ? ['</think>'] : ['</tool_call>'];
      let idx = -1;
      let tag = '';
      for (const t of tags) { const i = this.buf.indexOf(t); if (i >= 0 && (idx < 0 || i < idx)) { idx = i; tag = t; } }
      if (idx >= 0) {
        this.emit(this.buf.slice(0, idx));
        this.buf = this.buf.slice(idx + tag.length);
        this.mode = tag === '<think>' ? 'think' : tag === '<tool_call>' ? 'tool' : 'text';
        continue;
      }
      let hold = 0;
      if (!final) {
        for (const t of tags) for (let k = Math.min(t.length - 1, this.buf.length); k >= 1; k--) if (this.buf.endsWith(t.slice(0, k))) { hold = Math.max(hold, k); break; }
      }
      this.emit(this.buf.slice(0, this.buf.length - hold));
      this.buf = this.buf.slice(this.buf.length - hold);
      return;
    }
  }
}
