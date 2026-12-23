import { describe, expect, it } from 'vitest';
import { evaluate, ExpressionError, renderDeep, renderTemplate } from '../src/flow/expression.js';

const ctx = {
  $json: { name: 'Ada', count: 3, items: [1, 2, 3], ok: true, nested: { value: 'deep' } },
  $vars: { env: 'test' },
  $input: { q: 'hi' },
};

describe('flow expression language', () => {
  it('reads paths, indexes and nested values', () => {
    expect(evaluate('$json.name', ctx)).toBe('Ada');
    expect(evaluate('$json.items[1]', ctx)).toBe(2);
    expect(evaluate('$json.nested.value', ctx)).toBe('deep');
    expect(evaluate('$missing.path', ctx)).toBeUndefined();
  });
  it('supports comparisons, boolean logic and arithmetic', () => {
    expect(evaluate('$json.count > 2 && $json.ok', ctx)).toBe(true);
    expect(evaluate('$json.count == 2 || false', ctx)).toBe(false);
    expect(evaluate('$json.count * 2 + 1', ctx)).toBe(7);
    expect(evaluate('$json.count % 2', ctx)).toBe(1);
    expect(evaluate('!"abc"', ctx)).toBe(false);
  });
  it('supports arrays, objects and the built-in functions', () => {
    expect(evaluate('[1, 2, 3]', ctx)).toEqual([1, 2, 3]);
    expect(evaluate('{ a: 1, b: $json.name }', ctx)).toEqual({ a: 1, b: 'Ada' });
    expect(evaluate('len($json.items)', ctx)).toBe(3);
    expect(evaluate('sum($json.items)', ctx)).toBe(6);
    expect(evaluate('upper($json.name)', ctx)).toBe('ADA');
    expect(evaluate('includes($json.items, 2)', ctx)).toBe(true);
    expect(evaluate('coalesce($missing, "fallback")', ctx)).toBe('fallback');
  });
  it('renders templates and keeps typed values for whole-string templates', () => {
    expect(renderTemplate('hello {{ $json.name }}', ctx)).toBe('hello Ada');
    expect(renderTemplate('{{ $json.count }}', ctx)).toBe(3);
    expect(renderTemplate('{{ $json.items }}', ctx)).toEqual([1, 2, 3]);
    expect(renderTemplate('no template', ctx)).toBe('no template');
  });
  it('renders nested configuration objects', () => {
    expect(renderDeep({ prompt: 'Hi {{ $json.name }}', args: { n: '{{ $json.count }}', list: ['{{ $vars.env }}'] } }, ctx))
      .toEqual({ prompt: 'Hi Ada', args: { n: 3, list: ['test'] } });
  });
  it('rejects malformed expressions without evaluating JavaScript', () => {
    expect(() => evaluate('$json.name +', ctx)).toThrow(ExpressionError);
    expect(() => evaluate('process.exit(1)', ctx)).toThrow();
    expect(() => evaluate('unknownName', ctx)).toThrow(/Unknown name/);
  });
});
