import chalk from 'chalk';
import { TranscriptViewport, wrapAnsi } from './viewport.js';
import { clipAnsi, GREEN, YELLOW } from './theme.js';

export interface PagerKey {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export interface PagerOptions {
  title?: string;
  /** Refreshed on every key: lines appended while the pager is open are counted, not scrolled to. */
  source?: () => string[];
}

/**
 * Full-screen, scrollable transcript viewer drawn in the alternate screen buffer.
 * The visible window is a TranscriptViewport: appending new lines while the user reads
 * older output never moves the viewport, and a resize rewraps and keeps the position.
 */
export class Pager {
  private vp: TranscriptViewport;
  private logical: string[];
  private width: number;
  private height: number;
  private entered = false;
  private readonly title: string;

  constructor(private out: NodeJS.WriteStream, lines: string[], private o: PagerOptions = {}) {
    this.logical = lines;
    this.title = o.title ?? 'TAMAS conversation history';
    this.width = Math.max(20, out.columns ?? 80);
    this.height = Math.max(4, out.rows ?? 24);
    this.vp = new TranscriptViewport({ height: this.contentHeight(), maxLines: 20_000 });
    this.rewrap(false);
    this.vp.end();
  }

  get offset(): number { return this.vp.offset; }
  get following(): boolean { return this.vp.following; }
  get total(): number { return this.vp.total; }

  private contentHeight(): number { return Math.max(1, this.height - 2); }

  private rewrap(keepOffset: boolean): void {
    const wrapped = this.logical.flatMap((l) => wrapAnsi(l, Math.max(10, this.width - 1)));
    this.vp.replace(wrapped, { keepOffset });
  }

  /** Pull new transcript lines (streaming may continue while the pager is open). */
  private refresh(): void {
    if (!this.o.source) return;
    const next = this.o.source();
    const last = this.logical[this.logical.length - 1];
    if (next.length === this.logical.length && next[next.length - 1] === last) return;
    const width = Math.max(10, this.width - 1);
    if (next.length > this.logical.length) {
      // Append incrementally so "N new" is counted while the user is not following the bottom.
      const added = next.slice(this.logical.length);
      this.logical = next;
      this.vp.append(added.flatMap((l) => wrapAnsi(l, width)));
    } else {
      this.logical = next;
      this.rewrap(true);
    }
  }

  enter(): void {
    if (this.entered) return;
    this.entered = true;
    this.out.write('\u001b[?1049h\u001b[?25l');
    this.render();
  }

  exit(): void {
    if (!this.entered) return;
    this.entered = false;
    this.out.write('\u001b[?25h\u001b[?1049l');
  }

  resize(width: number, height: number): void {
    this.width = Math.max(20, width);
    this.height = Math.max(4, height);
    this.vp.resize(this.contentHeight());
    this.rewrap(true);
  }

  /** Returns false when the pager should close. */
  handleKey(key: PagerKey | undefined): boolean {
    if (!key) return true;
    this.refresh();
    if (key.ctrl && key.name === 'c') return false;
    if (key.name === 'escape') return false;
    const seq = key.sequence ?? '';
    // Single-character shortcuts: prefer the raw sequence (shift+G arrives as name "g").
    const ch = !key.ctrl && !key.meta ? (seq.length === 1 ? seq : key.name?.length === 1 ? key.name : '') : '';
    if (ch === 'q') return false;
    switch (key.name) {
      case 'up': this.vp.scrollBy(-1); return true;
      case 'down': this.vp.scrollBy(1); return true;
      case 'pageup': this.vp.pageUp(); return true;
      case 'pagedown': this.vp.pageDown(); return true;
      case 'home': this.vp.home(); return true;
      case 'end': this.vp.end(); return true;
    }
    if (ch === 'k') this.vp.scrollBy(-1);
    else if (ch === 'j') this.vp.scrollBy(1);
    else if (ch === 'g') this.vp.home();
    else if (ch === 'G') this.vp.end();
    else if (ch === ' ') this.vp.pageDown();
    else if (ch === 'b') this.vp.pageUp();
    return true;
  }

  render(): void {
    if (!this.entered) return;
    this.refresh();
    const w = this.width;
    const pos = this.vp.total > this.contentHeight() ? ` ${Math.min(this.vp.total, this.vp.offset + this.contentHeight())}/${this.vp.total}` : '';
    const state = this.vp.following ? chalk.hex(GREEN)('following') : this.vp.newLines ? chalk.hex(YELLOW)(`+${this.vp.newLines} new`) : chalk.dim('paused');
    const header = chalk.bold(` ${this.title}`) + chalk.dim(' · ') + state + chalk.dim(pos);
    const footer = chalk.dim(' ↑/↓ scroll · PgUp/PgDn · g/G top/bottom · q close');
    const content = this.vp.visible();
    let frame = '\u001b[H';
    frame += clipAnsi(header, w - 1) + '\u001b[K\n';
    for (let i = 0; i < this.contentHeight(); i++) frame += (content[i] ?? '') + '\u001b[K\n';
    frame += clipAnsi(footer, w - 1) + '\u001b[K';
    // Synchronized output avoids flicker on terminals that support mode 2026; others ignore it.
    this.out.write('\u001b[?2026h' + frame + '\u001b[?2026l');
  }
}
