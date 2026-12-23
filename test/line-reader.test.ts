import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { LineReader } from '../src/ui/input.js';
import type { CommandMenuItem } from '../src/ui/command-menu.js';

class FakeOut extends EventEmitter {
  columns = 80;
  rows = 24;
  isTTY = true;
  chunks: string[] = [];
  write(s: string | Uint8Array): boolean { this.chunks.push(String(s)); return true; }
  text(): string { return this.chunks.join(''); }
}

type FakeInput = PassThrough & { isTTY?: boolean; setRawMode?: (raw: boolean) => void };

function fakeTty(): FakeInput {
  const input = new PassThrough() as FakeInput;
  input.isTTY = true;
  input.setRawMode = () => {};
  return input;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 40));

const menuItems: CommandMenuItem[] = [
  { name: 'help', description: 'Show commands and usage' },
  { name: 'model', description: 'Show or switch the model' },
  { name: 'models', description: 'List models' },
];

async function openReader(o: { historyView?: () => string[]; busy?: () => boolean } = {}): Promise<{ reader: LineReader; out: FakeOut; input: FakeInput }> {
  const out = new FakeOut();
  const input = fakeTty();
  const reader = new LineReader({ out: out as unknown as NodeJS.WriteStream, input, suggest: () => menuItems, history: [], ...o });
  await reader.init();
  return { reader, out, input };
}

describe('LineReader interactive line editing', () => {
  it('opens the slash menu, navigates with arrows and completes with Tab', async () => {
    const { reader, out, input } = await openReader();
    try {
      const answer = reader.ask('tamas › ', { menu: true });
      input.write('/');
      await tick();
      expect(out.text()).toContain('/help');
      expect(out.text()).toContain('▸');
      input.write('\u001b[B'); // down
      await tick();
      input.write('\t');
      await tick();
      input.write('\r');
      expect(await answer).toBe('/model ');
    } finally { reader.close(); }
  });

  it('selects the highlighted suggestion with Enter', async () => {
    const { reader, input } = await openReader();
    try {
      const answer = reader.ask('tamas › ', { menu: true });
      input.write('/');
      await tick();
      input.write('\u001b[B');
      await tick();
      input.write('\r');
      expect(await answer).toBe('/model');
    } finally { reader.close(); }
  });

  it('closes the menu on Escape and keeps the typed text editable', async () => {
    const { reader, input } = await openReader();
    try {
      const answer = reader.ask('tamas › ', { menu: true });
      input.write('/he');
      await tick();
      input.write('\u001b'); // escape
      await tick();
      input.write('llo');
      await tick();
      input.write('\r');
      expect(await answer).toBe('/hello');
    } finally { reader.close(); }
  });

  it('never records a hidden answer in history', async () => {
    const { reader, input } = await openReader();
    try {
      const answer = reader.ask('API key: ', { secret: true });
      input.write('sk-super-secret\r');
      expect(await answer).toBe('sk-super-secret');
      expect(reader.history).not.toContain('sk-super-secret');
    } finally { reader.close(); }
  });

  it('opens and closes the history pager with Ctrl+O', async () => {
    const { reader, out, input } = await openReader({ historyView: () => ['first line', 'second line'] });
    try {
      const answer = reader.ask('tamas › ', { menu: true });
      input.write('\u000f'); // Ctrl+O
      await tick();
      expect(out.text()).toContain('\u001b[?1049h');
      expect(out.text()).toContain('TAMAS conversation history');
      expect(out.text()).toContain('second line');
      input.write('q');
      await tick();
      expect(out.text()).toContain('\u001b[?1049l');
      input.write('\r');
      expect(await answer).toBe('');
    } finally { reader.close(); }
  });
});
