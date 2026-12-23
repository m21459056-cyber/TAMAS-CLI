import { ProviderError, AbortedError } from '../util/errors.js';

export interface HttpOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  connectTimeoutMs?: number;
  retries?: number;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((res, rej) => {
    if (signal?.aborted) { rej(new AbortedError()); return; }
    const onAbort = (): void => { clearTimeout(t); rej(new AbortedError()); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); res(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export function describeNetworkError(url: string, e: unknown): string {
  const err = e as { cause?: { code?: string; message?: string }; message?: string; name?: string };
  const code = err.cause?.code;
  const host = (() => { try { return new URL(url).origin; } catch { return url; } })();
  if (code === 'ECONNREFUSED') return `Cannot connect to ${host} (connection refused). Is the server running?`;
  if (code === 'ENOTFOUND') return `Cannot resolve host for ${host}. Check the URL and your network.`;
  if (code === 'ETIMEDOUT' || err.name === 'TimeoutError') return `Connection to ${host} timed out.`;
  return `Network error contacting ${host}: ${err.cause?.message ?? err.message ?? String(e)}`;
}

/** fetch() with connect timeout, retry on 429/5xx, friendly errors. Returns the (unconsumed) Response when ok. */
export async function http(url: string, opts: HttpOptions = {}): Promise<Response> {
  const retries = opts.retries ?? 2;
  let attempt = 0;
  for (;;) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), opts.connectTimeoutMs ?? 30000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, ctl.signal]) : ctl.signal;
    let res: Response;
    try {
      res = await fetch(url, {
        method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
        headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal,
      });
    } catch (e) {
      clearTimeout(timer);
      if (opts.signal?.aborted) throw new AbortedError();
      throw new ProviderError(describeNetworkError(url, ctl.signal.aborted ? Object.assign(new Error('timeout'), { name: 'TimeoutError' }) : e));
    }
    clearTimeout(timer);
    if (res.ok) return res;
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < retries) {
      const ra = Number(res.headers.get('retry-after'));
      await res.arrayBuffer().catch(() => undefined);
      await sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 500 * 2 ** attempt, 10000), opts.signal);
      attempt++;
      continue;
    }
    const text = await res.text().catch(() => '');
    throw httpError(res.status, text);
  }
}

export function httpError(status: number, bodyText: string): ProviderError {
  let msg = bodyText.slice(0, 600);
  try {
    const j = JSON.parse(bodyText) as { error?: { message?: string } | string; message?: string };
    msg = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? msg;
  } catch { /* keep raw */ }
  const hint = status === 401 || status === 403 ? 'Check your API key (see /provider key).' : status === 404 ? 'Check the model name and base URL.' : status === 429 ? 'Rate limited; try again shortly.' : undefined;
  return new ProviderError(`HTTP ${status}: ${msg || 'request failed'}`, status, hint);
}

async function* lines(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) yield buf.replace(/\r$/, '');
}

/** Yield the payload of each SSE `data:` line (JSON-parsed, [DONE] ends the stream). */
export async function* sseJson(res: Response): AsyncGenerator<Record<string, any>> {
  for await (const line of lines(res)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') return;
    try { yield JSON.parse(data) as Record<string, any>; } catch { /* ignore malformed keep-alive */ }
  }
}

export async function* ndjson(res: Response): AsyncGenerator<Record<string, any>> {
  for await (const line of lines(res)) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line) as Record<string, any>; } catch { /* skip */ }
  }
}

export const trimUrl = (u: string): string => u.replace(/\/+$/, '');

let counter = 0;
export const newCallId = (): string => `call_${Date.now().toString(36)}${(counter++).toString(36)}`;
