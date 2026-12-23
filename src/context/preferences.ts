import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { preferencesFile, projectDirName } from '../config/paths.js';
import { atomicWriteFileSync } from '../util/fsutil.js';

interface PrefData { notes: string[] }

function read(file: string): PrefData {
  try { if (existsSync(file)) { const d = JSON.parse(readFileSync(file, 'utf8')) as PrefData; return { notes: Array.isArray(d.notes) ? d.notes : [] }; } } catch { /* corrupt */ }
  return { notes: [] };
}

/** Persistent notes: user-level (global) and project-level (.tamas/memory.json). */
export class Preferences {
  private projectFile: string;
  constructor(workspace: string) { this.projectFile = join(workspace, projectDirName, 'memory.json'); }

  list(scope: 'user' | 'project'): string[] { return read(scope === 'user' ? preferencesFile() : this.projectFile).notes; }
  all(): Array<{ scope: 'user' | 'project'; note: string }> {
    return [...this.list('user').map((note) => ({ scope: 'user' as const, note })), ...this.list('project').map((note) => ({ scope: 'project' as const, note }))];
  }
  add(note: string, scope: 'user' | 'project' = 'user'): void {
    const file = scope === 'user' ? preferencesFile() : this.projectFile;
    const d = read(file);
    const n = note.trim();
    if (!n || d.notes.includes(n)) return;
    d.notes.push(n.slice(0, 500));
    atomicWriteFileSync(file, JSON.stringify(d, null, 2) + '\n');
  }
  /** Remove the nth note of the combined list (1-based, as shown by all()). */
  remove(index: number): boolean {
    const all = this.all();
    const target = all[index - 1];
    if (!target) return false;
    const file = target.scope === 'user' ? preferencesFile() : this.projectFile;
    const d = read(file);
    const i = d.notes.indexOf(target.note);
    if (i < 0) return false;
    d.notes.splice(i, 1);
    atomicWriteFileSync(file, JSON.stringify(d, null, 2) + '\n');
    return true;
  }
}
