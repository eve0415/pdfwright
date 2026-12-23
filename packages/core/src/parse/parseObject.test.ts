import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { LoadWarning } from './loadWarning.ts';
import type { SourceEntry, SourceNode, ValueLimit } from './parseObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { PdfDictionaryEntries, pdfName } from '../object/pdfObject.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from './lexer.ts';
import { chargeLexer, parseAnnotated, parseObject } from './parseObject.ts';
import { WindowEndError } from './windowEndError.ts';

const encode = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

const latin1 = (bytes: Uint8Array): string => String.fromCodePoint(...bytes);

// A name of `length` bytes.
const long = (length: number): string => `L${'x'.repeat(length - 1)}`;

const ignore = (): void => {
  // Warnings are not under test here.
};

interface Parsed {
  value: PdfDirectObject;
  warnings: Array<LoadWarning>;
  end: number;
}

const parse = (text: string, maxNesting = 256, maxNodes?: number): Parsed => {
  const warnings: Array<LoadWarning> = [];
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  const lexer = new Lexer({ bytes: encode(text), base: 0, final: true }, 0, {
    warn,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
  });
  const value = parseObject(lexer, maxNesting, maxNodes === undefined ? undefined : { max: maxNodes, reason: 'object-values' });
  return { value, warnings, end: lexer.position };
};

const text = (value: PdfDirectObject): string => new TextDecoder('latin1').decode(serializeObject(value, { fractionDigits: 6 }));

const reparse = (source: string): string => text(parse(source).value);

const entry = (value: PdfDirectObject, key: string): PdfDirectObject | undefined =>
  value.kind === 'dictionary' ? value.entries.get(pdfName(key).bytes) : undefined;

const entryText = (value: PdfDirectObject, key: string): string => text(entry(value, key) ?? { kind: 'null' });

const keyLengths = (value: PdfDirectObject): Array<number> => (value.kind === 'dictionary' ? [...value.entries.entries()].map(([key]) => key.length) : []);

// Characters 0x80 to 0xFF in turn, which are regular in a name or keyword, so that the 256th is 0xFF and the 257th 0x80, and a cut one character off shows.
const quotable = (length: number): string => Array.from({ length }, (_, index) => String.fromCodePoint(0x80 + (index % 128))).join('');

describe('direct object parser', () => {
  it('parses scalars, arrays and dictionaries', () => {
    expect(parse('true').value).toStrictEqual({ kind: 'boolean', value: true });
    expect(parse('false').value).toStrictEqual({ kind: 'boolean', value: false });
    expect(parse('null').value).toStrictEqual({ kind: 'null' });
    expect(parse('-.5').value).toStrictEqual({ kind: 'real', value: -0.5 });
    expect(reparse('[1 [2.5 /N] <</A (s) /B <0A>>> ]')).toBe('[1 [2.5 /N] <</A(s)/B<0A>>>]');
    expect(reparse('<<>>')).toBe('<<>>');
  });

  it('reads two integers followed by R as a reference and otherwise as integers', () => {
    expect(parse('12 0 R').value).toStrictEqual({ kind: 'reference', objectNumber: 12, generation: 0 });
    expect(reparse('[1 2 3 0 R 4 5]')).toBe('[1 2 3 0 R 4 5]');
    expect(reparse('[0 0 R -1 0 R]')).toBe('[0 0 R -1 0 R]');
    const single = parse('1 2');
    expect([single.value, single.end]).toStrictEqual([{ kind: 'integer', value: 1 }, 1]);
  });

  it('reports a warning once when a reference lookahead reads the token', () => {
    const { value, warnings } = parse('[1 2 /A#zz]');
    expect([value.kind, warnings.map(warning => warning.code)]).toStrictEqual(['array', ['malformed-name-escape']]);
  });

  it('uses the last of duplicate keys and warns', () => {
    const { value, warnings } = parse('<</MediaBox[0 0 100 100]/MediaBox[0 0 300 300]>>');
    expect(entryText(value, 'MediaBox')).toBe('[0 0 300 300]');
    expect(warnings).toStrictEqual([expect.objectContaining({ code: 'duplicate-key', offset: 24, key: pdfName('MediaBox').bytes })]);
  });

  // The lexer gives every later name with the same bytes the array it read first, so a warning that handed out that array would let a caller rename the key in objects read later.
  it('gives a duplicate-key warning its own copy of the key', () => {
    const warnings: Array<LoadWarning> = [];
    const warn = (warning: LoadWarning): void => {
      warnings.push(warning);
    };
    const context = { warn, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map<string, Uint8Array>() };
    parseObject(new Lexer({ bytes: encode('<</K 1 /K 2>>'), base: 0, final: true }, 0, context), 256);
    for (const warning of warnings) {
      warning.key?.fill(0x58);
    }
    const later = parseObject(new Lexer({ bytes: encode('<</K 3>>'), base: 0, final: true }, 0, context), 256);
    expect([warnings.length, entryText(later, 'K')]).toStrictEqual([1, '3']);
  });

  it.each([
    { length: 256, quoted: quotable(256) },
    { length: 257, quoted: `${quotable(256)}…` },
  ])('quotes at most 256 characters of a repeated key or a kept token in its warning ($length characters)', ({ length, quoted }) => {
    const name = quotable(length);
    const nested = 257;
    const shallow = parse(`[<</${name} 1 /${name} 2>> k${name.slice(1)}]`).warnings;
    const deep = parse(`${'<</A'.repeat(nested)}<</${name} 1 /${name} 2>>${'>>'.repeat(nested)}`, 1000).warnings;
    const kept = `k${quoted.slice(1)}`;
    // Each name past 127 bytes is also reported as too long, by its length alone.
    expect([...shallow, ...deep].flatMap(warning => (warning.code === 'name-too-long' ? [] : [warning.detail]))).toStrictEqual([
      `duplicate dictionary key /${quoted}`,
      `kept the token ${kept} as raw bytes (unknown-keyword)`,
      `duplicate dictionary key /${quoted}`,
    ]);
  });

  it('detects duplicate keys by their decoded bytes and warns at each repeat', () => {
    const spelt = parse('<</AB 1 /A#42 2>>');
    expect([entryText(spelt.value, 'AB'), spelt.warnings]).toStrictEqual([
      '2',
      [expect.objectContaining({ code: 'duplicate-key', offset: 8, key: pdfName('AB').bytes })],
    ]);
    const three = parse('<</K 1 /K 2 /K 3>>');
    expect([entryText(three.value, 'K'), three.warnings.map(warning => [warning.code, warning.offset])]).toStrictEqual([
      '3',
      [
        ['duplicate-key', 7],
        ['duplicate-key', 12],
      ],
    ]);
  });

  // With maxNames 1 the lexer shares only /A, so each later /B, the 127-byte key and the 128-byte key is an array of its own; with no table at all, every name is. The repeated /B is spelled /#42, so that keys are equal by their decoded bytes rather than by their spelling in the source.
  describe.each([
    { sharing: 'one shared name', names: (): Map<string, Uint8Array> => new Map(), maxNames: 1 },
    { sharing: 'no shared names', names: (): undefined => undefined, maxNames: undefined },
  ])('a repeated key the lexer does not share ($sharing)', ({ names, maxNames }) => {
    // Inside an array, so that the dictionary lies past a recursion depth of 0 and is read without recursion on that path.
    const source = `[<</A 1/B 2/${long(127)} 3/${long(128)} 4/#42 5/${long(127)} 6/${long(128)} 7>>]`;
    const repeats = [source.indexOf('/#42 5'), source.indexOf(`/${long(127)} 6`), source.indexOf(`/${long(128)} 7`)];

    it.each([
      { path: 'direct', read: (lexer: Lexer): PdfDirectObject => parseObject(lexer, 256) },
      { path: 'annotated', read: (lexer: Lexer): PdfDirectObject => parseAnnotated(lexer, 256).value },
      { path: 'without recursion', read: (lexer: Lexer): PdfDirectObject => parseObject(lexer, 256, undefined, 0) },
    ])('is compared by its bytes and warned at each repeat ($path)', ({ read }) => {
      const warnings: Array<LoadWarning> = [];
      const warn = (warning: LoadWarning): void => {
        warnings.push(warning);
      };
      const lexer = new Lexer({ bytes: encode(source), base: 0, final: true }, 0, {
        warn,
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        maxObjectBytes: Number.POSITIVE_INFINITY,
        names: names(),
        maxNames,
      });
      const value = read(lexer);
      const dictionary = value.kind === 'array' ? value.items[0] : undefined;
      expect([
        dictionary?.kind === 'dictionary' ? [...dictionary.entries.entries()].map(([key, entry]) => [latin1(key), entry]) : dictionary,
        warnings.flatMap(warning => (warning.code === 'duplicate-key' ? [[warning.offset, warning.key === undefined ? undefined : latin1(warning.key)]] : [])),
      ]).toStrictEqual([
        [
          ['A', { kind: 'integer', value: 1 }],
          ['B', { kind: 'integer', value: 5 }],
          [long(127), { kind: 'integer', value: 6 }],
          [long(128), { kind: 'integer', value: 7 }],
        ],
        [
          [repeats[0], 'B'],
          [repeats[1], long(127)],
          [repeats[2], long(128)],
        ],
      ]);
    });
  });

  it('treats null-valued entries as absent', () => {
    const { value } = parse('<</A null /B 1>>');
    expect([entry(value, 'A'), entry(value, 'B')]).toStrictEqual([undefined, { kind: 'integer', value: 1 }]);
  });

  it('keeps malformed tokens and unknown keywords as invalid objects with warnings', () => {
    const { value, warnings } = parse('[--300 300.5.5 foo]');
    expect(value).toStrictEqual({
      kind: 'array',
      items: [
        { kind: 'invalid', bytes: encode('--300'), reason: 'malformed-number' },
        { kind: 'invalid', bytes: encode('300.5.5'), reason: 'malformed-number' },
        { kind: 'invalid', bytes: encode('foo'), reason: 'unknown-keyword' },
      ],
    });
    expect(warnings.map(warning => [warning.code, warning.offset])).toStrictEqual([
      ['invalid-token', 1],
      ['invalid-token', 7],
      ['invalid-token', 15],
    ]);
  });

  it('keeps parsed keys that the public constructors would reject', () => {
    const { value } = parse(`<</A#00B 1 /${'k'.repeat(130)} 2>>`);
    expect(keyLengths(value)).toStrictEqual([3, 130]);
  });

  // ParseError carries no reason for PDF syntax, so the words that name the failing construct stand in for one.
  it.each([
    ['a dictionary key that is not a name', '<</A 1 2 3>>', 7, /name/],
    ['a dictionary key with no value', '<</A>>', 4, /no value/],
    ['an array at the end of data', '[1 2', 4, /end of data/],
    ['a dictionary value at the end of data', '<</A 1', 6, /end of data/],
    ['a dictionary open at the end of data', '<<', 2, /end of data/],
    ['a dictionary key at the end of data', '<</A', 4, /end of data/],
    ['a stray delimiter', ')', 0, /delimiter/],
    ['the keyword R without two integers', '[1 R]', 3, /keyword R/],
    ['the keyword R after a real generation', '[1 2.0 R]', 7, /keyword R/],
    ['the keyword obj inside an array', '[1 obj]', 3, /keyword obj/],
    ['a closing square bracket', ']', 0, /end of array/],
    ['a closing dictionary bracket', '>>', 0, /end of dictionary/],
  ] as const)('rejects %s at the offset of the offending token', (_, source, offset, words) => {
    expect(() => parse(source)).toThrow(ParseError);
    expect(() => parse(source)).toThrow(expect.objectContaining({ offset }));
    expect(() => parse(source)).toThrow(words);
  });

  it('limits nesting depth', () => {
    expect(parse('[[[1]]]', 3).value.kind).toBe('array');
    expect(parse('<</A<</B<</C 1>>>>>>', 3).value.kind).toBe('dictionary');
    expect(() => parse('[[[[1]]]]', 3)).toThrow(ResourceLimitError);
    expect(() => parse('[[[[1]]]]', 3)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    expect(() => parse('<</A<</B<</C<</D 1>>>>>>>>', 3)).toThrow(ResourceLimitError);
    expect(() => parse('<</A<</B<</C<</D 1>>>>>>>>', 3)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('limits the number of values in a direct object', () => {
    expect(text(parse('[1 2]', 256, 3).value)).toBe('[1 2]');
    expect(() => parse('[1 2 3]', 256, 3)).toThrow(ResourceLimitError);
    expect(() => parse('[1 2 3]', 256, 3)).toThrow(expect.objectContaining({ reason: 'object-values' }));
  });
});

describe.each([
  { mode: 'direct', read: parseObject },
  { mode: 'annotated', read: (lexer: Lexer, nesting: number, values: ValueLimit) => parseAnnotated(lexer, nesting, values).value },
])('$mode file object limits', ({ read }) => {
  it.each([
    { source: '[1 2 3]', count: 4, written: '[1 2 3]' },
    { source: '<</A 1>>', count: 3, written: '<</A 1>>' },
    { source: '<</A 1/A 2>>', count: 5, written: '<</A 2>>' },
    { source: '12 0 R', count: 1, written: '12 0 R' },
    { source: '[[]<</A[2]>>]', count: 6, written: '[[] <</A[2]>>]' },
  ])('counts $source as $count values', ({ source, count, written }) => {
    const parseAtLimit = (max: number): PdfDirectObject => {
      const lexer = new Lexer({ bytes: encode(source), base: 0, final: true }, 0, {
        warn: ignore,
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        maxObjectBytes: Number.POSITIVE_INFINITY,
        names: new Map(),
      });
      return read(lexer, 256, { max, reason: 'max-object-values' });
    };
    expect(text(parseAtLimit(count))).toBe(written);
    expect(() => parseAtLimit(count - 1)).toThrow(ResourceLimitError);
    expect(() => parseAtLimit(count - 1)).toThrow(expect.objectContaining({ reason: 'max-object-values' }));
  });
});

const annotated = (source: string, maxNesting = 256): SourceNode => {
  const lexer = new Lexer({ bytes: encode(source), base: 0, final: true }, 0, {
    warn: ignore,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
  });
  return parseAnnotated(lexer, maxNesting);
};

const spans = (node: SourceNode | undefined, source: string): Array<string> => [
  source.slice(node?.start, node?.end),
  ...(node?.items ?? []).map(item => source.slice(item.start, item.end)),
  ...(node?.entries ?? []).map(child => `${source.slice(child.keyStart, child.keyEnd)}=${source.slice(child.node.start, child.node.end)}`),
];

describe('annotated parser', () => {
  it('records the byte span of every value, entry and item', () => {
    const source = ' <</A#20B 1 0 R /C [ 0.242187 792.0 ] /D<</E(x)>> >> ';
    const node = annotated(source);
    expect(spans(node, source)).toStrictEqual([source.trim(), '/A#20B=1 0 R', '/C=[ 0.242187 792.0 ]', '/D=<</E(x)>>']);
    expect(spans(node.entries?.[1]?.node, source)).toStrictEqual(['[ 0.242187 792.0 ]', '0.242187', '792.0']);
    expect(text(node.value)).toBe('<</A#20B 1 0 R/C[0.242187 792]/D<</E(x)>>>>');
  });

  it('ends a number span at the number, not at the white space after it', () => {
    const source = '[1 2 ]';
    expect(spans(annotated(source), source)).toStrictEqual(['[1 2 ]', '1', '2']);
  });

  it('keeps every occurrence of a duplicate key while the value uses the last', () => {
    const source = '<</K 1/K 2>>';
    const node = annotated(source);
    expect(spans(node, source)).toStrictEqual([source, '/K=1', '/K=2']);
    expect(text(node.value)).toBe('<</K 2>>');
  });

  it.each([
    ['arrays', '[1]', '[[1]]'],
    ['dictionaries', '<</A 1>>', '<</A<</B 1>>>>'],
  ])('limits the nesting depth of %s', (_, atLimit, pastLimit) => {
    expect(text(annotated(atLimit, 1).value)).toBe(atLimit);
    expect(() => annotated(pastLimit, 1)).toThrow(ResourceLimitError);
    expect(() => annotated(pastLimit, 1)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });
});

type Mode = 'direct' | 'annotated';

const readers = {
  direct: (lexer: Lexer, maxNesting: number, values?: ValueLimit): PdfDirectObject => parseObject(lexer, maxNesting, values),
  annotated: (lexer: Lexer, maxNesting: number, values?: ValueLimit): PdfDirectObject => parseAnnotated(lexer, maxNesting, values).value,
} as const;

const fileLimit = (max: number): ValueLimit => ({ max, reason: 'max-object-values' });

interface Read {
  readonly lexer: Lexer;
  readonly warnings: Array<LoadWarning>;
}

const readerOf = (source: string, final = true): Read => {
  const warnings: Array<LoadWarning> = [];
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  return {
    lexer: new Lexer({ bytes: encode(source), base: 0, final }, 0, {
      warn,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
    }),
    warnings,
  };
};

// What a parse leaves behind: the value written back, or the error's class, reason and offset; then the warnings and the lexer's counts.
const record = (source: string, mode: Mode, maxNesting: number, values?: ValueLimit): Array<unknown> => {
  const { lexer, warnings } = readerOf(source);
  let outcome: Array<unknown>;
  try {
    outcome = ['value', text(readers[mode](lexer, maxNesting, values))];
  } catch (error: unknown) {
    outcome = error instanceof ResourceLimitError || error instanceof ParseError ? [error.name, error.reason, error.offset] : [error];
  }
  return [outcome, warnings.map(warning => [warning.code, warning.offset]), lexer.values, lexer.position];
};

// Arrays or dictionaries nested `depth` deep around the integer 7, written as serializeObject writes them.
const deepSource = (kind: 'array' | 'dictionary', depth: number): string =>
  kind === 'array' ? `${'['.repeat(depth)}7${']'.repeat(depth)}` : `${'<</A'.repeat(depth)} 7${'>>'.repeat(depth)}`;

// The first level, counted from the outside without recursion, whose node spans differ from those deepSource gives, or -1.
const firstWrongSpan = (kind: 'array' | 'dictionary', node: SourceNode, depth: number): number => {
  const length = deepSource(kind, depth).length;
  let current: SourceNode | undefined = node;
  for (let level = 0; level < depth; level++) {
    if (current === undefined) {
      return level;
    }
    const opener = kind === 'array' ? level : 4 * level;
    const end = kind === 'array' ? length - level : length - 2 * level;
    const first: SourceEntry | undefined = current.entries?.[0];
    const keyed = kind === 'array' || (first?.keyStart === opener + 2 && first.keyEnd === opener + 4);
    if (current.start !== opener || current.end !== end || !keyed) {
      return level;
    }
    current = kind === 'array' ? current.items?.[0] : first?.node;
  }
  return current?.start === (kind === 'array' ? depth : 4 * depth + 1) ? -1 : depth;
};

// An outer array holding 1, arrays down to a dictionary with a repeated key /A, whose /B array holds the deepest container, a dictionary with a repeated key /K; and 2 after them all.
const around = (depth: number): string => `[1 ${'['.repeat(depth - 4)}<</A 1/B[/x<</K 1/K 2>>3 0 R]/A 5>>${']'.repeat(depth - 4)} 2]`;
const written = (depth: number): string => `[1 ${'['.repeat(depth - 4)}<</A 5/B[/x <</K 2>> 3 0 R]>>${']'.repeat(depth - 4)} 2]`;

describe('nesting past the recursion depth', () => {
  // Each array is one value; each dictionary is one value and its key one more, and the integer inside them is the last.
  describe.each([
    { kind: 'array', count: 100_001, valuesAtRefusal: 100_000, positionAtRefusal: 100_000, positionAtLastValue: 100_001 },
    { kind: 'dictionary', count: 200_001, valuesAtRefusal: 199_999, positionAtRefusal: 399_998, positionAtLastValue: 400_002 },
  ] as const)('$kind', ({ kind, count, valuesAtRefusal, positionAtRefusal, positionAtLastValue }) => {
    const source = deepSource(kind, 100_000);

    it.each(['direct', 'annotated'] as const)('parses 100,000 levels %s when maxNesting allows them, without using the call stack per level', mode => {
      const { lexer } = readerOf(source);
      expect(text(readers[mode](lexer, 100_000, fileLimit(count)))).toBe(source);
      expect([lexer.values, lexer.position]).toStrictEqual([count, source.length]);
    });

    it('records the span of every level of an annotated parse 100,000 levels deep', () => {
      const { lexer } = readerOf(source);
      expect(firstWrongSpan(kind, parseAnnotated(lexer, 100_000), 100_000)).toBe(-1);
    });

    it.each(['direct', 'annotated'] as const)('refuses the level past a maxNesting of 99,999 after counting it (%s)', mode => {
      expect(record(source, mode, 99_999, fileLimit(count))).toStrictEqual([
        ['ResourceLimitError', 'max-nesting', undefined],
        [],
        valuesAtRefusal,
        positionAtRefusal,
      ]);
    });

    it.each(['direct', 'annotated'] as const)('refuses one value past maxObjectValues at the innermost value (%s)', mode => {
      expect(record(source, mode, 100_000, fileLimit(count - 1))).toStrictEqual([
        ['ResourceLimitError', 'max-object-values', undefined],
        [],
        count,
        positionAtLastValue,
      ]);
    });
  });

  // ParseError carries no reason for PDF syntax, so the words that name the failing construct stand in for one.
  it.each([
    ['a closing dictionary bracket in an array', `${'['.repeat(50_000)}>>`, 50_000, /end of dictionary/],
    ['a closing square bracket in a dictionary value', `${'<</A'.repeat(50_000)} ]`, 200_001, /end of array/],
    ['a dictionary key that is not a name', `${'<</A'.repeat(50_000)} 1 2 3>>`, 200_003, /name/],
    ['a dictionary key with no value', `${'<</A'.repeat(50_000)} 1/B>>`, 200_004, /no value/],
    ['an array at the end of data', `${'['.repeat(50_000)}1`, 50_001, /end of data/],
    ['a dictionary key at the end of data', `${'<</A'.repeat(50_000)} 1`, 200_002, /end of data/],
    ['a stray delimiter', `${'['.repeat(50_000)})`, 50_000, /delimiter/],
    ['the keyword obj', `${'['.repeat(50_000)}1 obj`, 50_002, /keyword obj/],
  ] as const)('rejects %s 50,000 levels deep at the offset of the offending token', (_, source, offset, words) => {
    for (const mode of ['direct', 'annotated'] as const) {
      expect(() => readers[mode](readerOf(source).lexer, 100_000)).toThrow(ParseError);
      expect(() => readers[mode](readerOf(source).lexer, 100_000)).toThrow(expect.objectContaining({ offset }));
      expect(() => readers[mode](readerOf(source).lexer, 100_000)).toThrow(words);
    }
  });

  it.each(['direct', 'annotated'] as const)('counts the end of data while reading an open array in a dictionary value (%s)', mode => {
    const source = `${'['.repeat(255)}<</A ${'['.repeat(50)}1`;
    expect(record(source, mode, 400)).toStrictEqual([['ParseError', undefined, 311], [], 309, 311]);
  });

  it('warns at each repeated key and keeps the last value 50,000 levels deep', () => {
    const outer = '<</A'.repeat(50_000);
    const source = `${outer}<</K 1/K 2/J 3/K 4>>${'>>'.repeat(50_000)}`;
    const { lexer, warnings } = readerOf(source);
    const value = parseAnnotated(lexer, 100_001);
    expect(text(value.value)).toBe(`${outer}<</K 4/J 3>>${'>>'.repeat(50_000)}`);
    expect(warnings.map(warning => [warning.code, warning.offset])).toStrictEqual([
      ['duplicate-key', outer.length + 6],
      ['duplicate-key', outer.length + 14],
    ]);
  });

  it.each(['direct', 'annotated'] as const)('gives no duplicate-key warning for a repeated key with no value 50,000 levels deep (%s)', mode => {
    // The key is refused for its missing value before it is compared with the keys before it.
    expect(record(`${'<</A'.repeat(50_000)} 1/A>>`, mode, 100_000)).toStrictEqual([['ParseError', undefined, 200_004], [], 100_002, 200_006]);
  });

  it('records the span of a reference and the value after it 50,000 levels deep', () => {
    const source = `${'['.repeat(50_000)}1 0 R 2${']'.repeat(50_000)}`;
    let node: SourceNode | undefined = parseAnnotated(readerOf(source).lexer, 50_000);
    for (let level = 1; level < 50_000; level++) {
      node = node?.items?.[0];
    }
    expect(spans(node, source)).toStrictEqual([`[1 0 R 2]`, '1 0 R', '2']);
  });

  describe.each([
    { depth: 256, values: 269 },
    { depth: 257, values: 270 },
  ])('the deepest container at depth $depth', ({ depth, values }) => {
    const source = around(depth);
    const inner = source.indexOf('<</K');
    const outer = source.indexOf('<</A');

    it.each(['direct', 'annotated'] as const)('parses with maxNesting at its depth and the content around it (%s)', mode => {
      expect(record(source, mode, depth, fileLimit(values))).toStrictEqual([
        ['value', written(depth)],
        [
          ['duplicate-key', inner + 6],
          ['duplicate-key', source.indexOf('/A 5')],
        ],
        values,
        source.length,
      ]);
    });

    it.each(['direct', 'annotated'] as const)('refuses it one level past maxNesting after counting it (%s)', mode => {
      // The values before the deepest dictionary: the containers above it, 1, /A, 1, /B and /x, and the deepest dictionary itself.
      expect(record(source, mode, depth - 1, fileLimit(values))).toStrictEqual([['ResourceLimitError', 'max-nesting', undefined], [], depth + 5, inner + 2]);
    });

    it.each(['direct', 'annotated'] as const)('refuses one value past maxObjectValues at the last value (%s)', mode => {
      expect(record(source, mode, depth, fileLimit(values - 1))).toStrictEqual([
        ['ResourceLimitError', 'max-object-values', undefined],
        [
          ['duplicate-key', inner + 6],
          ['duplicate-key', source.indexOf('/A 5')],
        ],
        values,
        source.length - 1,
      ]);
    });

    it('records the spans of the deepest dictionary and its entries', () => {
      let node: SourceNode | undefined = parseAnnotated(readerOf(source).lexer, depth).items?.[1];
      for (let level = 0; level < depth - 4; level++) {
        node = node?.items?.[0];
      }
      const deepest = node?.entries?.[1]?.node.items?.[1];
      expect(spans(node, source)).toStrictEqual([source.slice(outer, source.indexOf('>>]') + 2), '/A=1', '/B=[/x<</K 1/K 2>>3 0 R]', '/A=5']);
      expect(spans(deepest, source)).toStrictEqual(['<</K 1/K 2>>', '/K=1', '/K=2']);
    });
  });
});

// Uniform bytes rarely hit an escape, so half of the draws use only the bytes that the writer escapes and a few around them.
const special = (bytes: ReadonlyArray<number>, constraints: { minLength: number; maxLength: number }): fc.Arbitrary<Uint8Array> =>
  fc.array(fc.constantFrom(...bytes), constraints).map(items => Uint8Array.from(items));

describe('properties', () => {
  // ISO 32000-1:2008, 7.3.5: a name is 1 to 127 bytes other than null here, and Annex C, Table C.1 bounds integers.
  const name = fc.oneof(
    fc.uint8Array({ min: 1, minLength: 1, maxLength: 127 }),
    special([0x01, 0x09, 0x0a, 0x0d, 0x20, 0x23, 0x25, 0x28, 0x2f, 0x41, 0x7e, 0x7f, 0xff], { minLength: 1, maxLength: 127 }),
  );
  const stringBytes = fc.oneof(
    fc.uint8Array({ maxLength: 64 }),
    special([0x00, 0x08, 0x09, 0x0a, 0x0c, 0x0d, 0x28, 0x29, 0x5c, 0x41, 0x7f, 0xff], { minLength: 0, maxLength: 64 }),
  );
  // A whole real is written without a period and reads back as an integer, so reals are drawn with a nonzero fraction of at most 6 digits.
  const real = fc
    .tuple(fc.integer({ min: -1_000_000_000_000, max: 1_000_000_000_000 }), fc.integer({ min: 1, max: 6 }))
    .filter(([numerator, digits]) => numerator % 10 ** digits !== 0)
    .map(([numerator, digits]): PdfDirectObject => ({ kind: 'real', value: numerator / 10 ** digits }));
  const { value } = fc.letrec<{ value: PdfDirectObject }>(tie => ({
    value: fc.oneof(
      { depthSize: 'small', maxDepth: 5 },
      fc.constantFrom<PdfDirectObject>({ kind: 'null' }, { kind: 'boolean', value: true }, { kind: 'boolean', value: false }),
      fc.maxSafeInteger().map((number): PdfDirectObject => ({ kind: 'integer', value: number })),
      real,
      name.map((bytes): PdfDirectObject => ({ kind: 'name', bytes })),
      fc
        .tuple(stringBytes, fc.constantFrom('literal' as const, 'hex' as const))
        .map(([bytes, encoding]): PdfDirectObject => ({ kind: 'string', bytes, encoding })),
      fc
        .tuple(fc.integer({ min: 1, max: 2_147_483_647 }), fc.integer({ min: 0, max: 65_535 }))
        .map(([objectNumber, generation]): PdfDirectObject => ({ kind: 'reference', objectNumber, generation })),
      fc.array(tie('value'), { maxLength: 4 }).map((items): PdfDirectObject => ({ kind: 'array', items })),
      fc
        .array(fc.tuple(name, tie('value')), { maxLength: 4 })
        .map((entries): PdfDirectObject => ({ kind: 'dictionary', entries: new PdfDictionaryEntries(entries) })),
    ),
  }));

  it('reads back what serializeObject writes', async () => {
    await fc.assert(
      fc.property(value, original => {
        const written = serializeObject(original, { fractionDigits: 6 });
        const lexer = new Lexer({ bytes: written, base: 0, final: true }, 0, {
          warn: ignore,
          maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
          maxObjectBytes: Number.POSITIVE_INFINITY,
          names: new Map(),
        });
        expect(deepEqual(parseObject(lexer, 256), original, 'strict')).toBe(true);
      }),
    );
  });

  // Source text with the tokens that end a parse inside a container: stray delimiters, file keywords, a closer of the other kind, keys that are not names or have no value, and repeated keys. Each container is closed, so the closers after it never become part of it.
  const { source } = fc.letrec<{ source: string; arrayItem: string; entryValue: string }>(tie => ({
    source: fc.oneof(
      { depthSize: 'small', maxDepth: 4 },
      fc.array(tie('arrayItem'), { maxLength: 4 }).map(items => `[${items.join(' ')}]`),
      fc
        .array(fc.tuple(fc.constantFrom('/A', '/B', '/A', '/C', '1', '(k)'), tie('entryValue')), { maxLength: 4 })
        .map(entries => `<<${entries.map(([key, item]) => `${key} ${item}`).join(' ')}>>`),
    ),
    arrayItem: fc.oneof(
      { depthSize: 'small', maxDepth: 4 },
      fc.constantFrom('1', '-2', '3.5', '/N', '(s)', '<41>', 'true', 'null', 'foo', '1 0 R', '2 0', '1.2.3', ')', '}', 'obj', 'R', '>>'),
      tie('source'),
    ),
    entryValue: fc.oneof({ depthSize: 'small', maxDepth: 4 }, fc.constantFrom('7', '/V', '', ']', 'endobj'), tie('source')),
  }));

  // Spans relative to `shift`, written as text; the values under test are a few levels deep.
  const spanText = (node: SourceNode, shift: number): string =>
    `${String(node.start - shift)}-${String(node.end - shift)}(${(node.items ?? []).map(item => spanText(item, shift)).join(',')}${(node.entries ?? [])
      .map(child => `${String(child.keyStart - shift)}:${String(child.keyEnd - shift)}=${spanText(child.node, shift)}`)
      .join(',')})`;

  // Parses `inner` inside `padding` arrays and describes what it leaves with the padding taken away: offsets from the start of `inner`, values and keys not counting the padding arrays, and limits that count from the padding.
  const relative = (
    inner: string,
    padding: number,
    extraNesting: number,
    values: { max: number; reason: ValueLimit['reason'] } | null,
    mode: Mode,
  ): Array<unknown> => {
    const { lexer, warnings } = readerOf(`${'['.repeat(padding)}${inner}${']'.repeat(padding)}`);
    const limit = values === null ? undefined : { max: values.max + padding, reason: values.reason };
    let outcome: Array<unknown>;
    let consumed = padding;
    try {
      const node = mode === 'annotated' ? parseAnnotated(lexer, padding + extraNesting, limit) : undefined;
      let value = node === undefined ? parseObject(lexer, padding + extraNesting, limit) : node.value;
      let annotatedNode = node;
      for (let level = 0; level < padding; level++) {
        value = value.kind === 'array' ? (value.items[0] ?? { kind: 'null' }) : { kind: 'null' };
        annotatedNode = annotatedNode?.items?.[0];
      }
      outcome = ['value', text(value), annotatedNode === undefined ? null : spanText(annotatedNode, padding)];
      consumed = 2 * padding;
    } catch (error: unknown) {
      if (!(error instanceof ResourceLimitError || error instanceof ParseError)) {
        throw error;
      }
      outcome = [error.name, error.reason, error.offset === undefined ? undefined : error.offset - padding, error instanceof ParseError ? error.message : null];
    }
    return [
      outcome,
      warnings.map(warning => [warning.code, warning.detail, warning.offset === undefined ? undefined : warning.offset - padding]),
      lexer.values - padding,
      lexer.position - consumed,
    ];
  };

  it('parses a value nested past the recursion depth as it parses the same value a level deep', async () => {
    await fc.assert(
      fc.property(
        source,
        fc.integer({ min: 250, max: 300 }),
        fc.integer({ min: 0, max: 6 }),
        fc.option(fc.record({ max: fc.integer({ min: 0, max: 30 }), reason: fc.constantFrom('object-values' as const, 'max-object-values' as const) })),
        fc.constantFrom('direct' as const, 'annotated' as const),
        (inner, padding, extraNesting, values, mode) => {
          expect(relative(inner, padding, extraNesting, values, mode)).toStrictEqual(relative(inner, 1, extraNesting, values, mode));
        },
      ),
    );
  });

  // Everything a parse leaves: the value and its spans, or the error's class, reason, offset and message; the warnings in order; and the lexer's counts and position.
  const observed = (input: string, final: boolean, maxNesting: number, values: ValueLimit | undefined, mode: Mode, recursionDepth?: number): Array<unknown> => {
    const { lexer, warnings } = readerOf(input, final);
    let outcome: Array<unknown>;
    try {
      if (mode === 'annotated') {
        const node = parseAnnotated(lexer, maxNesting, values, recursionDepth);
        outcome = ['value', text(node.value), spanText(node, 0)];
      } else {
        outcome = ['value', text(parseObject(lexer, maxNesting, values, recursionDepth))];
      }
    } catch (error: unknown) {
      if (error instanceof WindowEndError) {
        outcome = [error.name];
      } else if (error instanceof ResourceLimitError || error instanceof ParseError) {
        outcome = [error.name, error.reason, error.offset, error.message];
      } else {
        throw error;
      }
    }
    return [outcome, warnings.map(warning => [warning.code, warning.detail, warning.key, warning.offset]), lexer.values, lexer.scanned, lexer.position];
  };

  it('parses any input past a lowered recursion depth as it parses it recursively, cut anywhere, at the end of the data or of a window', async () => {
    await fc.assert(
      fc.property(
        source.chain(input => fc.tuple(fc.constant(input), fc.integer({ min: 0, max: input.length }))),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 6 }),
        fc.option(fc.record({ max: fc.integer({ min: 1, max: 12 }), reason: fc.constantFrom('object-values' as const, 'max-object-values' as const) }), {
          nil: undefined,
        }),
        fc.constantFrom('direct' as const, 'annotated' as const),
        fc.boolean(),
        fc.boolean(),
        ([input, cut], recursionDepth, maxNesting, values, mode, whole, final) => {
          const bytes = whole ? input : input.slice(0, cut);
          expect(observed(bytes, final, maxNesting, values, mode, recursionDepth)).toStrictEqual(observed(bytes, final, maxNesting, values, mode));
        },
      ),
    );
  });
});

const lexerOf = (text: string): Lexer =>
  new Lexer({ bytes: latin1Bytes(text), base: 0, final: true }, 0, {
    maxTokenBytes: 65_536,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    warn: ignore,
    names: new Map(),
  });

describe('chargeLexer', () => {
  it('charges 128 per value and dictionary key and 1 per byte lexed', () => {
    // A dictionary, its two keys, an integer, an array and its two items: 7 values and keys.
    const text = '<</A 1 /B [2 3]>>';
    const lexer = lexerOf(text);
    parseObject(lexer, 8, { max: 100, reason: 'max-object-values' });
    const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    chargeLexer(meter, lexer);
    expect(meter.used).toBe(7 * 128 + text.length);
  });

  it('counts a byte again each time a seek makes the lexer read it again', () => {
    const lexer = lexerOf('/Name 12');
    lexer.next();
    lexer.next();
    lexer.seek(0);
    lexer.next();
    expect(lexer.scanned).toBe(8 + 5);
  });

  it('counts an unterminated string up to the end of the bytes, though no value is parsed', () => {
    const lexer = lexerOf('[1 (unterminated');
    expect(() => parseObject(lexer, 8, { max: 100, reason: 'max-object-values' })).toThrow(ParseError);
    // The array and the integer were counted before the string failed.
    expect([lexer.values, lexer.scanned]).toStrictEqual([2, 16]);
  });

  it('counts a token that passes maxTokenBytes up to where the limit stopped it', () => {
    const lexer = new Lexer({ bytes: latin1Bytes(' /ABCDEFGH'), base: 0, final: true }, 0, {
      maxTokenBytes: 4,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      warn: ignore,
      names: new Map(),
    });
    expect(() => lexer.next()).toThrow(expect.objectContaining({ reason: 'max-token-bytes' }));
    expect(lexer.scanned).toBe(5);
  });
});
