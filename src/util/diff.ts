/** A small, dependency-free line diff (LCS based) used for change previews, /diff and /rewind. */

export type DiffOp = { type: ' ' | '-' | '+'; line: string };

export interface FileDiff {
  rel: string;
  /** Unified-diff text (empty when the file did not change). */
  text: string;
  added: number;
  removed: number;
  /** True when the content could not be compared as text. */
  binary?: boolean;
  /** Set when this is a newly created file (no previous content). */
  created?: boolean;
  /** Set when this is a deletion (no current content). */
  deleted?: boolean;
}

const MAX_DP_CELLS = 2_500_000;

function splitLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (text === '') return { lines: [], trailingNewline: false };
  const normalized = text.replace(/\r\n/g, '\n');
  const trailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

/** Too-large inputs: fall back to trimming the common prefix/suffix (still a useful preview). */
function coarseOps(a: string[], b: string[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: ' ', line: a[i]! });
  for (let i = start; i < endA; i++) ops.push({ type: '-', line: a[i]! });
  for (let i = start; i < endB; i++) ops.push({ type: '+', line: b[i]! });
  for (let i = endA; i < a.length; i++) ops.push({ type: ' ', line: a[i]! });
  return ops;
}

export function diffOps(aText: string, bText: string): DiffOp[] {
  const a = splitLines(aText);
  const b = splitLines(bText);
  const n = a.lines.length;
  const m = b.lines.length;
  if (n === 0 && m === 0) return [];
  if (n * m > MAX_DP_CELLS) return coarseOps(a.lines, b.lines);

  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a.lines[i] === b.lines[j]
        ? dp[(i + 1) * w + j + 1]! + 1
        : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a.lines[i] === b.lines[j]) { ops.push({ type: ' ', line: a.lines[i]! }); i++; j++; }
    else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) { ops.push({ type: '-', line: a.lines[i]! }); i++; }
    else { ops.push({ type: '+', line: b.lines[j]! }); j++; }
  }
  while (i < n) { ops.push({ type: '-', line: a.lines[i++]! }); }
  while (j < m) { ops.push({ type: '+', line: b.lines[j++]! }); }
  return ops;
}

export interface UnifiedOptions { context?: number; maxLines?: number; label?: string }

/** Render a unified diff with `@@` hunk headers; returns empty text when there is no change. */
export function unifiedDiff(aText: string, bText: string, opts: UnifiedOptions = {}): { text: string; added: number; removed: number } {
  const context = opts.context ?? 3;
  const maxLines = opts.maxLines ?? 800;
  const ops = diffOps(aText, bText);
  const added = ops.filter((o) => o.type === '+').length;
  const removed = ops.filter((o) => o.type === '-').length;
  if (!added && !removed) return { text: '', added: 0, removed: 0 };

  const changed: number[] = [];
  ops.forEach((o, i) => { if (o.type !== ' ') changed.push(i); });

  // Build ranges of [start, end) around changed lines, merged when they overlap.
  const ranges: Array<[number, number]> = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length, idx + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }

  // Line numbers at the start of each op.
  const aNo: number[] = [];
  const bNo: number[] = [];
  let an = 1;
  let bn = 1;
  for (const o of ops) {
    aNo.push(an);
    bNo.push(bn);
    if (o.type !== '+') an++;
    if (o.type !== '-') bn++;
  }

  const out: string[] = [`--- ${opts.label ?? 'a'}`, `+++ ${opts.label ?? 'b'}`];
  for (const [start, end] of ranges) {
    let aLen = 0;
    let bLen = 0;
    for (let k = start; k < end; k++) {
      if (ops[k]!.type !== '+') aLen++;
      if (ops[k]!.type !== '-') bLen++;
    }
    const aStart = start < ops.length ? aNo[start]! : an;
    const bStart = start < ops.length ? bNo[start]! : bn;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`);
    for (let k = start; k < end; k++) {
      if (out.length >= maxLines) { out.push('…[diff truncated]'); return { text: out.join('\n'), added, removed }; }
      const o = ops[k]!;
      out.push(`${o.type}${o.line}`);
    }
  }
  return { text: out.join('\n'), added, removed };
}

/** Compare two texts and return a fully described FileDiff. `before === undefined` means the file is new. */
export function fileDiff(rel: string, before: string | undefined, after: string | undefined, opts: UnifiedOptions = {}): FileDiff {
  if (before === undefined && after === undefined) return { rel, text: '', added: 0, removed: 0 };
  if (before === undefined) {
    const r = unifiedDiff('', after ?? '', { ...opts, label: `/dev/null → ${rel}` });
    return { rel, ...r, created: true };
  }
  if (after === undefined) {
    const r = unifiedDiff(before, '', { ...opts, label: `${rel} → /dev/null` });
    return { rel, ...r, deleted: true };
  }
  return { rel, ...unifiedDiff(before, after, { ...opts, label: rel }) };
}

export function diffStat(added: number, removed: number): string {
  const parts: string[] = [];
  if (added) parts.push(`+${added}`);
  if (removed) parts.push(`-${removed}`);
  return parts.join(' ') || '0';
}
