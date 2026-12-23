import { describe, expect, it } from 'vitest';
import { COMMANDS, findCommand, makeCompleter, parseInput, splitArgs, suggestCommands } from '../src/commands/parser.js';
import { MarkdownStream, renderInline, renderMarkdown } from '../src/ui/markdown.js';
import { highlightCode } from '../src/ui/highlight.js';
import { LOGO_LINES, renderLogo } from '../src/ui/logo.js';
import { stripAnsi } from '../src/ui/theme.js';
import { StreamFilter } from '../src/agents/stream-filter.js';
import { parsePromptedCalls, toPromptedWire } from '../src/agents/prompted-tools.js';

describe('command parser', () => {
  it('parses slash commands, arguments and quotes', () => {
    expect(parseInput('/model qwen3:4b --save')).toEqual({ kind: 'command', name: 'model', args: ['qwen3:4b', '--save'], rest: 'qwen3:4b --save' });
    expect(parseInput('/session rename "my new title"')).toMatchObject({ args: ['rename', 'my new title'] });
    expect(parseInput('/HELP')).toMatchObject({ kind: 'command', name: 'help' });
    expect(parseInput('/')).toEqual({ kind: 'command', name: '', args: [], rest: '' });
    expect(parseInput('   ')).toEqual({ kind: 'empty' });
  });
  it('treats paths and plain text as messages', () => {
    expect(parseInput('fix the bug')).toEqual({ kind: 'message', text: 'fix the bug' });
    expect(parseInput('/etc/hosts is broken')).toMatchObject({ kind: 'message' });
    expect(parseInput('//comment')).toMatchObject({ kind: 'message' });
  });
  it('knows every required command', () => {
    for (const n of ['help', 'model', 'models', 'provider', 'agent', 'agents', 'plan', 'execute', 'permissions', 'config', 'session', 'history', 'clear', 'status', 'tools', 'skills', 'mcp', 'init', 'exit']) expect(findCommand(n), n).toBeTruthy();
    expect(findCommand('quit')?.name).toBe('exit');
    expect(COMMANDS.every((c) => c.usage.startsWith('/' + c.name))).toBe(true);
  });
  it('suggests close matches and completes on tab', () => {
    expect(suggestCommands('modle', COMMANDS.map((c) => c.name))).toContain('model');
    expect(suggestCommands('perm', COMMANDS.map((c) => c.name))).toContain('permissions');
    const comp = makeCompleter(() => ['review']);
    expect(comp('/mo')[0]).toEqual(['/model', '/models']);
    expect(comp('/rev')[0]).toEqual(['/review']);
    expect(comp('hello')[0]).toEqual([]);
  });
  it('splits args', () => { expect(splitArgs(`a 'b c' "d e"`)).toEqual(['a', 'b c', 'd e']); });
});

describe('markdown + highlighting', () => {
  it('renders headings, bullets, quotes and inline styles', () => {
    const out = stripAnsi(renderMarkdown('# Title\n- **bold** and `code`\n1. first\n> quote\n[x](https://a.b)'));
    expect(out).toContain('Title');
    expect(out).toContain('• bold and code');
    expect(out).toContain('1. first');
    expect(out).toContain('▎ quote');
    expect(out).toContain('x (https://a.b)');
  });
  it('renders fenced code blocks with a gutter and syntax colours', () => {
    const raw = renderMarkdown('```ts\nconst x: number = 1; // hi\n```');
    expect(stripAnsi(raw)).toContain('│ const x: number = 1; // hi');
    expect(raw).toMatch(/\u001b\[/);
  });
  it('streams incrementally, line by line, across arbitrary chunk boundaries', () => {
    let out = '';
    const s = new MarkdownStream((x) => (out += x));
    for (const ch of '## Hi\nsome **bo') s.push(ch);
    expect(stripAnsi(out)).toBe('  Hi\n');
    s.push('ld** text\n```js\nlet a');
    s.end();
    expect(stripAnsi(out)).toContain('some bold text');
    expect(stripAnsi(out)).toContain('│ let a');
    expect(stripAnsi(out)).toContain('└─');
  });
  it('does not italicise snake_case or math', () => { expect(stripAnsi(renderInline('use snake_case_name and 2*3*4'))).toBe('use snake_case_name and 2*3*4'); });
  it('highlights across languages and falls back safely', () => {
    expect(highlightCode('def f(): return 1', 'python')).toMatch(/\u001b\[/);
    expect(stripAnsi(highlightCode('a < b && c', 'javascript'))).toBe('a < b && c');
    expect(highlightCode('plain', 'notalanguage')).toBe('plain');
    expect(highlightCode('x', '')).toBe('x');
  });
  it('has the TAMAS logo with a gradient', () => {
    expect(LOGO_LINES).toHaveLength(6);
    expect(stripAnsi(renderLogo()[0]!)).toBe(LOGO_LINES[0]);
    expect(renderLogo()[0]).not.toBe(renderLogo()[5]);
  });
});

describe('stream filter + prompted tools', () => {
  const run = (chunks: string[], hide = false) => {
    let text = ''; let think = '';
    const f = new StreamFilter({ hideToolCalls: hide, onText: (s) => (text += s), onThinking: (s) => (think += s) });
    chunks.forEach((c) => f.push(c)); f.flush();
    return { text, think, f };
  };
  it('separates <think> blocks even when tags are split across chunks', () => {
    const r = run(['<th', 'ink>plan ', 'it</thi', 'nk>Answer ', 'here']);
    expect(r.think).toBe('plan it');
    expect(r.text).toBe('Answer here');
  });
  it('hides tool_call blocks only when asked, and keeps raw for parsing', () => {
    const r = run(['Okay.\n<tool_', 'call>\n{"name":"read_file","arguments":{"path":"a"}}\n</tool_call>'], true);
    expect(r.text.trim()).toBe('Okay.');
    expect(parsePromptedCalls(r.f.raw)).toMatchObject([{ name: 'read_file', args: { path: 'a' } }]);
    expect(run(['a <b> c'], true).text).toBe('a <b> c');
    expect(run(['x <tool_call>y</tool_call>'], false).text).toContain('<tool_call>');
  });
  it('parses multiple, unterminated and malformed calls', () => {
    expect(parsePromptedCalls('<tool_call>{"name":"a","arguments":{}}</tool_call><tool_call>{"name":"b","parameters":{"x":1}}</tool_call>').map((c) => c.name)).toEqual(['a', 'b']);
    expect(parsePromptedCalls('<tool_call>{"name":"a","arguments":{"k":1}}')[0]!.args).toEqual({ k: 1 });
    expect(parsePromptedCalls('<tool_call>{bad</tool_call>')[0]!.parseError).toMatch(/valid JSON/);
  });
  it('rewrites native history into text for prompted models', () => {
    const w = toPromptedWire([{ role: 'assistant', content: 'x', toolCalls: [{ id: '1', name: 'f', args: { a: 1 } }] }, { role: 'tool', content: 'out', toolCallId: '1', name: 'f' }]);
    expect(w[0]!.content).toContain('<tool_call>');
    expect(w[1]).toMatchObject({ role: 'user' });
    expect(w[1]!.content).toContain('<tool_response name="f">');
  });
});
