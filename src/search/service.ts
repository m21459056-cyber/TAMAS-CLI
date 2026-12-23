import type { Config } from '../config/schema.js';
import { secrets } from '../config/secrets.js';
import { http, trimUrl } from '../providers/http.js';
import type { SearchResult } from '../tools/types.js';
import { ConfigError } from '../util/errors.js';

const KEY_ENV: Record<string, string> = { tavily: 'TAVILY_API_KEY', brave: 'BRAVE_API_KEY' };

export function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
}
const strip = (s: string): string => decodeEntities(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

/** Parse DuckDuckGo's HTML endpoint results (best effort; layout may change). */
export function parseDuckDuckGo(html: string, max: number): SearchResult[] {
  const out: SearchResult[] = [];
  const re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]*class="[^"]*result__a|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < max) {
    let url = decodeEntities(m[1]!);
    const u = url.match(/[?&]uddg=([^&]+)/);
    if (u) url = decodeURIComponent(u[1]!);
    if (url.startsWith('//')) url = 'https:' + url;
    const sn = m[3]!.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/);
    if (/^https?:\/\//.test(url)) out.push({ title: strip(m[2]!), url, snippet: sn ? strip(sn[1]!) : '' });
  }
  return out;
}

export class SearchService {
  constructor(private getConfig: () => Config) {}
  private get cfg(): Config['search'] { return this.getConfig().search; }

  configured(): boolean {
    const c = this.cfg;
    if (c.provider === 'none') return false;
    if (c.provider === 'searxng') return !!c.baseUrl;
    if (c.provider === 'duckduckgo') return true;
    return !!this.key();
  }
  describe(): string {
    const c = this.cfg;
    if (c.provider === 'none') return 'not configured (set search.provider: tavily | brave | searxng | duckduckgo)';
    if (!this.configured()) return `${c.provider} (missing ${c.provider === 'searxng' ? 'search.baseUrl' : 'API key'})`;
    return c.provider;
  }
  private key(): string | undefined {
    const c = this.cfg;
    return process.env[c.apiKeyEnv ?? KEY_ENV[c.provider] ?? ''] ?? secrets.getSearchKey();
  }

  async search(query: string, max?: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const c = this.cfg;
    const n = Math.min(max ?? c.maxResults, 20);
    if (!this.configured()) {
      throw new ConfigError(`Web search is not available: provider ${this.describe()}.`, 'Configure one with: tamas config set search.provider tavily (and set TAVILY_API_KEY), or use searxng/duckduckgo.');
    }
    switch (c.provider) {
      case 'tavily': {
        const res = await http('https://api.tavily.com/search', { body: { query, max_results: n }, headers: { authorization: `Bearer ${this.key()}` }, signal });
        const j = (await res.json()) as { results?: Array<{ title: string; url: string; content: string }> };
        return (j.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
      }
      case 'brave': {
        const res = await http(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${n}`, { headers: { 'x-subscription-token': this.key()!, accept: 'application/json' }, signal });
        const j = (await res.json()) as { web?: { results?: Array<{ title: string; url: string; description: string }> } };
        return (j.web?.results ?? []).map((r) => ({ title: strip(r.title), url: r.url, snippet: strip(r.description ?? '') }));
      }
      case 'searxng': {
        const res = await http(`${trimUrl(c.baseUrl!)}/search?q=${encodeURIComponent(query)}&format=json`, { signal });
        const j = (await res.json()) as { results?: Array<{ title: string; url: string; content?: string }> };
        return (j.results ?? []).slice(0, n).map((r) => ({ title: r.title, url: r.url, snippet: r.content ?? '' }));
      }
      case 'duckduckgo': {
        const res = await http(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TAMAS-CLI)' }, signal });
        return parseDuckDuckGo(await res.text(), n);
      }
      default: return [];
    }
  }
}
