import { createInterface, type Interface } from 'node:readline';
import chalk from 'chalk';
import type { ActionRequest, ApprovalPrompt, PromptChoice } from '../security/permissions.js';
import { GREEN, YELLOW } from './theme.js';
import { CommandMenu, menuKeyAction, visibleWidth, type CommandMenuItem, type MenuKey } from './command-menu.js';
import { Pager } from './pager.js';

export interface LineReaderOptions {
  completer?: (line: string) => [string[], string];
  history?: string[];
  out?: NodeJS.WriteStream;
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  /** Candidates for the inline slash-command menu (commands + skills). */
  suggest?: (line: string) => CommandMenuItem[];
  /** Lines shown by the Ctrl+O history pager (persistent conversation, not the terminal buffer). */
  historyView?: () => string[];
  /** True while an agent turn is running: typing is ignored, Ctrl+O is deferred, Ctrl+C still aborts. */
  busy?: () => boolean;
}

/** Line input that works both interactively (readline) and with piped stdin (pre-read queue). */
export class LineReader {
  private rl?: Interface;
  private queue: string[] = [];
  private piped: boolean;
  private closed = false;
  private hasQueue = false;
  private pending?: (v: string | undefined) => void;
  private muted = false;
  private curPrompt = '';
  private sigint?: () => void;
  private menu?: CommandMenu;
  private menuActive = false;
  private menuLines = 0;
  private pager?: Pager;
  private resizeHandler?: () => void;
  public readonly out: NodeJS.WriteStream;
  private input: NodeJS.ReadableStream & { isTTY?: boolean };

  constructor(private opts: LineReaderOptions = {}) {
    this.out = opts.out ?? process.stdout;
    this.input = opts.input ?? process.stdin;
    this.piped = !this.input.isTTY;
  }
  get interactive(): boolean { return !this.piped; }
  /** True when answers can be obtained: a real terminal, or piped stdin that was read into the queue. */
  get canAsk(): boolean { return !this.piped || this.hasQueue; }

  async init(skipRead = false): Promise<void> {
    if (this.piped) {
      if (skipRead) return;
      let data = '';
      this.input.setEncoding?.('utf8');
      for await (const chunk of this.input as AsyncIterable<string>) data += chunk;
      this.queue = data.split(/\r?\n/);
      if (this.queue[this.queue.length - 1] === '') this.queue.pop();
      this.hasQueue = true;
      return;
    }
    this.rl = createInterface({ input: this.input as NodeJS.ReadableStream, output: this.out, terminal: true, completer: this.opts.completer, history: this.opts.history, historySize: 500, prompt: '' });
    const rl = this.rl as unknown as { _writeToOutput?: (s: string) => void };
    const orig = rl._writeToOutput?.bind(this.rl);
    if (orig) rl._writeToOutput = (s: string): void => { if (this.muted && !s.includes(this.curPrompt)) return; orig(s); };
    this.rl.on('close', () => { this.closed = true; this.pending?.(undefined); });
    this.rl.on('SIGINT', () => this.sigint?.());
    this.installMenuKeys();
  }

  onSigint(cb: () => void): void { this.sigint = cb; }
  get history(): string[] { return ((this.rl as unknown as { history?: string[] })?.history ?? []).slice(); }

  /** Drop the just-answered line from readline history (readline stores the newest entry first). */
  private forgetLastHistory(answer: string): void {
    const h = (this.rl as unknown as { history?: string[] })?.history;
    if (!h?.length) return;
    if (h[0] === answer) h.shift();
    else {
      const i = h.indexOf(answer);
      if (i >= 0) h.splice(i, 1);
    }
  }

  // ---------- inline slash-command menu (rendered above the prompt) ----------

  /** Intercept only the keys the menu needs; everything else stays with readline. */
  private installMenuKeys(): void {
    if (!this.rl || (!this.opts.suggest && !this.opts.historyView)) return;
    const rl = this.rl as unknown as { _ttyWrite?: (s: string, key?: MenuKey) => void };
    const orig = rl._ttyWrite?.bind(this.rl);
    if (!orig) return;

    rl._ttyWrite = (s: string, key?: MenuKey): void => {
      // The history pager owns every key while it is open.
      if (this.pager) {
        if (!this.pager.handleKey(key)) this.disposePager(true);
        else this.pager.render();
        return;
      }
      if (key?.ctrl && key.name === 'o' && this.opts.historyView && !this.muted && !this.menu?.open && !this.opts.busy?.()) {
        this.openPager();
        return;
      }
      // While a turn streams there is no visible prompt: typing would echo into a hidden
      // buffer, so ignore it. Ctrl+C still interrupts, Ctrl+O waits for the turn to end.
      if (!this.pending && this.opts.busy?.()) {
        if (key?.ctrl && key.name === 'c') orig(s, key);
        return;
      }
      if (this.menuActive) {
        // A lone Esc is held by readline's key parser until the next byte arrives, which turns
        // "Esc then l" into meta-l. While the menu is open, treat that as Esc + the typed text.
        if (this.menu?.open && key?.meta) {
          const seq = key.sequence ?? s;
          if (seq.startsWith('\u001b') && seq.length > 1) {
            this.menu.close();
            this.drawMenu();
            orig(seq.slice(1), undefined);
            return;
          }
        }
        const action = menuKeyAction(!!this.menu?.open, key);
        if (action === 'up') { this.menu!.move(-1); this.drawMenu(); return; }
        if (action === 'down') { this.menu!.move(1); this.drawMenu(); return; }
        if (action === 'close') { this.menu!.close(); this.drawMenu(); return; }
        if (action === 'complete') { this.applyCompletion(false); return; }
        if (action === 'select') {
          if (this.menu!.current) { this.applyCompletion(true); orig(s, key); return; }
          this.menu!.close();
          this.drawMenu();
          orig(s, key);
          return;
        }
      }
      orig(s, key);
      if (!this.menuActive) return;
      if (key?.name === 'return' || key?.name === 'enter' || (key?.ctrl && (key.name === 'c' || key.name === 'd'))) {
        this.menu?.close();
        return;
      }
      this.syncMenu();
    };
  }

  /** Recompute suggestions from the current buffer and repaint. */
  private syncMenu(): void {
    if (!this.rl || !this.menuActive || !this.opts.suggest) return;
    const line = this.rl.line;
    if (!line.startsWith('/') || /\s/.test(line)) {
      if (this.menu?.open) { this.menu.close(); this.drawMenu(); }
      return;
    }
    if (!this.menu) this.menu = new CommandMenu();
    this.menu.update(line, this.opts.suggest(line));
    this.drawMenu();
  }

  /** Apply the highlighted suggestion; `submit` leaves the trailing space out so Enter runs it. */
  private applyCompletion(submit: boolean): void {
    const text = this.menu?.completion(!submit) ?? '';
    if (!text || !this.rl) { this.menu?.close(); this.drawMenu(); return; }
    const rl = this.rl as unknown as { line: string; cursor: number };
    rl.line = text;
    rl.cursor = text.length;
    this.menu!.close();
    this.drawMenu();
  }

  /** Open the scrollable conversation history in the alternate screen. */
  private openPager(): void {
    if (!this.opts.historyView) return;
    this.pager = new Pager(this.out, this.opts.historyView(), { source: this.opts.historyView });
    this.resizeHandler = (): void => {
      this.pager?.resize(this.out.columns ?? 80, this.out.rows ?? 24);
      this.pager?.render();
    };
    (this.out as unknown as NodeJS.EventEmitter).on('resize', this.resizeHandler);
    this.pager.enter();
  }

  private disposePager(redraw: boolean): void {
    if (this.resizeHandler) (this.out as unknown as NodeJS.EventEmitter).removeListener('resize', this.resizeHandler);
    this.resizeHandler = undefined;
    this.pager?.exit();
    this.pager = undefined;
    if (redraw && !this.closed) this.rl?.prompt(true);
  }

  /** Repaint the menu lines above the prompt, keeping the cursor inside the input line. */
  private drawMenu(): void {
    const rl = this.rl;
    if (!rl || !this.menuActive) return;
    const cols = Math.max(20, this.out.columns ?? 80);
    const lines = this.menu?.open ? this.menu.render(cols) : [];
    const cursor = (rl as unknown as { cursor: number }).cursor;
    const row = Math.floor((visibleWidth(this.curPrompt) + cursor) / cols);
    this.out.write('\r');
    const up = this.menuLines + row;
    if (up > 0) this.out.write(`\u001b[${up}A`);
    this.out.write('\u001b[J');
    this.menuLines = 0;
    if (lines.length) {
      this.out.write(lines.join('\n') + '\n');
      this.menuLines = lines.length;
    }
    rl.setPrompt(this.curPrompt);
    rl.prompt(true);
  }

  ask(prompt: string, o: { secret?: boolean; menu?: boolean } = {}): Promise<string | undefined> {
    if (this.piped) {
      const line = this.queue.shift();
      this.out.write(prompt + (line ?? '') + '\n');
      return Promise.resolve(line);
    }
    if (this.closed || !this.rl) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.pending = resolve;
      this.curPrompt = prompt;
      this.muted = !!o.secret;
      this.menuActive = !!o.menu && !o.secret && !!this.opts.suggest;
      if (this.menuActive) this.rl!.setPrompt(prompt);
      this.rl!.question(prompt, (ans) => {
        this.muted = false;
        this.menuActive = false;
        this.menu?.close();
        if (o.secret) {
          // readline records every answered question in its history; a hidden secret
          // (API key, token) must never be persisted to the input-history file or be
          // reachable with the up arrow afterwards.
          this.forgetLastHistory(ans);
          this.out.write('\n');
        }
        this.pending = undefined;
        resolve(ans);
      });
    });
  }

  /** Release a pending question (e.g. an approval prompt) with an empty answer; used when the user presses Ctrl+C. */
  cancelPending(): boolean {
    if (!this.pending || !this.rl) return false;
    this.rl.write(null as unknown as string, { ctrl: true, name: 'u' });
    this.rl.write('\n');
    return true;
  }

  close(): void {
    this.closed = true;
    this.disposePager(false);
    this.rl?.close();
  }
}

const colorPreview = (line: string): string =>
  line.startsWith('+ ') ? chalk.hex(GREEN)(line) : line.startsWith('- ') ? chalk.red(line) : line.startsWith('$ ') ? chalk.hex(YELLOW)(line) : chalk.dim(line);

export function makeApprovalPrompt(reader: LineReader, beforePrompt?: () => void): ApprovalPrompt {
  return async (req: ActionRequest, canRemember: boolean): Promise<PromptChoice> => {
    beforePrompt?.();
    const o = reader.out;
    const bar = chalk.hex(YELLOW)('│');
    o.write(`\n  ${chalk.hex(YELLOW)('┌')} ${chalk.bold.hex(YELLOW)('Permission required')} ${chalk.dim('—')} ${chalk.bold(req.title)}\n`);
    if (req.target) o.write(`  ${bar} ${chalk.cyan(req.target)}\n`);
    if (req.preview) for (const l of req.preview.split('\n').slice(0, 30)) o.write(`  ${bar} ${colorPreview(l)}\n`);
    if (req.warning || req.protected) o.write(`  ${bar} ${chalk.red('⚠ ' + (req.warning ?? 'Protected file'))}\n`);
    o.write(`  ${chalk.hex(YELLOW)('└')} ${chalk.dim(canRemember ? '[y] allow once   [a] always this session   [N] deny   or type a reason' : '[y] allow once   [N] deny   or type a reason')}\n`);
    const ans = ((await reader.ask(`  ${chalk.hex(YELLOW)('▶')} Allow? `)) ?? 'n').trim();
    const low = ans.toLowerCase();
    if (low === 'y' || low === 'yes') return { choice: 'yes' };
    if ((low === 'a' || low === 'always') && canRemember) return { choice: 'always' };
    if (low === 'a' || low === 'always') return { choice: 'yes' };
    if (low === '' || low === 'n' || low === 'no') return { choice: 'no' };
    return { choice: 'no', feedback: ans };
  };
}
