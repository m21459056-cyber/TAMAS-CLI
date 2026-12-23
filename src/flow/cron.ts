/** Minimal five-field cron matching (minute hour day-of-month month day-of-week). */
export interface ParsedCron { fields: Array<Set<number>>; domRestricted: boolean; dowRestricted: boolean }

const RANGES: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function parseField(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    if (!part) throw new Error(`Invalid cron field "${text}"`);
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step "${part}"`);
    let lo = min;
    let hi = max;
    if (range !== '*') {
      const m = /^(\d+)(?:-(\d+))?$/.exec(range!);
      if (!m) throw new Error(`Invalid cron value "${range}"`);
      lo = Number(m[1]);
      hi = m[2] === undefined ? Number(m[1]) : Number(m[2]);
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`Cron value out of range: "${part}" (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron expressions need five fields: minute hour day month weekday');
  return {
    fields: parts.map((p, i) => parseField(p, RANGES[i]![0], RANGES[i]![1])),
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

export function cronMatches(expr: string, date: Date): boolean {
  let parsed: ParsedCron;
  try { parsed = parseCron(expr); } catch { return false; }
  const [minute, hour, dom, month, dow] = parsed.fields as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (!minute.has(date.getMinutes()) || !hour.has(date.getHours()) || !month.has(date.getMonth() + 1)) return false;
  const dayOfWeek = date.getDay();
  // Standard cron: when both day fields are restricted, either may match.
  if (parsed.domRestricted && parsed.dowRestricted) return dom.has(date.getDate()) || dow.has(dayOfWeek);
  return dom.has(date.getDate()) && dow.has(dayOfWeek);
}

export function describeCron(expr: string): string {
  try { parseCron(expr); return expr; } catch (e) { return `invalid (${(e as Error).message})`; }
}
