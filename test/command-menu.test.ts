import { describe, expect, it } from 'vitest';
import { CommandMenu, filterMenuItems, menuKeyAction, visibleWidth, type CommandMenuItem } from '../src/ui/command-menu.js';

const items: CommandMenuItem[] = [
  { name: 'help', description: 'Show commands and usage' },
  { name: 'model', description: 'Show or switch the model' },
  { name: 'models', description: 'List models available from the active provider' },
  { name: 'provider', description: 'List, switch, add or test providers' },
  { name: 'permissions', description: 'Show or change permission mode' },
  { name: 'plan', description: 'Ask the Planning Agent for a plan' },
  { name: 'review', description: 'Review the current changes', group: 'Skills' },
];

describe('command menu model', () => {
  it('filters and ranks prefix matches before substring and description matches', () => {
    expect(filterMenuItems(items, 'pro').map((i) => i.name)).toEqual(['provider']);
    expect(filterMenuItems(items, 'model').map((i) => i.name)).toEqual(['model', 'models']);
    expect(filterMenuItems(items, 'switch').map((i) => i.name)).toEqual(['model', 'provider']);
    expect(filterMenuItems(items, 'zzz')).toEqual([]);
    expect(filterMenuItems(items, '').map((i) => i.name)).toEqual(items.map((i) => i.name));
  });

  it('opens on "/" and filters as the prefix grows', () => {
    const m = new CommandMenu();
    expect(m.update('/', items)).toBe(true);
    expect(m.open).toBe(true);
    expect(m.filtered).toHaveLength(items.length);
    m.update('/pro', items);
    expect(m.filtered.map((i) => i.name)).toEqual(['provider']);
    expect(m.current?.name).toBe('provider');
    expect(m.completion()).toBe('/provider ');
    expect(m.completion(false)).toBe('/provider');
  });

  it('closes for normal text, spaces and an empty buffer', () => {
    const m = new CommandMenu();
    m.update('/mo', items);
    expect(m.open).toBe(true);
    expect(m.update('/model qwen', items)).toBe(false);
    expect(m.open).toBe(false);
    expect(m.update('hello', items)).toBe(false);
    expect(m.update('', items)).toBe(false);
  });

  it('navigates with wrapping and keeps the selection inside the visible window', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `cmd${String(i).padStart(2, '0')}`, description: `command ${i}` }));
    const m = new CommandMenu(5);
    m.update('/', many);
    expect(m.selected).toBe(0);
    m.move(-1);
    expect(m.current?.name).toBe('cmd19');
    expect(m.offset).toBeGreaterThan(0);
    m.move(1);
    expect(m.current?.name).toBe('cmd00');
    for (let i = 0; i < 7; i++) m.move(1);
    expect(m.selected).toBe(7);
    expect(m.offset).toBeLessThanOrEqual(m.selected);
    expect(m.offset + 5).toBeGreaterThan(m.selected);
    const rows = m.render(100);
    expect(rows.every((r) => visibleWidth(r) <= 100)).toBe(true);
    expect(rows.join('\n')).toContain('cmd07');
  });

  it('handles empty results without crashing', () => {
    const m = new CommandMenu();
    m.update('/nope', items);
    expect(m.open).toBe(true);
    expect(m.filtered).toEqual([]);
    expect(m.current).toBeUndefined();
    expect(m.completion()).toBe('');
    m.move(1);
    expect(m.selected).toBe(0);
    expect(m.render(80).join('\n')).toContain('no matching commands');
  });

  it('renders a highlighted selection and truncates to the terminal width', () => {
    const m = new CommandMenu();
    m.update('/', items);
    const rows = m.render(40);
    expect(rows[0]).toContain('▸');
    expect(rows[0]).toContain('/help');
    for (const r of rows) expect(visibleWidth(r)).toBeLessThanOrEqual(40);
    const narrow = m.render(18);
    for (const r of narrow) expect(visibleWidth(r)).toBeLessThanOrEqual(18);
  });

  it('routes only the menu keys while the menu is open', () => {
    expect(menuKeyAction(true, { name: 'up' })).toBe('up');
    expect(menuKeyAction(true, { name: 'down' })).toBe('down');
    expect(menuKeyAction(true, { name: 'return' })).toBe('select');
    expect(menuKeyAction(true, { name: 'enter' })).toBe('select');
    expect(menuKeyAction(true, { name: 'tab' })).toBe('complete');
    expect(menuKeyAction(true, { name: 'escape' })).toBe('close');
    expect(menuKeyAction(true, { name: 'a' })).toBe('passthrough');
    expect(menuKeyAction(true, { name: 'c', ctrl: true })).toBe('passthrough');
    expect(menuKeyAction(false, { name: 'up' })).toBe('passthrough');
    expect(menuKeyAction(true, undefined)).toBe('passthrough');
  });
});
