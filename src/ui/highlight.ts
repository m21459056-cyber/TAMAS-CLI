import hljs from 'highlight.js/lib/common';
import chalk from 'chalk';

const STYLE: Record<string, (s: string) => string> = {
  keyword: chalk.hex('#c792ea'), built_in: chalk.hex('#82aaff'), type: chalk.hex('#ffcb6b'), literal: chalk.hex('#f78c6c'), number: chalk.hex('#f78c6c'),
  string: chalk.hex('#22c55e'), regexp: chalk.hex('#22c55e'), subst: chalk.white, comment: chalk.gray, doctag: chalk.gray, meta: chalk.hex('#89ddff'),
  title: chalk.hex('#82aaff'), 'title.function_': chalk.hex('#82aaff'), 'title.class_': chalk.hex('#ffcb6b'), function: chalk.hex('#82aaff'),
  attr: chalk.hex('#ffcb6b'), attribute: chalk.hex('#ffcb6b'), property: chalk.hex('#89ddff'), variable: chalk.white, params: chalk.white,
  name: chalk.hex('#f07178'), tag: chalk.hex('#f07178'), selector: chalk.hex('#f07178'), symbol: chalk.hex('#89ddff'), operator: chalk.hex('#89ddff'), punctuation: chalk.gray,
  addition: chalk.green, deletion: chalk.red, section: chalk.hex('#facc15').bold, bullet: chalk.hex('#facc15'),
};

const decode = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');

function styleFor(stack: string[]): ((s: string) => string) | undefined {
  for (let i = stack.length - 1; i >= 0; i--) {
    const cls = stack[i]!;
    const st = STYLE[cls] ?? STYLE[cls.split('.')[0]!];
    if (st) return st;
  }
  return undefined;
}

export function htmlToAnsi(html: string): string {
  const stack: string[] = [];
  let out = '';
  const re = /<span class="hljs-([^"]+)">|<\/span>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) stack.push(m[1].split(' ')[0]!.replace(/_$/, '_'));
    else if (m[2] !== undefined) { const text = decode(m[2]); const st = styleFor(stack); out += st ? st(text) : text; }
    else stack.pop();
  }
  return out;
}

const ALIASES: Record<string, string> = { sh: 'bash', shell: 'bash', zsh: 'bash', ts: 'typescript', js: 'javascript', py: 'python', yml: 'yaml', ps1: 'powershell', 'c++': 'cpp', 'c#': 'csharp', rs: 'rust', md: 'markdown', jsonc: 'json', ino: 'cpp' };

/** Highlight one line (or block) of code for a given fence language. Falls back to plain text. */
export function highlightCode(code: string, lang: string): string {
  const l = ALIASES[lang.toLowerCase()] ?? lang.toLowerCase();
  if (!l || !hljs.getLanguage(l)) return code;
  try { return htmlToAnsi(hljs.highlight(code, { language: l, ignoreIllegals: true }).value); } catch { return code; }
}
