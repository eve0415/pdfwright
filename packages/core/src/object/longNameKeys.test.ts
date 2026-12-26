import type { LoadWarning } from '../parse/loadWarning.ts';

import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { parseObject } from '../parse/parseObject.ts';

import { LongNameKeys } from './longNameKeys.ts';
import { latin1 } from './objectValues.ts';
import { parsedDictionaryEntries } from './pdfDictionaryEntries.ts';
import { pdfInteger } from './pdfObject.ts';

// The most characters of a string V8 hashes; it hashes a longer one by its length alone.
const HASHED = 16_383;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

// Names on both sides of the bound and of the ends of the parts of 16,000 characters, one length differing only in the last character or only in the first, and one name the start of another.
const names = [
  'A'.repeat(HASHED),
  'A'.repeat(HASHED + 1),
  `${'A'.repeat(HASHED)}B`,
  `B${'A'.repeat(HASHED)}`,
  'A'.repeat(32_000),
  'A'.repeat(32_001),
  'A'.repeat(48_000),
  `${'A'.repeat(47_999)}B`,
];

const parsed = (text: string) => {
  const warnings: Array<LoadWarning> = [];
  const context = { maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map<string, Uint8Array>() };
  const lexer = new Lexer({ bytes: encode(text), base: 0, final: true }, 0, {
    ...context,
    warn: warning => {
      warnings.push(warning);
    },
  });
  return { value: parseObject(lexer, 256), warnings };
};

describe('LongNameKeys', () => {
  it('gives each name one key of at most 16,383 characters, and a name of that length its own text', () => {
    const keys = new LongNameKeys();
    const given = names.map(name => keys.keyOf(name));
    expect(given[0]).toBe(names[0]);
    expect(given.filter(key => key.length > HASHED)).toStrictEqual([]);
    expect(new Set(given).size).toBe(names.length);
    expect(names.map(name => keys.keyOf(name))).toStrictEqual(given);
    expect(names.map(name => keys.find(name))).toStrictEqual(given);
  });

  it('finds no key for a long name it was not given, also one that starts as a name it was given', () => {
    const keys = new LongNameKeys();
    expect(keys.find('A'.repeat(20_000))).toBeUndefined();
    keys.keyOf('A'.repeat(48_000));
    expect([32_000, 47_999, 48_001].map(length => keys.find('A'.repeat(length)))).toStrictEqual([keys.keyOf('A'.repeat(32_000)), undefined, undefined]);
  });
});

describe('dictionaries with names longer than 16,383 bytes', () => {
  it('stores, replaces and removes each name on its own', () => {
    const entries = parsedDictionaryEntries(names.map((name, index) => [encode(name), pdfInteger(index)] as const));
    expect(names.map(name => entries.get(encode(name)))).toStrictEqual(names.map((_, index) => pdfInteger(index)));
    expect([entries.get(encode(`${'A'.repeat(32_000)}B`)), entries.delete(encode('C'.repeat(20_000)))]).toStrictEqual([undefined, false]);
    const [, second = '', third = ''] = names;
    expect([entries.delete(encode(second)), entries.delete(encode(second)), entries.has(encode(third)), entries.size]).toStrictEqual([
      true,
      false,
      true,
      names.length - 1,
    ]);
  });

  it('reports a repeated name, and only it, and keeps its last value', () => {
    const [, first = '', second = ''] = names;
    const { value, warnings } = parsed(`<</${first} 1/${second} 2/${first} 3>>`);
    expect(value.kind === 'dictionary' ? [...value.entries.entries()].map(([name, entry]) => [latin1(name), entry]) : undefined).toStrictEqual([
      [first, pdfInteger(3)],
      [second, pdfInteger(2)],
    ]);
    const repeats = warnings.filter(({ code }) => code === 'duplicate-key').map(({ key }) => key);
    expect(repeats).toStrictEqual([encode(first)]);
  });

  it('keeps no string longer than 16,383 characters as a key of a Map or Set', () => {
    const [set, add] = [vi.spyOn(Map.prototype, 'set'), vi.spyOn(Set.prototype, 'add')];
    let lengths: Array<number>;
    try {
      parsed(`<<${names.map(name => `/${name} 1`).join('')}/${names.at(-1) ?? ''} 2>>`);
      lengths = [...set.mock.calls, ...add.mock.calls].map(([key]) => (typeof key === 'string' ? key.length : 0));
    } finally {
      set.mockRestore();
      add.mockRestore();
    }
    expect(Math.max(...lengths)).toBe(HASHED);
  });
});
