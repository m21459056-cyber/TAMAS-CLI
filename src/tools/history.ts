import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { backupsDir } from '../config/paths.js';
import { fileDiff, type FileDiff } from '../util/diff.js';
import { TamasError } from '../util/errors.js';

const MAX_BACKUP_BYTES = 20 * 1024 * 1024;

export type ChangeOp = 'write' | 'edit' | 'delete';

export interface ChangeRecord {
  /** 1-based position in the journal. */
  n: number;
  rel: string;
  abs: string;
  op: ChangeOp;
  /** Whether the file existed before this change (false => the change created it). */
  existed: boolean;
  /** Absolute path of the stored pre-change copy, when one was made. */
  backup?: string;
  /** Conversation turn (runTurn call) this change belongs to. */
  turn: number;
  at: string;
}

const sanitize = (rel: string): string => rel.replace(/[^A-Za-z0-9._-]/g, '_').slice(-120);

/**
 * Journals the agent's file changes and keeps a content-addressed copy of the previous state,
 * so a change can be reviewed (/diff), undone one step at a time (/undo) or reverted by turn (/rewind).
 *
 * Backups live under the data directory (never inside the project) and are never pruned
 * automatically, so an accidental revert can be inspected afterwards.
 */
export class FileHistory {
  private entries: ChangeRecord[] = [];
  private n = 0;
  private turn = 0;
  private seq = 0;
  private readonly dir: string;

  constructor(private runId: string = 'run', dir?: string) {
    this.dir = dir ?? join(backupsDir(), runId);
  }

  /** Start a new conversation turn; changes recorded afterwards belong to it. */
  beginTurn(): number { return ++this.turn; }
  get currentTurn(): number { return this.turn; }

  async record(abs: string, rel: string, op: ChangeOp): Promise<void> {
    let existed = false;
    let backup: string | undefined;
    try {
      const st = await fs.stat(abs);
      if (st.isFile()) {
        existed = true;
        // Oversized files are journaled without a backup: undo then refuses instead of deleting
        // content it could not save.
        if (st.size < MAX_BACKUP_BYTES) {
          await fs.mkdir(this.dir, { recursive: true });
          const content = await fs.readFile(abs);
          const hash = createHash('sha1').update(content).digest('hex').slice(0, 16);
          backup = join(this.dir, `${String(this.seq++).padStart(4, '0')}-${hash}-${sanitize(rel)}`);
          await fs.writeFile(backup, content);
        }
      }
    } catch { /* file does not exist yet (creation) or is unreadable */ }
    this.entries.push({ n: ++this.n, abs, rel, op, existed, backup, turn: this.turn, at: new Date().toISOString() });
  }

  get size(): number { return this.entries.length; }
  get empty(): boolean { return this.entries.length === 0; }
  list(): Array<{ rel: string; op: string; turn: number }> { return this.entries.map((e) => ({ rel: e.rel, op: e.op, turn: e.turn })); }
  changes(): ChangeRecord[] { return this.entries.map((e) => ({ ...e })); }

  private async revert(e: ChangeRecord): Promise<string> {
    if (e.existed) {
      if (!e.backup) throw new TamasError(`Cannot restore ${e.rel}: its previous version was too large to checkpoint.`);
      await fs.mkdir(join(e.abs, '..'), { recursive: true });
      try { await fs.copyFile(e.backup, e.abs); } catch (err) { throw new TamasError(`Cannot restore ${e.rel}: ${(err as Error).message}`); }
      return `Restored ${e.rel} (undid ${e.op})`;
    }
    await fs.rm(e.abs, { force: true, recursive: true });
    return `Removed ${e.rel} (undid creation)`;
  }

  /** Revert the most recent change. Returns a description, or undefined when nothing to undo. */
  async undo(): Promise<string | undefined> {
    const e = this.entries[this.entries.length - 1];
    if (!e) return undefined;
    const msg = await this.revert(e);
    this.entries.pop();
    return msg;
  }

  /**
   * Revert whole turns of agent changes. `turns` defaults to the most recent turn that actually
   * changed something; pass Infinity to revert every change of this run.
   * Returns human-readable descriptions in chronological order.
   */
  async rewind(turns = 1): Promise<string[]> {
    if (!this.entries.length) return [];
    const lastTurn = Math.max(...this.entries.map((e) => e.turn));
    const target = turns === Infinity ? -Infinity : lastTurn - Math.max(1, turns) + 1;
    const out: string[] = [];
    while (this.entries.length && this.entries[this.entries.length - 1]!.turn >= target) {
      const e = this.entries[this.entries.length - 1]!;
      const msg = await this.revert(e);
      this.entries.pop();
      out.push(msg);
    }
    return out.reverse();
  }

  /** Unified diff of every file this run touched, compared with its state before the first change. */
  async diff(onlyRel?: string): Promise<FileDiff[]> {
    const first = new Map<string, ChangeRecord>();
    for (const e of this.entries) if (!first.has(e.rel)) first.set(e.rel, e);
    const rels = onlyRel ? [onlyRel] : [...first.keys()];
    const out: FileDiff[] = [];
    for (const rel of rels) {
      const e = first.get(rel);
      if (!e) continue;
      let before: string | undefined;
      if (e.existed && e.backup) before = await fs.readFile(e.backup, 'utf8').catch(() => undefined);
      let after: string | undefined;
      try {
        const st = await fs.stat(e.abs);
        if (st.isFile()) {
          const buf = await fs.readFile(e.abs);
          if (buf.includes(0)) { out.push({ rel, text: '', added: 0, removed: 0, binary: true }); continue; }
          after = buf.toString('utf8');
        }
      } catch { /* deleted */ }
      const d = fileDiff(rel, before, after);
      if (d.text || d.created || d.deleted) out.push(d);
    }
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
  }
}
