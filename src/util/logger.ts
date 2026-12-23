import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };
const SECRET_KEY = /key|token|secret|authorization|password|bearer/i;
const SECRET_VALUE = /\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,})\b/g;

export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[REDACTED]');
  if (value === null || typeof value !== 'object' || depth > 5) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) && typeof v === 'string' ? '[REDACTED]' : redact(v, depth + 1);
  }
  return out;
}

class Logger {
  private level: LogLevel = 'info';
  private file?: string;
  private echo = false;

  configure(opts: { level?: LogLevel; file?: string; echo?: boolean }): void {
    if (opts.level) this.level = opts.level;
    if (opts.echo !== undefined) this.echo = opts.echo;
    if (opts.file) {
      this.file = opts.file;
      try {
        mkdirSync(dirname(opts.file), { recursive: true });
        if (statSync(opts.file).size > 5 * 1024 * 1024) renameSync(opts.file, opts.file + '.1');
      } catch { /* file may not exist yet */ }
    }
  }

  private write(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const entry = { ts: new Date().toISOString(), level, msg: redact(msg), ...(meta ? { meta: redact(meta) } : {}) };
    const line = JSON.stringify(entry);
    if (this.file) {
      try { appendFileSync(this.file, line + '\n'); } catch { /* logging must never crash the app */ }
    }
    if (this.echo) process.stderr.write(line + '\n');
  }
  debug(msg: string, meta?: Record<string, unknown>): void { this.write('debug', msg, meta); }
  info(msg: string, meta?: Record<string, unknown>): void { this.write('info', msg, meta); }
  warn(msg: string, meta?: Record<string, unknown>): void { this.write('warn', msg, meta); }
  error(msg: string, meta?: Record<string, unknown>): void { this.write('error', msg, meta); }
}
export const logger = new Logger();
