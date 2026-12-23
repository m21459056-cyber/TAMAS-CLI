import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globalSkillsDir, projectDirName } from '../config/paths.js';
import type { SkillInfo } from '../tools/types.js';

export const BUILTIN_SKILLS_DIR = fileURLToPath(new URL('../../skills/', import.meta.url));
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function parseSkillFile(text: string, fallbackName: string): { name: string; description: string; instructions: string } {
  let meta: Record<string, string> = {};
  let body = text.replace(/^\uFEFF/, '');
  const m = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (m) {
    body = body.slice(m[0].length);
    let lastKey = '';
    for (const line of m[1]!.split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
      if (kv) {
        lastKey = kv[1]!.toLowerCase();
        const v = kv[2]!.trim().replace(/^(['"])(.*)\1$/, '$2');
        meta[lastKey] = v === '>' || v === '|' ? '' : v;
      } else if (lastKey && line.trim()) meta[lastKey] = `${meta[lastKey] ?? ''} ${line.trim()}`.trim();
    }
  }
  const firstPara = body.trim().split(/\n\s*\n/)[0]?.replace(/^#+\s*/, '').replace(/\s+/g, ' ').slice(0, 200) ?? '';
  return { name: meta.name || fallbackName, description: meta.description || firstPara, instructions: body.trim() };
}

function loadDir(dir: string, source: string, out: Map<string, SkillInfo>, errors: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    const p = join(dir, entry);
    try {
      let file: string | undefined;
      let fallback = entry;
      let skillDir: string | undefined;
      if (statSync(p).isDirectory()) { file = join(p, 'SKILL.md'); skillDir = p; if (!existsSync(file)) continue; }
      else if (extname(entry).toLowerCase() === '.md') { file = p; fallback = basename(entry, extname(entry)); }
      if (!file) continue;
      const s = parseSkillFile(readFileSync(file, 'utf8'), fallback);
      if (!NAME_RE.test(s.name)) { errors.push(`${file}: invalid skill name "${s.name}"`); continue; }
      if (!s.instructions) { errors.push(`${file}: empty skill`); continue; }
      out.set(s.name.toLowerCase(), { ...s, source, dir: skillDir });
    } catch (e) { errors.push(`${p}: ${(e as Error).message}`); }
  }
}

/** Skills: builtin < global (~/.config/tamas/skills) < project (.tamas/skills). Later sources override earlier ones. */
export class SkillRegistry {
  private skills = new Map<string, SkillInfo>();
  public errors: string[] = [];
  constructor(private workspace: string, private builtinDir = BUILTIN_SKILLS_DIR) { this.reload(); }

  reload(): void {
    this.skills.clear();
    this.errors = [];
    loadDir(this.builtinDir, 'builtin', this.skills, this.errors);
    loadDir(globalSkillsDir(), 'global', this.skills, this.errors);
    loadDir(join(this.workspace, projectDirName, 'skills'), 'project', this.skills, this.errors);
  }
  list(): SkillInfo[] { return [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name)); }
  get(name: string): SkillInfo | undefined { return this.skills.get(name.toLowerCase()); }
}
