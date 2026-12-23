import { visibleWidth } from './theme.js';

/**
 * Wrap one logical line to `width` visible columns while keeping ANSI SGR colour sequences
 * intact (they have zero width and are carried across the wrap boundary).
 */
export function wrapAnsi(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  for (const rawLine of text.split('\n')) {
    if (!rawLine) { out.push(''); continue; }
    let cur = '';
    let vis = 0;
    let active = '';
    for (const part of rawLine.split(/(\u001b\[[0-9;]*m)/)) {
      if (!part) continue;
      if (/^\u001b\[[0-9;]*m$/.test(part)) {
        cur += part;
        active = part === '\u001b[0m' ? '' : part;
        continue;
      }
      for (const ch of part) {
        if (vis >= w) {
          out.push(cur + (active ? '\u001b[0m' : ''));
          cur = active;
          vis = 0;
        }
        cur += ch;
        vis++;
      }
    }
    out.push(cur);
  }
  return out;
}

export interface ViewportOptions {
  height: number;
  /** Upper bound on retained rendered lines; older lines are dropped from the view, never from the session. */
  maxLines?: number;
}

/**
 * Visible window over a long transcript. Keeps "follow the bottom" semantics independent from
 * the stored lines: appending while the user is reading older output must not move the viewport.
 */
export class TranscriptViewport {
  private lines: string[] = [];
  private start = 0;
  private follow = true;
  private fresh = 0;
  height: number;
  readonly maxLines: number;

  constructor(o: ViewportOptions) {
    this.height = Math.max(1, o.height);
    this.maxLines = Math.max(1, o.maxLines ?? 10_000);
  }

  get total(): number { return this.lines.length; }
  get offset(): number { return this.start; }
  get following(): boolean { return this.follow; }
  /** Lines appended while the viewport was not following the bottom. */
  get newLines(): number { return this.fresh; }

  append(lines: string[]): void {
    if (!lines.length) return;
    this.lines.push(...lines);
    if (this.lines.length > this.maxLines) {
      const drop = this.lines.length - this.maxLines;
      this.lines.splice(0, drop);
      this.start = Math.max(0, this.start - drop);
    }
    if (this.follow) this.toBottom();
    else this.fresh += lines.length;
  }

  /** Replace the whole buffer (used after a resize rewraps the transcript). */
  replace(lines: string[], o: { keepOffset?: boolean } = {}): void {
    const old = this.start;
    const wasFollowing = this.follow;
    this.lines = lines.length > this.maxLines ? lines.slice(-this.maxLines) : lines.slice();
    if (wasFollowing && !o.keepOffset) this.toBottom();
    else { this.start = old; this.clamp(); }
  }

  resize(height: number): void {
    this.height = Math.max(1, height);
    if (this.follow) this.toBottom();
    else this.clamp();
  }

  scrollBy(delta: number): void {
    this.start += delta;
    this.afterManual();
  }

  pageUp(): void { this.scrollBy(-Math.max(1, this.height - 1)); }
  pageDown(): void { this.scrollBy(Math.max(1, this.height - 1)); }
  home(): void { this.start = 0; this.afterManual(); }
  end(): void { this.toBottom(); }

  visible(): string[] { return this.lines.slice(this.start, this.start + this.height); }

  private toBottom(): void {
    this.start = Math.max(0, this.lines.length - this.height);
    this.follow = true;
    this.fresh = 0;
  }

  private afterManual(): void {
    this.clamp();
    this.follow = this.start >= Math.max(0, this.lines.length - this.height);
    if (this.follow) this.fresh = 0;
  }

  private clamp(): void {
    this.start = Math.max(0, Math.min(this.start, Math.max(0, this.lines.length - this.height)));
  }
}

/** Truncate to a visible width (ANSI-free text). */
export function clipVisible(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  if (width <= 1) return '…';
  return text.slice(0, width - 1) + '…';
}
