import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { isProtectedPath, resolvePath } from '../security/paths.js';
import { isBinaryFileSync, walk } from '../util/fsutil.js';

const STOP = new Set('the a an and or but for with from this that these those into onto have has had was were are is be been being can could should would will shall may might must not you your our their his her its what when where which who whom how why please make create add write fix update change modify implement use using file files code project need want about just also all any some more than then them they there here very'.split(' '));

export function extractKeywords(prompt: string): string[] {
  const words = prompt.toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) ?? [];
  const uniq = [...new Set(words.filter((w) => !STOP.has(w)))];
  // identifiers (camel/snake) are most informative; split camelCase too
  const camel = (prompt.match(/\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/g) ?? []).flatMap((w) => [w.toLowerCase(), ...w.split(/(?=[A-Z])/).map((x) => x.toLowerCase())]);
  return [...new Set([...camel, ...uniq])].filter((w) => w.length > 2 && !STOP.has(w)).slice(0, 12);
}

/** Paths mentioned as @path or that look like file paths in the prompt. */
export function extractFileMentions(prompt: string): string[] {
  const out = new Set<string>();
  for (const m of prompt.matchAll(/(?:^|\s)@([^\s@]+)/g)) out.add(m[1]!.replace(/[.,;:)]+$/, ''));
  return [...out];
}

export interface RetrievedFile { rel: string; excerpt: string; reason: string }

export async function retrieveRelevantFiles(
  workspace: string, prompt: string, opts: { topK: number; protectedPatterns: string[]; extraAllowed: string[] },
): Promise<RetrievedFile[]> {
  const results: RetrievedFile[] = [];
  const seen = new Set<string>();
  const excerptOf = async (abs: string, maxLines = 80, maxChars = 5000): Promise<string | undefined> => {
    try {
      const st = await fs.stat(abs);
      if (!st.isFile() || st.size > 1_000_000 || isBinaryFileSync(abs)) return undefined;
      const lines = (await fs.readFile(abs, 'utf8')).split('\n');
      let text = lines.slice(0, maxLines).join('\n');
      if (text.length > maxChars) text = text.slice(0, maxChars);
      return lines.length > maxLines || text.length >= maxChars ? text + '\n…[excerpt truncated]' : text;
    } catch { return undefined; }
  };

  // 1. explicit @mentions (always included, subject to the same boundary + protection rules)
  for (const mention of extractFileMentions(prompt)) {
    try {
      const r = resolvePath(workspace, mention, opts.extraAllowed);
      if (isProtectedPath(r.rel, opts.protectedPatterns) || seen.has(r.rel)) continue;
      const ex = await excerptOf(r.abs, 400, 16000);
      if (ex) { seen.add(r.rel); results.push({ rel: r.rel, excerpt: ex, reason: 'mentioned with @' }); }
    } catch { /* outside workspace or missing */ }
  }

  // 2. keyword relevance over file names and contents
  const kws = extractKeywords(prompt);
  if (opts.topK > 0 && kws.length) {
    const files = await walk({ root: workspace, maxFiles: 3000 });
    const scored: Array<{ rel: string; abs: string; score: number }> = [];
    for (const f of files) {
      if (seen.has(f.rel) || isProtectedPath(f.rel, opts.protectedPatterns)) continue;
      const lower = f.rel.toLowerCase();
      let score = 0;
      for (const k of kws) if (lower.includes(k)) score += 3;
      if (score === 0 && scored.length > 600) continue;
      try {
        const st = await fs.stat(f.abs);
        if (st.size > 200_000 || isBinaryFileSync(f.abs)) continue;
        const text = (await fs.readFile(f.abs, 'utf8')).toLowerCase();
        for (const k of kws) { const c = text.split(k).length - 1; score += Math.min(c, 5); }
      } catch { continue; }
      if (score >= 3) scored.push({ rel: f.rel, abs: f.abs, score });
    }
    scored.sort((a, b) => b.score - a.score);
    for (const s of scored.slice(0, opts.topK)) {
      const ex = await excerptOf(s.abs);
      if (ex) results.push({ rel: s.rel, excerpt: ex, reason: `keyword match (score ${s.score})` });
    }
  }
  return results;
}

export function formatRetrieved(files: RetrievedFile[]): string {
  if (!files.length) return '';
  return '\n\n<relevant_files note="Auto-selected excerpts; may be incomplete. Use read_file for full content.">\n' +
    files.map((f) => `<file path="${f.rel}" reason="${f.reason}">\n${f.excerpt}\n</file>`).join('\n') + '\n</relevant_files>';
}
export { resolve };
