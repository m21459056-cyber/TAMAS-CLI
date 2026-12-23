import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Pager } from '../src/ui/pager.js';
import { TranscriptViewport, wrapAnsi } from '../src/ui/viewport.js';
import { stripAnsi } from '../src/ui/theme.js';

class FakeOut extends EventEmitter {
  columns = 80;
  rows = 24;
  isTTY = true;
  chunks: string[] = [];
  write(s: string | Uint8Array): boolean { this.chunks.push(String(s)); return true; }
  text(): string { return this.chunks.join(''); }
}

const outOf = (f: FakeOut): NodeJS.WriteStream => f as unknown as NodeJS.WriteStream;

describe('ANSI-aware wrapping', () => {
  it('wraps plain text to the requested width', () => {
    expect(wrapAnsi('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrapAnsi('', 10)).toEqual(['']);
    expect(wrapAnsi('a\nb', 10)).toEqual(['a', 'b']);
  });
  it('keeps colour sequences intact and carries the active style across a break', () => {
    const red = '\u001b[31m';
    const reset = '\u001b[0m';
    const rows = wrapAnsi(`${red}abcdef${reset}`, 3);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('abc');
    expect(rows[0]!.endsWith(reset)).toBe(true);
    expect(rows[1]).toContain('def');
    expect(rows[1]!.startsWith(red)).toBe(true);
    for (const r of rows) expect(stripAnsi(r).length).toBeLessThanOrEqual(3);
  });
});

describe('transcript viewport', () => {
  it('follows the bottom by default and appends without losing lines', () => {
    const v = new TranscriptViewport({ height: 3 });
    v.append(['a', 'b', 'c', 'd']);
    expect(v.visible()).toEqual(['b', 'c', 'd']);
    expect(v.following).toBe(true);
    v.append(['e']);
    expect(v.visible()).toEqual(['c', 'd', 'e']);
    expect(v.total).toBe(5);
  });

  it('stops following when the user scrolls up and counts new lines', () => {
    const v = new TranscriptViewport({ height: 3 });
    v.append(['1', '2', '3', '4', '5']);
    v.scrollBy(-2);
    expect(v.following).toBe(false);
    expect(v.visible()).toEqual(['1', '2', '3']);
    v.append(['6', '7']);
    expect(v.visible()).toEqual(['1', '2', '3']);
    expect(v.newLines).toBe(2);
    expect(v.total).toBe(7);
    v.end();
    expect(v.following).toBe(true);
    expect(v.visible()).toEqual(['5', '6', '7']);
  });

  it('clamps scrolling, supports paging and recalculates on resize', () => {
    const v = new TranscriptViewport({ height: 4 });
    v.append(Array.from({ length: 10 }, (_, i) => String(i)));
    v.home();
    expect(v.offset).toBe(0);
    v.pageUp();
    expect(v.offset).toBe(0);
    v.pageDown();
    expect(v.offset).toBe(3);
    v.resize(2);
    expect(v.visible()).toHaveLength(2);
    v.resize(20);
    expect(v.visible().length).toBe(10);
  });

  it('bounds memory while keeping the most recent lines', () => {
    const v = new TranscriptViewport({ height: 2, maxLines: 5 });
    v.append(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(v.total).toBe(5);
    expect(v.visible()).toEqual(['f', 'g']);
  });
});

describe('history pager', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);

  it('enters the alternate screen, renders a bounded frame and restores the terminal', () => {
    const out = new FakeOut();
    const p = new Pager(outOf(out), lines);
    p.enter();
    const first = out.text();
    expect(first).toContain('\u001b[?1049h');
    expect(first).toContain('\u001b[?25l');
    expect(first).toContain('line 99');
    expect(first).toContain('q close');
    p.exit();
    expect(out.text()).toContain('\u001b[?25h\u001b[?1049l');
  });

  it('scrolls without leaving the viewport and follows again at the end', () => {
    const out = new FakeOut();
    const p = new Pager(outOf(out), lines);
    p.enter();
    const bottom = p.offset;
    expect(p.following).toBe(true);
    expect(p.handleKey({ name: 'up' })).toBe(true);
    expect(p.offset).toBe(bottom - 1);
    expect(p.following).toBe(false);
    p.handleKey({ name: 'home' });
    expect(p.offset).toBe(0);
    p.handleKey({ sequence: 'G' });
    expect(p.following).toBe(true);
    expect(p.offset).toBe(bottom);
  });

  it('handles empty history, resizing and quit keys', () => {
    const out = new FakeOut();
    const p = new Pager(outOf(out), []);
    p.enter();
    expect(out.text()).toContain('TAMAS conversation history');
    p.resize(40, 10);
    p.render();
    const frame = out.text().split('\u001b[H').at(-1)!;
    // header + 8 content rows + footer = 10 rows, all within 40 columns
    expect(frame.split('\n')).toHaveLength(10);
    for (const row of frame.split('\n')) expect(row.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').length).toBeLessThanOrEqual(40);
    expect(p.handleKey({ sequence: 'q' })).toBe(false);
    expect(p.handleKey({ name: 'escape' })).toBe(false);
    expect(p.handleKey({ name: 'c', ctrl: true })).toBe(false);
    expect(p.handleKey({ name: 'down' })).toBe(true);
  });

  it('counts lines appended while paused instead of moving the viewport', () => {
    const out = new FakeOut();
    let source = lines.slice();
    const p = new Pager(outOf(out), source, { source: () => source });
    p.enter();
    p.handleKey({ name: 'home' });
    const before = p.offset;
    source = [...source, 'streamed while reading'];
    p.handleKey({ name: 'j' });
    p.render();
    expect(p.offset).toBe(before + 1); // the key itself moved one line
    expect(p.total).toBe(lines.length + 1);
    expect(out.text()).toContain('+1 new');
  });
});
