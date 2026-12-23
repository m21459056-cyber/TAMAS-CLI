/**
 * A small, safe expression language for flow templates and conditions.
 * No `eval`, no `Function` — a hand-written tokenizer and Pratt parser over JSON values.
 *
 * Supported: literals (string, number, true/false/null), arrays, objects, paths (`$json.a[0]`),
 * `! - + * / %`, comparisons, `&& ||`, parentheses, and a fixed set of pure functions.
 */

export class ExpressionError extends Error {
  constructor(message: string) { super(message); this.name = 'ExpressionError'; }
}

export type Value = unknown;
export type Context = Record<string, Value>;

type Token = { type: 'num' | 'str' | 'ident' | 'op' | 'punc'; value: string; at: number };

const OPS = ['===', '!==', '==', '!=', '>=', '<=', '&&', '||', '>', '<', '!', '+', '-', '*', '/', '%'];
const PUNC = new Set(['(', ')', '[', ']', '{', '}', ',', '.', ':']);

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new ExpressionError(`Invalid number at ${i}`);
      out.push({ type: 'num', value: m[0], at: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let j = i + 1;
      let s = '';
      while (j < src.length && src[j] !== quote) {
        if (src[j] === '\\') { s += src[j + 1] ?? ''; j += 2; continue; }
        s += src[j];
        j++;
      }
      if (j >= src.length) throw new ExpressionError(`Unterminated string at ${i}`);
      out.push({ type: 'str', value: s, at: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!;
      out.push({ type: 'ident', value: m[0], at: i });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) { out.push({ type: 'op', value: op, at: i }); i += op.length; continue; }
    if (PUNC.has(c)) { out.push({ type: 'punc', value: c, at: i }); i++; continue; }
    throw new ExpressionError(`Unexpected character "${c}" at ${i}`);
  }
  return out;
}

const FUNCTIONS: Record<string, (args: Value[]) => Value> = {
  len: (a) => (Array.isArray(a[0]) ? a[0].length : typeof a[0] === 'string' ? a[0].length : a[0] && typeof a[0] === 'object' ? Object.keys(a[0] as object).length : 0),
  json: (a) => a[0],
  string: (a) => (a[0] === undefined || a[0] === null ? '' : typeof a[0] === 'string' ? a[0] : JSON.stringify(a[0])),
  number: (a) => Number(a[0]),
  bool: (a) => Boolean(a[0]),
  lower: (a) => String(a[0] ?? '').toLowerCase(),
  upper: (a) => String(a[0] ?? '').toUpperCase(),
  trim: (a) => String(a[0] ?? '').trim(),
  keys: (a) => (a[0] && typeof a[0] === 'object' && !Array.isArray(a[0]) ? Object.keys(a[0] as object) : []),
  values: (a) => (a[0] && typeof a[0] === 'object' && !Array.isArray(a[0]) ? Object.values(a[0] as object) : []),
  sum: (a) => (Array.isArray(a[0]) ? a[0].reduce<number>((n, v) => n + (typeof v === 'number' ? v : 0), 0) : 0),
  min: (a) => Math.min(...a.map(Number)),
  max: (a) => Math.max(...a.map(Number)),
  includes: (a) => (Array.isArray(a[0]) ? a[0].includes(a[1]) : String(a[0] ?? '').includes(String(a[1] ?? ''))),
  startsWith: (a) => String(a[0] ?? '').startsWith(String(a[1] ?? '')),
  endsWith: (a) => String(a[0] ?? '').endsWith(String(a[1] ?? '')),
  coalesce: (a) => a.find((v) => v !== undefined && v !== null && v !== ''),
  now: () => new Date().toISOString(),
  timestamp: () => Date.now(),
  round: (a) => Math.round(Number(a[0])),
};

class Parser {
  private i = 0;
  constructor(private tokens: Token[], private src: string, private ctx: Context) {}

  private peek(): Token | undefined { return this.tokens[this.i]; }
  private next(): Token { const t = this.tokens[this.i++]; if (!t) throw new ExpressionError('Unexpected end of expression'); return t; }
  private eat(value: string): boolean {
    const t = this.peek();
    if (t && t.value === value) { this.i++; return true; }
    return false;
  }
  private expect(value: string): void {
    if (!this.eat(value)) throw new ExpressionError(`Expected "${value}" in "${this.src}"`);
  }

  parse(): Value {
    const v = this.or();
    if (this.i < this.tokens.length) throw new ExpressionError(`Unexpected token "${this.peek()!.value}" in "${this.src}"`);
    return v;
  }

  private or(): Value { let l = this.and(); while (this.eat('||')) { const r = this.and(); l = Boolean(l) || Boolean(r); } return l; }
  private and(): Value { let l = this.equality(); while (this.eat('&&')) { const r = this.equality(); l = Boolean(l) && Boolean(r); } return l; }
  private equality(): Value {
    let l = this.compare();
    for (;;) {
      const t = this.peek();
      if (!t || !['==', '!=', '===', '!=='].includes(t.value)) return l;
      this.i++;
      const r = this.compare();
      l = t.value === '==' || t.value === '===' ? l === r : l !== r;
    }
  }
  private compare(): Value {
    let l = this.additive();
    for (;;) {
      const t = this.peek();
      if (!t || !['>', '>=', '<', '<='].includes(t.value)) return l;
      this.i++;
      const r = this.additive();
      const a = numberish(l); const b = numberish(r);
      l = t.value === '>' ? a > b : t.value === '>=' ? a >= b : t.value === '<' ? a < b : a <= b;
    }
  }
  private additive(): Value {
    let l = this.multiplicative();
    for (;;) {
      const t = this.peek();
      if (!t || (t.value !== '+' && t.value !== '-')) return l;
      this.i++;
      const r = this.multiplicative();
      if (t.value === '+') l = typeof l === 'string' || typeof r === 'string' ? `${str(l)}${str(r)}` : numberish(l) + numberish(r);
      else l = numberish(l) - numberish(r);
    }
  }
  private multiplicative(): Value {
    let l = this.unary();
    for (;;) {
      const t = this.peek();
      if (!t || !['*', '/', '%'].includes(t.value)) return l;
      this.i++;
      const r = this.unary();
      l = t.value === '*' ? numberish(l) * numberish(r) : t.value === '/' ? numberish(l) / numberish(r) : numberish(l) % numberish(r);
    }
  }
  private unary(): Value {
    if (this.eat('!')) return !this.unary();
    if (this.eat('-')) return -numberish(this.unary());
    return this.postfix();
  }
  private postfix(): Value {
    let v = this.primary();
    for (;;) {
      if (this.eat('.')) {
        const t = this.next();
        if (t.type !== 'ident') throw new ExpressionError('Expected a property name after "."');
        v = member(v, t.value);
      } else if (this.eat('[')) {
        const idx = this.or();
        this.expect(']');
        v = member(v, idx);
      } else return v;
    }
  }
  private primary(): Value {
    const t = this.next();
    if (t.type === 'num') return Number(t.value);
    if (t.type === 'str') return t.value;
    if (t.type === 'punc') {
      if (t.value === '(') { const v = this.or(); this.expect(')'); return v; }
      if (t.value === '[') {
        const arr: Value[] = [];
        if (!this.eat(']')) {
          do { arr.push(this.or()); } while (this.eat(','));
          this.expect(']');
        }
        return arr;
      }
      if (t.value === '{') {
        const obj: Record<string, Value> = {};
        if (!this.eat('}')) {
          do {
            const k = this.next();
            if (k.type !== 'ident' && k.type !== 'str') throw new ExpressionError('Object keys must be strings or names');
            this.expect(':');
            obj[k.value] = this.or();
          } while (this.eat(','));
          this.expect('}');
        }
        return obj;
      }
      throw new ExpressionError(`Unexpected "${t.value}"`);
    }
    if (t.type === 'ident') {
      if (t.value === 'true') return true;
      if (t.value === 'false') return false;
      if (t.value === 'null') return null;
      if (t.value === 'undefined') return undefined;
      if (this.eat('(')) {
        const args: Value[] = [];
        if (!this.eat(')')) {
          do { args.push(this.or()); } while (this.eat(','));
          this.expect(')');
        }
        const fn = FUNCTIONS[t.value];
        if (!fn) throw new ExpressionError(`Unknown function "${t.value}"`);
        return fn(args);
      }
      if (t.value in this.ctx) return this.ctx[t.value];
      if (t.value.startsWith('$')) return undefined;
      throw new ExpressionError(`Unknown name "${t.value}" (data paths start with $)`);
    }
    throw new ExpressionError(`Unexpected token "${t.value}"`);
  }
}

function numberish(v: Value): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return 0;
}
function str(v: Value): string { return v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v); }
function member(v: Value, key: Value): Value {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v) && typeof key === 'number') return v[key];
  if (typeof v === 'object') return (v as Record<string, Value>)[String(key)];
  return undefined;
}

/** Evaluate a single expression against a context object. */
export function evaluate(expr: string, ctx: Context): Value {
  const trimmed = expr.trim();
  if (!trimmed) return undefined;
  return new Parser(tokenize(trimmed), trimmed, ctx).parse();
}

/** Render `{{ expr }}` blocks in a string. A string that is exactly one block keeps the raw value. */
export function renderTemplate(template: string, ctx: Context): Value {
  const single = /^\s*\{\{([\s\S]+?)\}\}\s*$/.exec(template);
  if (single) return evaluate(single[1]!, ctx);
  return template.replace(/\{\{([\s\S]+?)\}\}/g, (_m, e: string) => {
    const v = evaluate(e, ctx);
    return v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  });
}

/** Recursively render templates inside objects/arrays/strings (used for node configs). */
export function renderDeep(value: Value, ctx: Context): Value {
  if (typeof value === 'string') return renderTemplate(value, ctx);
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, ctx));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, Value>).map(([k, v]) => [k, renderDeep(v, ctx)]));
  }
  return value;
}
