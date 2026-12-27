import type { SegmentedStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { IrregularToken, Keyword, Token } from './lexer.ts';
import type { LoadWarning } from './loadWarning.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { byteView } from '../object/spanView.ts';
import { allocatedLengths } from '../testing/allocatedLengths.ts';
import { comparison } from '../testing/byteComparison.ts';
import { atCuts, atEveryCut, cutPositions } from '../testing/streamCuts.ts';

import { DEFAULT_MAX_TOKEN_BYTES, Lexer, isTokenLimit, lexerForView } from './lexer.ts';
import { WindowEndError } from './windowEndError.ts';

const encode = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

const ignore = (): void => {
  // Warnings are not under test here.
};

const lexer = (text: string, final = true): Lexer =>
  new Lexer({ bytes: encode(text), base: 0, final }, 0, {
    warn: ignore,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
  });

const readShortToken = (text: string, final: boolean): Token =>
  new Lexer({ bytes: encode(text), base: 0, final }, 0, { warn: ignore, names: new Map(), maxTokenBytes: 4, maxObjectBytes: Number.POSITIVE_INFINITY }).next();

it('keeps a lone greater-than sign separate from the following token across spans', () => {
  const bytes = encode('>q');
  for (const data of [bytes, ...atEveryCut(bytes)]) {
    const source = lexerForView(byteView(data), 0, 0, true, {
      warn: ignore,
      names: new Map(),
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
    });
    expect([source.next(), source.next(), source.next()]).toStrictEqual([
      { kind: 'invalid', reason: 'stray-delimiter', start: 0, end: 1 },
      { kind: 'keyword', keyword: 'other', start: 1, end: 2 },
      { kind: 'eof', start: 2, end: 2 },
    ]);
  }
});

describe('token byte limit', () => {
  it('recognizes only token-byte and object-byte resource-limit errors', () => {
    expect(
      [
        new ResourceLimitError('max-token-bytes', 'token'),
        new ResourceLimitError('max-object-bytes', 'object'),
        new ResourceLimitError('max-processed-bytes', 'operation'),
        new Error('token'),
        { reason: 'max-token-bytes' },
        null,
      ].map(isTokenLimit),
    ).toStrictEqual([true, true, false, false, false, false]);
  });

  it.each([
    { syntax: 'name', source: '/#41', extra: 'B', token: { kind: 'name', bytes: Uint8Array.of(65), start: 0, end: 4, spelling: 'A' } },
    { syntax: 'number', source: '+.25', extra: '0', token: { kind: 'real', value: 0.25, start: 0, end: 4 } },
    { syntax: 'keyword', source: 'true', extra: 'x', token: { kind: 'keyword', keyword: 'true', start: 0, end: 4 } },
  ])('counts the source bytes of a $syntax', ({ source, extra, token }) => {
    expect(readShortToken(source, true)).toStrictEqual(token);
    // In a partial window, the cap must win as soon as the extra byte is visible.
    const overLimit = (): Token => readShortToken(source + extra, false);
    expect(overLimit).toThrow(ResourceLimitError);
    expect(overLimit).toThrow(expect.objectContaining({ reason: 'max-token-bytes' }));
  });

  it.each([
    { prefix: '/', body: 'a', token: { kind: 'name', bytes: new Uint8Array(65_535).fill(97), spelling: 'a'.repeat(65_535) } },
    { prefix: '+', body: '0', token: { kind: 'integer', value: 0 } },
    { prefix: '', body: 'a', token: { kind: 'keyword', keyword: 'other' } },
  ])('enforces the default for a token starting with "$prefix" and accepts long strings', ({ prefix, body, token }) => {
    const atLimit = prefix + body.repeat(65_536 - prefix.length);
    const actual = lexer(atLimit).next();
    const name = token.bytes;
    const expected = { ...token, start: 0, end: 65_536 };
    expect(actual.kind === 'name' && name !== undefined ? { ...actual, bytes: comparison(actual.bytes, name) } : actual).toStrictEqual(
      name === undefined ? expected : { ...expected, bytes: [name.byteLength, -1] },
    );
    const overLimit = (): Token => lexer(atLimit + body).next();
    expect(overLimit).toThrow(ResourceLimitError);
    expect(overLimit).toThrow(expect.objectContaining({ reason: 'max-token-bytes' }));
    const length = 65_537;
    const bytes = new Uint8Array(length).fill(97);
    for (const { source, encoding } of [
      { source: `(${'a'.repeat(length)})`, encoding: 'literal' },
      { source: `<${'61'.repeat(length)}>`, encoding: 'hex' },
    ]) {
      const string = lexer(source).next();
      expect(string.kind === 'string' ? { ...string, bytes: comparison(string.bytes, bytes) } : string).toStrictEqual({
        kind: 'string',
        bytes: [length, -1],
        encoding,
        start: 0,
        end: source.length,
      });
    }
  });
});

// A lexer over `data` that may allocate `maxObjectBytes` decoded bytes of strings and names, sharing `names` when given.
const capped = (data: Uint8Array | SegmentedStreamBytes, maxObjectBytes: number, names?: Map<string, Uint8Array>): Lexer =>
  lexerForView(byteView(data), 0, 0, true, { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes, names });

const tokens = (source: Lexer): Array<Token> => {
  const read: Array<Token> = [];
  for (let token = source.next(); token.kind !== 'eof'; token = source.next()) {
    read.push(token);
  }
  return read;
};

// The ResourceLimitError a read throws, or undefined when it returns; any other error fails the test. The read is made once, since a lexer moves on.
const refusalOf = (read: () => void): ResourceLimitError | undefined => {
  try {
    read();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error;
    }
    throw error;
  }
  return undefined;
};

// The same bytes cut in two, so that the string crosses spans and leaves the one-span copy.
const crossing = (bytes: Uint8Array): SegmentedStreamBytes => ({ byteLength: bytes.length, spans: [bytes.subarray(0, 3), bytes.subarray(3)] });

describe('object byte limit', () => {
  const decoded = 300;
  const letters = 'ab'.repeat(decoded / 2);
  it.each([
    { path: 'a literal string in one span', data: encode(`(${letters})`), token: { kind: 'string', encoding: 'literal' } },
    { path: 'an escaped literal string in one span', data: encode(`(\\n${letters.slice(1)})`), token: { kind: 'string', encoding: 'literal' } },
    { path: 'a literal string across spans', data: crossing(encode(`(${letters})`)), token: { kind: 'string', encoding: 'literal' } },
    { path: 'a hexadecimal string', data: encode(`<${'6162'.repeat(decoded / 2)}>`), token: { kind: 'string', encoding: 'hex' } },
    { path: 'a name with escapes', data: encode(`/${'#61#62'.repeat(decoded / 2)}`), token: { kind: 'name' } },
  ])('allocates $path at maxObjectBytes and refuses it one byte under', ({ path, data, token }) => {
    const expected = encode(path === 'an escaped literal string in one span' ? `\n${letters.slice(1)}` : letters);
    expect(capped(data, decoded).next()).toStrictEqual({ ...token, bytes: expected, start: 0, end: data.byteLength });
    const refused = (): Token => capped(data, decoded - 1).next();
    expect(refused).toThrow(ResourceLimitError);
    expect(refused).toThrow(expect.objectContaining({ reason: 'max-object-bytes' }));
  });

  it('counts decoded bytes, not source bytes: an octal escape counts 1, two hexadecimal digits 1 and an odd final digit 1', () => {
    const count = 50;
    const octal = encode(`(${String.raw`\101`.repeat(count)})`);
    const hex = encode(`<${'41'.repeat(count)}>`);
    const odd = encode('<414>');
    expect([capped(octal, count).next(), capped(hex, count).next(), capped(odd, 2).next()]).toStrictEqual([
      { kind: 'string', bytes: new Uint8Array(count).fill(0x41), encoding: 'literal', start: 0, end: octal.length },
      { kind: 'string', bytes: new Uint8Array(count).fill(0x41), encoding: 'hex', start: 0, end: hex.length },
      { kind: 'string', bytes: Uint8Array.of(0x41, 0x40), encoding: 'hex', start: 0, end: odd.length },
    ]);
    for (const [data, cap] of [
      [octal, count - 1],
      [hex, count - 1],
      [odd, 1],
    ] as const) {
      expect(refusalOf(() => capped(data, cap).next())?.reason).toBe('max-object-bytes');
    }
  });

  it('counts every string and name one lexer reads, a name its table already holds included, and refuses at the one that passes the bound', () => {
    const data = encode('[/Ab (cd) /Ab <6566>]');
    const all = [
      { kind: 'arrayOpen', start: 0, end: 1 },
      { kind: 'name', bytes: encode('Ab'), start: 1, end: 4, spelling: 'Ab' },
      { kind: 'string', bytes: encode('cd'), encoding: 'literal', start: 5, end: 9 },
      { kind: 'name', bytes: encode('Ab'), start: 10, end: 13, spelling: 'Ab' },
      { kind: 'string', bytes: encode('ef'), encoding: 'hex', start: 14, end: 20 },
      { kind: 'arrayClose', start: 20, end: 21 },
    ];
    expect(tokens(capped(data, 8, new Map()))).toStrictEqual(all);
    // One byte fewer refuses the last string, and two fewer the second spelling of a name the table already holds, after the tokens before it.
    for (const [cap, read] of [
      [7, 4],
      [5, 3],
    ] as const) {
      const source = capped(data, cap, new Map());
      expect(Array.from({ length: read }, () => source.next())).toStrictEqual(all.slice(0, read));
      expect(refusalOf(() => source.next())?.reason).toBe('max-object-bytes');
    }
    // Each lexer counts from zero, so a second parse of the same bytes allocates as much again.
    expect(tokens(capped(data, 8, new Map()))).toStrictEqual(all);
  });

  it.each([
    { path: 'in one span', data: encode('  (abcdef)'), scanned: 7 },
    { path: 'escaped', data: encode(String.raw`  (\nbcdef)`), scanned: 8 },
    { path: 'across spans', data: crossing(encode('  (abcdef)')), scanned: 7 },
    { path: 'hexadecimal', data: encode('  <616263646566>'), scanned: 11 },
  ])('counts a refused string $path as scanned through the source of the byte that passed the bound', ({ data, scanned }) => {
    const source = capped(data, 3);
    expect(refusalOf(() => source.next())?.reason).toBe('max-object-bytes');
    expect(source.scanned).toBe(scanned);
  });

  // ISO 32000-1:2008, 7.3.4.2: the fourth decoded byte, one past the bound of 3 and the last of the string, comes from an escape of Table 3, an octal escape that the closing parenthesis ends, or a CR LF read as one LF, each ending at offset 8.
  it.each([
    { path: 'an escape of Table 3', text: String.raw`  (abc\n)`, last: 0x0a },
    { path: 'an octal escape that a byte other than a digit ends', text: String.raw`  (abc\1)`, last: 0x01 },
    { path: 'a CR LF', text: '  (abc\r\n)', last: 0x0a },
  ])(
    'allocates a string whose last byte is $path at maxObjectBytes, and refuses it one byte under as scanned through it, in one span and cut at each byte',
    ({ text, last }) => {
      const bytes = encode(text);
      for (const data of [bytes, ...atEveryCut(bytes)]) {
        expect(capped(data, 4).next()).toStrictEqual({ kind: 'string', bytes: Uint8Array.of(0x61, 0x62, 0x63, last), encoding: 'literal', start: 2, end: 9 });
        const source = capped(data, 3);
        expect([refusalOf(() => source.next())?.reason, source.scanned]).toStrictEqual(['max-object-bytes', 8]);
      }
    },
  );

  // ISO 32000-1:2008, 7.3.4.2: "Balanced pairs of parentheses within a string require no special treatment", so the opening parenthesis at offset 6 is the fourth decoded byte.
  it('refuses a string whose fourth decoded byte is a nested parenthesis under a bound of 3 as scanned through it, in one span and cut at each byte', () => {
    const bytes = encode('  (abc())');
    for (const data of [bytes, ...atEveryCut(bytes)]) {
      const source = capped(data, 3);
      expect([refusalOf(() => source.next())?.reason, source.scanned]).toStrictEqual(['max-object-bytes', 7]);
    }
  });

  // ISO 32000-1:2008, 7.3.4.3: the odd final digit 7, read as followed by 0, is the fourth decoded byte, and the closing angle bracket at offset 10 completes it.
  it('allocates a hexadecimal string whose last byte is an odd final digit at maxObjectBytes, and refuses it one byte under as scanned through the closing bracket, in one span and cut at each byte', () => {
    const bytes = encode('  <6162637>');
    for (const data of [bytes, ...atEveryCut(bytes)]) {
      expect(capped(data, 4).next()).toStrictEqual({ kind: 'string', bytes: Uint8Array.of(0x61, 0x62, 0x63, 0x70), encoding: 'hex', start: 2, end: 11 });
      const source = capped(data, 3);
      expect([refusalOf(() => source.next())?.reason, source.scanned]).toStrictEqual(['max-object-bytes', 11]);
    }
  });

  it('counts a refused name as scanned to its end', () => {
    const source = capped(encode(' /abcd /e'), 3);
    expect(refusalOf(() => source.next())?.reason).toBe('max-object-bytes');
    expect(source.scanned).toBe(6);
  });

  it.each([
    { path: 'a literal string', source: `(${'a'.repeat(100_000)})` },
    { path: 'an escaped literal string', source: `(\\n${'a'.repeat(99_999)})` },
    { path: 'a hexadecimal string', source: `<${'61'.repeat(100_000)}>` },
  ])('allocates nothing for $path it refuses', ({ source }) => {
    const bytes = encode(source);
    for (const data of [bytes, crossing(bytes)]) {
      const { result, lengths } = allocatedLengths(() => refusalOf(() => capped(data, 1000).next())?.reason);
      expect([result, lengths]).toStrictEqual(['max-object-bytes', []]);
    }
  });

  it('allocates an empty string under a bound of 0 and refuses one byte', () => {
    expect([capped(encode('()'), 0).next(), capped(encode('<>'), 0).next(), capped(encode('/'), 0).next()]).toStrictEqual([
      { kind: 'string', bytes: new Uint8Array(), encoding: 'literal', start: 0, end: 2 },
      { kind: 'string', bytes: new Uint8Array(), encoding: 'hex', start: 0, end: 2 },
      { kind: 'name', bytes: new Uint8Array(), start: 0, end: 1 },
    ]);
    for (const source of ['(a)', String.raw`(\na)`, '<61>', '/a']) {
      expect(refusalOf(() => capped(encode(source), 0).next())?.reason).toBe('max-object-bytes');
    }
  });
});

// ISO 32000-1:2008, 7.3.4.2: each escape of Table 3; octal escapes of one, two and three digits, two whose high-order overflow is ignored and one followed by a fourth digit, which is read as itself; an escape Table 3 does not list, whose backslash is dropped; line continuations after CR, LF and CR LF; a CR, a CR LF and an LF, each read as one LF; balanced parentheses; and an octal escape and a CR just before the closing parenthesis.
const LITERAL = encode(`(${String.raw`\n\r\t\b\f\(\)\\\101\7\77\777\400\1234\q`}a\\\rb\\\nc\\\r\nde\rf\r\ng\n(h(i)j)\\5\r)`);
// Table 3's escapes; the octal escapes; the escape Table 3 does not list; the continued lines; the end-of-line markers; the parentheses; the last escape and CR.
const LITERAL_BYTES = Uint8Array.from(
  [
    [0x0a, 0x0d, 0x09, 0x08, 0x0c, 0x28, 0x29, 0x5c],
    [0x41, 0x07, 0x3f, 0xff, 0x00, 0x53, 0x34],
    [0x71],
    [0x61, 0x62, 0x63, 0x64],
    [0x65, 0x0a, 0x66, 0x0a, 0x67, 0x0a],
    [0x28, 0x68, 0x28, 0x69, 0x29, 0x6a, 0x29],
    [0x05, 0x0a],
  ].flat(),
);
// ISO 32000-1:2008, 7.3.4.3: white space of each kind between and inside digit pairs, digits of both cases, and an odd final digit read as followed by 0.
const HEX = encode('< 41 4a\n\tb\r\nC\f0\u0000d E f7 >');
const HEX_BYTES = Uint8Array.of(0x41, 0x4a, 0xbc, 0x0d, 0xef, 0x70);

// The offsets of the tokens of `text` a lexer reports as irregular.
const reportedIrregular = (text: string): Array<number> => {
  const offsets: Array<number> = [];
  const source = lexerForView(byteView(encode(text)), 0, 0, true, {
    warn: ignore,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    irregularToken: offset => {
      offsets.push(offset);
    },
  });
  tokens(source);
  return offsets;
};

describe('strings decoded in two passes', () => {
  it.each([
    { path: 'a literal string', data: LITERAL, token: { kind: 'string', bytes: LITERAL_BYTES, encoding: 'literal' }, irregular: [[0, 'string']] },
    { path: 'a hexadecimal string', data: HEX, token: { kind: 'string', bytes: HEX_BYTES, encoding: 'hex' }, irregular: [] },
  ])('decodes $path in one span and cut at each byte, allocated at maxObjectBytes and refused one byte under', ({ data, token, irregular }) => {
    for (const cut of [data, ...atEveryCut(data)]) {
      const reported: Array<readonly [number, IrregularToken]> = [];
      const source = lexerForView(byteView(cut), 0, 0, true, {
        warn: ignore,
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        maxObjectBytes: token.bytes.length,
        irregularToken: (offset, kind) => {
          reported.push([offset, kind]);
        },
      });
      expect([source.next(), source.scanned, reported]).toStrictEqual([{ ...token, start: 0, end: data.length }, data.length, irregular]);
      expect(refusalOf(() => capped(cut, token.bytes.length - 1).next())?.reason).toBe('max-object-bytes');
    }
  });

  it('reports a literal string as irregular for a CR in its source, a line continuation included, and not for the escape that stands for one', () => {
    expect([
      reportedIrregular(String.raw`(a\rb) (c)`),
      reportedIrregular('(a) (b\\\rc)'),
      reportedIrregular('(a) (b\rc)'),
      reportedIrregular('(a\\\nb)'),
    ]).toStrictEqual([[], [4], [4], []]);
  });

  it.each([
    { path: 'a literal string', data: LITERAL, length: LITERAL_BYTES.length },
    { path: 'a hexadecimal string', data: HEX, length: HEX_BYTES.length },
    { path: 'a literal string with nothing to decode', data: encode(`(${'ab'.repeat(5000)}(c))`), length: 10_003 },
  ])('allocates $path it reads once, at its decoded length, in one span and across spans', ({ data, length }) => {
    for (const cut of [data, crossing(data)]) {
      const { result, lengths } = allocatedLengths(() => capped(cut, Number.POSITIVE_INFINITY).next());
      expect([result.kind === 'string' ? result.bytes.length : -1, lengths]).toStrictEqual([length, [length]]);
    }
  });
});

// A string of `length` source bytes, plain, escaped or hexadecimal, and the bytes it decodes to.
const stringOfLength = (length: number, shape: 'plain' | 'escaped' | 'hexadecimal'): { text: string; bytes: Uint8Array } => {
  if (shape === 'hexadecimal') {
    const digits = length - 2;
    return { text: `<${'6'.repeat(digits)}>`, bytes: Uint8Array.from({ length: Math.ceil(digits / 2) }, (_, index) => (2 * index + 1 < digits ? 0x66 : 0x60)) };
  }
  if (shape === 'escaped') {
    const bytes = new Uint8Array(length - 3).fill(0x61);
    bytes[0] = 0x0a;
    return { text: `(\\n${'a'.repeat(length - 4)})`, bytes };
  }
  return { text: `(${'a'.repeat(length - 2)})`, bytes: new Uint8Array(length - 2).fill(0x61) };
};

// The string token after `/K `, with one value read, the lexer's scanned bytes after it, and the work passed to each poll and each check of the work left; flat, and with spans cut 65,535, 65,536 and 65,537 bytes into the string.
const stringPolls = (length: number, shape: 'plain' | 'escaped' | 'hexadecimal', hooked: boolean) => {
  const prefix = '/K ';
  const bytes = encode(`${prefix}${stringOfLength(length, shape).text}`);
  const at = prefix.length + 65_535;
  const cuts = [
    bytes,
    { byteLength: bytes.length, spans: [bytes.subarray(0, at), bytes.subarray(at, at + 1), bytes.subarray(at + 1, at + 2), bytes.subarray(at + 2)] },
  ];
  return cuts.map(data => {
    const polls: Array<number> = [];
    const checks: Array<number> = [];
    const context = {
      warn: ignore,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      ...(hooked && {
        poll: (pending: number) => {
          polls.push(pending);
        },
        checkPending: (pending: number) => {
          checks.push(pending);
        },
      }),
    };
    const source = lexerForView(byteView(data), 0, 0, true, context);
    source.next();
    source.values = 1;
    const token = source.next();
    return { token, scanned: source.scanned, polls, checks };
  });
};

describe('polling long strings', () => {
  // Each hook is passed VALUE_WEIGHT (128) for the value read, the 2 bytes of `/K` scanned, and the space and the string so far.
  it.each([
    [65_536, []],
    [65_537, [65_667]],
    [2 * 65_536, [65_667]],
    [2 * 65_536 + 1, [65_667, 131_203]],
  ])(
    'polls and checks the work left of a string of %i source bytes at each 65,536 bytes of it, and reads the same token and scanned bytes as with neither',
    (length, polls) => {
      for (const shape of ['plain', 'escaped', 'hexadecimal'] as const) {
        const token = {
          kind: 'string',
          bytes: stringOfLength(length, shape).bytes,
          encoding: shape === 'hexadecimal' ? 'hex' : 'literal',
          start: 3,
          end: 3 + length,
        };
        const expected = { token, scanned: 3 + length };
        expect(stringPolls(length, shape, true)).toStrictEqual([
          { ...expected, polls, checks: polls },
          { ...expected, polls, checks: polls },
        ]);
        expect(stringPolls(length, shape, false)).toStrictEqual([
          { ...expected, polls: [], checks: [] },
          { ...expected, polls: [], checks: [] },
        ]);
      }
    },
  );

  it.each(['checkPending', 'poll'] as const)(
    'ends the read of a string with what %s throws, allocating nothing and counting the string up to that point as scanned',
    hook => {
      const stop = new Error('stopped');
      for (const shape of ['plain', 'escaped', 'hexadecimal'] as const) {
        const bytes = encode(stringOfLength(3 * 65_536, shape).text);
        for (const data of [bytes, crossing(bytes)]) {
          const called: Array<string> = [];
          const source = lexerForView(byteView(data), 0, 0, true, {
            warn: ignore,
            maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
            maxObjectBytes: Number.POSITIVE_INFINITY,
            checkPending: () => {
              called.push('checkPending');
              if (hook === 'checkPending') {
                throw stop;
              }
            },
            poll: () => {
              called.push('poll');
              throw stop;
            },
          });
          const { result, lengths } = allocatedLengths(() => {
            try {
              source.next();
              return undefined;
            } catch (error: unknown) {
              return error;
            }
          });
          expect([result, lengths, source.scanned, called]).toStrictEqual([stop, [], 65_536, hook === 'poll' ? ['checkPending', 'poll'] : ['checkPending']]);
        }
      }
    },
  );
});

interface Lexed {
  tokens: Array<Token>;
  warnings: Array<LoadWarning>;
}

const lex = (text: string): Lexed => {
  const warnings: Array<LoadWarning> = [];
  const source = new Lexer({ bytes: encode(text), base: 0, final: true }, 0, {
    warn: warning => {
      warnings.push(warning);
    },
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
  });
  const tokens: Array<Token> = [];
  for (let token = source.next(); token.kind !== 'eof'; token = source.next()) {
    tokens.push(token);
  }
  return { tokens, warnings };
};

const summary = (token: Token): number | string => {
  if (token.kind === 'integer' || token.kind === 'real') {
    return token.value;
  }
  if (token.kind === 'invalid') {
    return token.reason;
  }
  if (token.kind === 'keyword') {
    return token.keyword;
  }
  if (token.kind === 'name') {
    return `/${String.fromCodePoint(...token.bytes)}`;
  }
  if (token.kind === 'string') {
    return token.encoding;
  }
  return token.kind;
};

const summaries = (text: string): Array<number | string> => lex(text).tokens.map(token => summary(token));

const stringBytes = (text: string): Array<Array<number>> => {
  const strings: Array<Array<number>> = [];
  for (const token of lex(text).tokens) {
    if (token.kind === 'string') {
      strings.push([...token.bytes]);
    }
  }
  return strings;
};

const nameLengths = (text: string): Array<number> => lex(text).tokens.map(token => (token.kind === 'name' ? token.bytes.length : -1));

const sameNameArray = (left: Token, right: Token): boolean => left.kind === 'name' && right.kind === 'name' && left.bytes === right.bytes;

describe('pdf lexer', () => {
  it('copies plain literals within one span and decodes across spans with the same byte charge', () => {
    const left = Object.assign(encode(' (Az)\n(Cr'), { subarray: () => Uint8Array.of(0) });
    const right = encode('oss) (By)');
    const view = byteView({ byteLength: left.length + right.length, spans: [left, right] });
    const source = lexerForView(view, 70, 0, true, { warn: ignore, maxTokenBytes: 4, maxObjectBytes: Number.POSITIVE_INFINITY });
    const slice = vi.spyOn(Uint8Array.prototype, 'slice');
    const read = Array.from({ length: 3 }, () => [source.next(), source.scanned]);
    const slices = slice.mock.calls.length;
    slice.mockRestore();
    left.fill(0);
    right.fill(0);
    expect(read).toStrictEqual([
      [{ kind: 'string', bytes: encode('Az'), encoding: 'literal', start: 1, end: 5 }, 5],
      [{ kind: 'string', bytes: encode('Cross'), encoding: 'literal', start: 6, end: 13 }, 13],
      [{ kind: 'string', bytes: encode('By'), encoding: 'literal', start: 14, end: 18 }, 18],
    ]);
    expect(slices).toBe(0);
  });

  // ISO 32000-1:2008, 7.3.4.2 sets no length for a literal string, so an escaped one is counted first and written into one array of its exact length.
  it.each([298, 200_000])('writes an escaped literal string of %i decoded bytes into one array of its exact length', decoded => {
    const bytes = encode(`     (\\n${'a'.repeat(decoded - 1)}) `);
    const views = [byteView(bytes), byteView({ byteLength: bytes.length, spans: [bytes.subarray(0, 150), bytes.subarray(150)] })];
    const read = views.map(view => {
      const { result, lengths } = allocatedLengths(() =>
        lexerForView(view, 0, 0, true, { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY }).next(),
      );
      return [result, lengths];
    });
    const expected = [{ kind: 'string', bytes: encode(`\n${'a'.repeat(decoded - 1)}`), encoding: 'literal', start: 5, end: 8 + decoded }, [decoded]];
    expect(read).toStrictEqual([expected, expected]);
  });

  it('reports a name whose escape lacks two hexadecimal digits to the irregular-token callback', () => {
    const irregular: Array<readonly [number, string]> = [];
    const source = new Lexer({ bytes: encode('/A#G1 /B#41 /C#4'), base: 40, final: true }, 0, {
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      warn: ignore,
      irregularToken: (offset, kind) => {
        irregular.push([offset, kind]);
      },
    });
    // ISO 32000-1:2008, 7.3.5: a name escape has two hexadecimal digits; the malformed spelling is preserved.
    expect([source.next(), source.next(), source.next(), source.next()]).toStrictEqual([
      { kind: 'name', bytes: Uint8Array.of(65, 35, 71, 49), start: 0, end: 5 },
      { kind: 'name', bytes: Uint8Array.of(66, 65), start: 6, end: 11 },
      { kind: 'name', bytes: Uint8Array.of(67, 35, 52), start: 12, end: 16 },
      { kind: 'eof', start: 16, end: 16 },
    ]);
    expect(irregular).toStrictEqual([
      [40, 'name'],
      [52, 'name'],
    ]);
  });

  it('reads the integer and real forms of 7.3.3', () => {
    expect(summaries('123 43445 +17 -98 0')).toStrictEqual([123, 43_445, 17, -98, 0]);
    expect(summaries('34.5 -3.62 +123.6 4. -.002 0.0 .5')).toStrictEqual([34.5, -3.62, 123.6, 4, -0.002, 0, 0.5]);
    expect(lex('4. 4').tokens.map(token => token.kind)).toStrictEqual(['real', 'integer']);
  });

  it('reads negative zero as zero', () => {
    const values = lex('-0 -0.0').tokens.map(token => (token.kind === 'integer' || token.kind === 'real' ? [token.kind, Object.is(token.value, 0)] : []));
    expect(values).toStrictEqual([
      ['integer', true],
      ['real', true],
    ]);
  });

  it('keeps malformed numbers as invalid tokens instead of inventing values', () => {
    expect(summaries('--5 1.2.3 3e2 - . +')).toStrictEqual(Array.from({ length: 6 }, () => 'malformed-number'));
    expect(summaries('9007199254740991 9007199254740992 9007199254740993 -9007199254740993')).toStrictEqual([
      9_007_199_254_740_991,
      'integer-out-of-range',
      'integer-out-of-range',
      'integer-out-of-range',
    ]);
    expect(summaries(`1${'0'.repeat(400)}.0`)).toStrictEqual(['real-out-of-range']);
    expect(lex(' --300 ').tokens).toStrictEqual([{ kind: 'invalid', reason: 'malformed-number', start: 1, end: 6 }]);
  });

  // 15 digits are the most that the fast path reads by division; in the 16-digit cases, digits accumulated in a double and divided once round differently from Number().
  it.each([
    '-0.0',
    '-.0',
    '-0.',
    '+0.',
    '+.5',
    '5.',
    '-5.',
    '000.5',
    '-0000000000000.25',
    '0000000000000000.25',
    '.000000000000001',
    '-.000000000000001',
    '123456789012345.',
    '-12345678.9012345',
    '99999999999999.9',
    '988.0044406058927',
    '-99.95696401807801',
    '+901110828492470.3',
    '0.1234567890123456789',
  ])('reads the real %s as Number() rounds its spelling, with zero unsigned', text => {
    const value = Number(text);
    expect(lex(text).tokens).toStrictEqual([{ kind: 'real', value: value === 0 ? 0 : value, start: 0, end: text.length }]);
  });

  it('recognises keywords and reports other regular runs as operators', () => {
    expect(summaries('true false null obj endobj stream endstream R xref trailer startxref BT Tf')).toStrictEqual([
      'true',
      'false',
      'null',
      'obj',
      'endobj',
      'stream',
      'endstream',
      'R',
      'xref',
      'trailer',
      'startxref',
      'other',
      'other',
    ]);
  });

  it('decodes names with number-sign escapes and the empty name', () => {
    expect(summaries('/Name1 /A#20B /#23 / /a#2F /a#2f')).toStrictEqual(['/Name1', '/A B', '/#', '/', '/a/', '/a/']);
    expect(lex('/Type/Page').tokens.map(token => [token.start, token.end])).toStrictEqual([
      [0, 5],
      [5, 10],
    ]);
  });

  it('keeps malformed name escapes, null bytes and long names with warnings', () => {
    const text = `/A#4 /B#G1 /C#00 /${'x'.repeat(128)}`;
    expect(nameLengths(text)).toStrictEqual([3, 4, 2, 128]);
    expect(lex(text).warnings.map(warning => [warning.code, warning.offset])).toStrictEqual([
      ['malformed-name-escape', 2],
      ['malformed-name-escape', 7],
      ['name-contains-null', 11],
      ['name-too-long', 17],
    ]);
    // Annex C, Table C.1 limits the decoded name to 127 bytes, not its spelling: the second name is 129 bytes long as written.
    const atLimit = `/${'x'.repeat(127)} /#41${'x'.repeat(126)}`;
    expect([nameLengths(atLimit), lex(atLimit).warnings]).toStrictEqual([[127, 127], []]);
  });

  it('reports warning offsets in the source, not in the window', () => {
    const warnings: Array<LoadWarning> = [];
    const source = new Lexer({ bytes: encode(`/A#4 /${'x'.repeat(128)}`), base: 100, final: true }, 0, {
      warn: warning => {
        warnings.push(warning);
      },
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
    });
    source.next();
    source.next();
    expect(warnings.map(warning => [warning.code, warning.offset])).toStrictEqual([
      ['malformed-name-escape', 102],
      ['name-too-long', 105],
    ]);
  });

  it('interns identical names and only those', () => {
    const source = lexer('/Type /Type /Typf');
    const [first, second, third] = [source.next(), source.next(), source.next()];
    expect([sameNameArray(first, second), sameNameArray(first, third)]).toStrictEqual([true, false]);
  });

  it('shares the arrays of at most maxNames distinct names, each of at most 127 bytes, and gives any other name an array of its own', () => {
    // With maxNames 3, /A, /B and the 127-byte name fill the table; /C, the fourth distinct name, and the 128-byte name are never added, so their second readings are new arrays.
    const long = 'L'.repeat(127);
    const names = new Map<string, Uint8Array>();
    const source = new Lexer({ bytes: encode(`/A /B /${long} /${long}L /C /A /B /${long} /${long}L /C`), base: 0, final: true }, 0, {
      warn: ignore,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names,
      maxNames: 3,
    });
    const tokens = Array.from({ length: 10 }, () => source.next());
    expect(tokens.slice(0, 5).map((token, index) => sameNameArray(token, tokens[index + 5] ?? token))).toStrictEqual([true, true, true, false, false]);
    expect([...names.keys()]).toStrictEqual(['A', 'B', long]);
  });

  it('decodes the escapes of Table 3 and ignores a backslash before any other byte', () => {
    expect(stringBytes(String.raw`(\n\r\t\b\f\(\)\\\q)`)).toStrictEqual([[0x0a, 0x0d, 0x09, 0x08, 0x0c, 0x28, 0x29, 0x5c, 0x71]]);
    expect(stringBytes(String.raw`(\0053 \053 \53 \777 \7)`)).toStrictEqual([[5, 0x33, 0x20, 0x2b, 0x20, 0x2b, 0x20, 0xff, 0x20, 7]]);
    // 8 is not an octal digit, so it ends the escape and stays in the string.
    expect(stringBytes(String.raw`(\18)`)).toStrictEqual([[0x01, 0x38]]);
  });

  it('keeps balanced parentheses and normalises line ends in literal strings', () => {
    expect(stringBytes('(a(b)c)')).toStrictEqual([[0x61, 0x28, 0x62, 0x29, 0x63]]);
    expect(stringBytes('(a\r\nb\rc\nd)')).toStrictEqual([[0x61, 0x0a, 0x62, 0x0a, 0x63, 0x0a, 0x64]]);
    expect(stringBytes('(a\\\r\nb\\\rc\\\nd)')).toStrictEqual([[0x61, 0x62, 0x63, 0x64]]);
    expect(lex('(x) (y)').tokens.map(token => [token.start, token.end])).toStrictEqual([
      [0, 3],
      [4, 7],
    ]);
  });

  it('reads hexadecimal strings with white space and an odd final digit', () => {
    expect(stringBytes('<901FA3> < 90 1f\nA >')).toStrictEqual([
      [0x90, 0x1f, 0xa3],
      [0x90, 0x1f, 0xa0],
    ]);
    expect(lex('<> ()').tokens.map(token => summary(token))).toStrictEqual(['hex', 'literal']);
  });

  it('pads an odd zero hexadecimal digit instead of dropping it', () => {
    // ISO 32000-1:2008, 7.3.4.3: an odd final hexadecimal digit gets a low nibble of zero.
    expect(stringBytes('<0> <1> <A0 0>')).toStrictEqual([[0], [0x10], [0xa0, 0]]);
  });

  // ISO 32000-1:2008, 7.3.4.3: a hexadecimal string holds the digits 0-9 and A-F or a-f.
  it('reads every hexadecimal digit in either case', () => {
    expect(stringBytes('<0123456789> <abcdef> <ABCDEF>')).toStrictEqual([
      [0x01, 0x23, 0x45, 0x67, 0x89],
      [0xab, 0xcd, 0xef],
      [0xab, 0xcd, 0xef],
    ]);
  });

  // ISO 32000-1:2008, 7.3.4.3: a hexadecimal string is written as hexadecimal digits and white space only, so the byte next to each digit range is rejected.
  it.each([':', '@', 'G', '`', 'g'])('rejects %s, one past a hexadecimal digit range', character => {
    const source = `<0${character}>`;
    expect(() => lex(source)).toThrow(ParseError);
    expect(() => lex(source)).toThrow(expect.objectContaining({ offset: 2 }));
    expect(() => lex(source)).toThrow(/digit/);
  });

  it.each([
    ['an unterminated literal string', ' (abc', 1, [/unterminated/, /literal/]],
    ['a literal string ending in a backslash', '(a\\', 0, [/unterminated/, /literal/]],
    ['an unterminated hexadecimal string', '<12', 0, [/unterminated/, /hexadecimal/]],
    // ISO 32000-1:2008, 7.3.4.3: a single less-than sign opens a hexadecimal string, and only a doubled one opens a dictionary (7.3.7).
    ['a lone less-than sign at the end of the source', ' <', 1, [/unterminated/, /hexadecimal/]],
    ['an invalid hexadecimal digit', '<12G4>', 3, [/digit/]],
  ] as const)('rejects %s at its offset', (_, source, offset, words) => {
    // ParseError carries no reason for PDF syntax, so the words that name the kind of failure and the failing construct stand in for one.
    expect(() => lex(source)).toThrow(ParseError);
    expect(() => lex(source)).toThrow(expect.objectContaining({ offset }));
    for (const word of words) {
      expect(() => lex(source)).toThrow(word);
    }
  });

  it('skips comments as white space and reads delimiters', () => {
    expect(summaries('abc% comment ( /% ) blah\n123 [ ] << >> { } ) >')).toStrictEqual([
      'other',
      123,
      'arrayOpen',
      'arrayClose',
      'dictionaryOpen',
      'dictionaryClose',
      'stray-delimiter',
      'stray-delimiter',
      'stray-delimiter',
      'stray-delimiter',
    ]);
    expect(summaries('% (unbalanced\n(% not a comment)')).toStrictEqual(['literal']);
    expect(summaries('1%x\r2')).toStrictEqual([1, 2]);
  });

  it('peeks without consuming and seeks to an offset', () => {
    const source = lexer('1 0 R');
    source.next();
    const peeked = source.peek();
    expect([source.position, peeked]).toStrictEqual([1, { kind: 'integer', value: 0, start: 2, end: 3 }]);
    expect(source.peek()).toBe(source.next());
    source.seek(4);
    expect(source.next()).toStrictEqual({ kind: 'keyword', keyword: 'R', start: 4, end: 5 });
    expect(source.next()).toStrictEqual({ kind: 'eof', start: 5, end: 5 });
  });

  it('peeks two tokens ahead, reading each once, and forgets both on seek', () => {
    const warnings: Array<LoadWarning> = [];
    const source = new Lexer({ bytes: encode('/A#zz /B#zz 3 4'), base: 0, final: true }, 0, {
      warn: warning => {
        warnings.push(warning);
      },
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
    });
    expect([summary(source.peekSecond()), source.position]).toStrictEqual(['/B#zz', 0]);
    expect([summary(source.next()), summary(source.next()), summary(source.next())]).toStrictEqual(['/A#zz', '/B#zz', 3]);
    expect(warnings.map(warning => warning.offset)).toStrictEqual([2, 8]);
    const seeking = lexer('1 2 3 4');
    seeking.peekSecond();
    seeking.seek(4);
    expect([summary(seeking.next()), summary(seeking.next())]).toStrictEqual([3, 4]);
  });

  it('asks for more bytes when a token reaches the end of a window that is not the end of the source', () => {
    const source = lexer('12 34', false);
    expect(source.next()).toMatchObject({ kind: 'integer', value: 12 });
    expect(() => source.next()).toThrow(WindowEndError);
    const commented = lexer('12 % comment', false);
    expect(commented.next()).toMatchObject({ kind: 'integer', value: 12 });
    expect(() => commented.next()).toThrow(WindowEndError);
  });

  it.each([
    ['a literal string', '(abc'],
    ['a hexadecimal string', '<12'],
    ['a name', '/Name'],
    ['an octal escape after one digit', String.raw`(\1`],
  ])('asks for more bytes when %s reaches the end of a window', (_, source) => {
    expect(() => lexer(source, false).next()).toThrow(WindowEndError);
  });
});

const readSpanTokens = (data: StreamBytes) => {
  const warnings: Array<LoadWarning> = [];
  const irregular: Array<readonly [number, IrregularToken]> = [];
  const view = byteView(data);
  const spans = 'containing' in view ? view : undefined;
  const bytes = 'containing' in view ? new Uint8Array() : view;
  const lexer = new Lexer(
    { bytes, base: 27, final: true },
    0,
    {
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      warn: warning => {
        warnings.push(warning);
      },
      irregularToken: (offset, kind) => {
        irregular.push([offset, kind]);
      },
    },
    spans,
  );
  const tokens: Array<Token> = [];
  for (let token = lexer.next(); token.kind !== 'eof'; token = lexer.next()) {
    tokens.push(token);
  }
  return { tokens, warnings, irregular, scanned: lexer.scanned };
};

it('preserves warnings, irregular token offsets and scanned work across each cut', () => {
  const bytes = encode('/a#q /b#00 % /not#valid\r\n(escape\\\r\nquiet) << /K 012345678901234567890123456789012345 >> <01a>');
  const one = readSpanTokens(bytes);
  expect(one.warnings.map(warning => warning.code)).toStrictEqual(['malformed-name-escape', 'name-contains-null']);
  expect(one.irregular.map(([, kind]) => kind)).toStrictEqual(['name', 'name', 'string', 'number']);
  for (const split of atEveryCut(bytes)) {
    expect(readSpanTokens(split)).toStrictEqual(one);
  }
});

const KEYWORD_SPELLINGS = [
  'true',
  'false',
  'null',
  'obj',
  'endobj',
  'stream',
  'endstream',
  'R',
  'xref',
  'trailer',
  'startxref',
] as const satisfies Array<Keyword>;

const isHex = (byte: number | undefined): boolean =>
  byte !== undefined && ((byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66));

interface Expected {
  readonly tokens: ReadonlyArray<Token>;
  readonly warnings: ReadonlyArray<readonly [string, number]>;
  readonly irregular: ReadonlyArray<number>;
  // For each token, the index of the earlier token whose name array it shares, or its own index.
  readonly owners: ReadonlyArray<number>;
}

// The reading 7.3.5 gives each name and Table C.1 limits, written out byte by byte, against which the lexer is compared: words are separated by one space and start at `base` in the source.
const expected = (words: ReadonlyArray<string>, base: number, interning: { readonly maxNames: number } | undefined, keywordSpelling: boolean): Expected => {
  const tokens: Array<Token> = [];
  const warnings: Array<readonly [string, number]> = [];
  const irregular: Array<number> = [];
  const owners: Array<number> = [];
  const table = new Map<string, number>();
  let start = 0;
  for (const word of words) {
    const end = start + word.length;
    if (word.startsWith('/')) {
      const decoded: Array<number> = [];
      let malformedEscape = false;
      for (let index = 1; index < word.length; index++) {
        const byte = word.codePointAt(index) ?? 0;
        if (byte === 0x23 && isHex(word.codePointAt(index + 1)) && isHex(word.codePointAt(index + 2))) {
          decoded.push(Number.parseInt(word.slice(index + 1, index + 3), 16));
          index += 2;
        } else {
          if (byte === 0x23) {
            malformedEscape = true;
            warnings.push(['malformed-name-escape', base + start + index]);
          }
          decoded.push(byte);
        }
      }
      if (decoded.includes(0)) {
        warnings.push(['name-contains-null', base + start]);
      }
      if (decoded.length > 127) {
        warnings.push(['name-too-long', base + start]);
      }
      if (malformedEscape || decoded.includes(0) || decoded.length > 127) {
        irregular.push(base + start);
      }
      const bytes = Uint8Array.from(decoded);
      if (interning === undefined) {
        tokens.push({ kind: 'name', bytes, start, end });
        owners.push(tokens.length - 1);
      } else {
        const spelling = String.fromCodePoint(...decoded);
        const owner = table.get(spelling) ?? tokens.length;
        if (owner === tokens.length && table.size < interning.maxNames && decoded.length <= 127) {
          table.set(spelling, owner);
        }
        tokens.push({ kind: 'name', bytes, start, end, spelling });
        owners.push(owner);
      }
    } else {
      const token = { kind: 'keyword', keyword: KEYWORD_SPELLINGS.find(spelling => spelling === word) ?? 'other', start, end } as const;
      tokens.push(keywordSpelling ? { ...token, spelling: word } : token);
      owners.push(tokens.length - 1);
    }
    start = end + 1;
  }
  return { tokens, warnings, irregular, owners };
};

const read = (
  data: StreamBytes,
  base: number,
  interning: { readonly maxNames: number } | undefined,
  keywordSpelling: boolean,
): Expected & { scanned: number } => {
  const warnings: Array<readonly [string, number]> = [];
  const irregular: Array<number> = [];
  const source = lexerForView(byteView(data), base, 0, true, {
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    warn: warning => {
      warnings.push([warning.code, warning.offset ?? -1]);
    },
    irregularToken: offset => {
      irregular.push(offset);
    },
    names: interning === undefined ? undefined : new Map(),
    maxNames: interning?.maxNames,
    keywordSpelling,
  });
  const tokens: Array<Token> = [];
  for (let token = source.next(); token.kind !== 'eof'; token = source.next()) {
    tokens.push(token);
  }
  const owners = tokens.map((token, index) => {
    const owner = tokens.findIndex(other => sameNameArray(other, token));
    return owner < 0 ? index : owner;
  });
  return { tokens, warnings, irregular, owners, scanned: source.scanned };
};

// Runs of regular bytes that make escapes, malformed escapes, escaped nulls, high bytes and keyword spellings likely.
const nameByte = fc.constantFrom(...'# #00 #4 0 4 1 A B F G a f b j o e n d R r t u s x l 3 2'.split(' '), '\u0080', '\u00ff');
const keywordWord = fc.oneof(
  fc.constantFrom(...KEYWORD_SPELLINGS, 'Obj', 'ob', 'objx', 'nulx', 'endobk', 'xrefs', 'streaM', 'endstrea', 'endstreams', 'R\u00ff', '\u00ffR'),
  fc.stringMatching(/^[A-Za-z][a-z]{0,9}$/u),
);
const nameWord = fc
  .oneof(
    fc.array(nameByte, { maxLength: 8 }),
    fc.array(nameByte, { minLength: 124, maxLength: 134 }),
    fc.array(fc.constantFrom('x', 'y'), { minLength: 125, maxLength: 130 }),
  )
  .map(bytes => `/${bytes.join('')}`);

describe('names and keywords', () => {
  describe('properties', () => {
    it('reads names and keywords as 7.3.5 and Table C.1 describe, in one window or across cuts, with or without a name table', async () => {
      await fc.assert(
        fc.property(
          fc.array(fc.oneof(nameWord, nameWord, keywordWord), { minLength: 1, maxLength: 12 }),
          fc.constantFrom(undefined, { maxNames: 2 }, { maxNames: 1000 }),
          fc.boolean(),
          fc.option(cutPositions, { nil: undefined }),
          (words, interning, keywordSpelling, cuts) => {
            const bytes = encode(words.join(' '));
            const data = cuts === undefined ? bytes : atCuts(bytes, cuts);
            const actual = read(data, 100, interning, keywordSpelling);
            // Each array is the lexer's own: clearing the source afterwards changes none of them.
            bytes.fill(0x20);
            expect(actual).toStrictEqual({ ...expected(words, 100, interning, keywordSpelling), scanned: bytes.length });
          },
        ),
      );
    });
  });

  it('reads a name of 127 bytes without a NUMBER SIGN as itself and one byte more as too long, and a 127-byte name with an escape by its decoding', () => {
    const words = [
      `/${'x'.repeat(126)}`,
      `/${'x'.repeat(127)}`,
      `/${'x'.repeat(128)}`,
      `/${'x'.repeat(126)}#`,
      `/#41${'x'.repeat(126)}`,
      `/#41${'x'.repeat(127)}`,
    ];
    const interning = { maxNames: 1000 };
    expect(read(encode(words.join(' ')), 0, interning, false)).toStrictEqual({ ...expected(words, 0, interning, false), scanned: words.join(' ').length });
    expect(read(encode(words.join(' ')), 0, interning, false).warnings).toStrictEqual([
      ['name-too-long', 257],
      ['malformed-name-escape', 514],
      ['name-too-long', 647],
    ]);
  });

  it('shares one array between an escaped and a plain spelling of a name, in either order', () => {
    for (const text of ['/A#42 /AB /AB', '/AB /A#42 /A#42']) {
      expect(read(encode(text), 0, { maxNames: 1000 }, false).owners).toStrictEqual([0, 0, 0]);
    }
  });

  it('gives a plain name an array of its own once the name table holds maxNames names, and shares the one it holds', () => {
    // /A and the escaped /BC fill a table of two, so the plain /BC shares its array and neither /C is added.
    expect(read(encode('/A /B#43 /BC /C /C'), 0, { maxNames: 2 }, false).owners).toStrictEqual([0, 1, 1, 3, 4]);
  });

  it.each([
    ['a plain name', '/Name', 5],
    ['an escaped name', '/A#42', 5],
    ['a keyword', 'endobj', 6],
    ['a keyword after white space', '  R', 3],
  ])('asks for more bytes when %s reaches the end of a window and counts the bytes read up to it', (_, text, scanned) => {
    for (const keywordSpelling of [false, true]) {
      const source = new Lexer({ bytes: encode(text), base: 0, final: false }, 0, {
        warn: ignore,
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        maxObjectBytes: Number.POSITIVE_INFINITY,
        names: new Map(),
        keywordSpelling,
      });
      expect(() => source.next()).toThrow(WindowEndError);
      expect(source.scanned).toBe(scanned);
    }
  });
});

// ISO 32000-1:2008, 7.2.2, Table 1 and 7.2.3: a run of `length` bytes of all six white-space characters and a comment, or of one long comment.
const blankRun = (length: number, shape: 'white space' | 'comment'): string => {
  if (shape === 'comment') {
    return ` %${'x'.repeat(length - 3)}\r`;
  }
  const comment = '% c\n';
  const white = '\u0000\t\n\f\r ';
  return `${comment}${white.repeat(Math.ceil(length / white.length)).slice(0, length - comment.length)}`;
};

// The token after a blank run following `/K 12`, with one value read, the lexer's scanned bytes after it, and the work passed to each poll; flat, and with spans cut 65,535, 65,536 and 65,537 bytes into the run.
const pollsOver = (length: number, shape: 'white space' | 'comment', polled: boolean) => {
  const prefix = '/K 12';
  const bytes = encode(`${prefix}${blankRun(length, shape)}>>`);
  const at = prefix.length + 65_535;
  const cuts = [
    bytes,
    { byteLength: bytes.length, spans: [bytes.subarray(0, at), bytes.subarray(at, at + 1), bytes.subarray(at + 1, at + 2), bytes.subarray(at + 2)] },
  ];
  return cuts.map(data => {
    const polls: Array<number> = [];
    const context = {
      warn: ignore,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      ...(polled && {
        poll: (pending: number) => {
          polls.push(pending);
        },
      }),
    };
    const source = lexerForView(byteView(data), 0, 0, true, context);
    source.next();
    source.next();
    source.values = 1;
    const token = source.next();
    return { token, scanned: source.scanned, polls };
  });
};

describe('polling long blank runs', () => {
  it('ends the read with what a poll throws, counting the run up to that poll as scanned', () => {
    const stop = new Error('stopped');
    for (const shape of ['white space', 'comment'] as const) {
      const bytes = encode(`/K 12${blankRun(2 * 65_536, shape)}>>`);
      const at = 5 + 65_535;
      for (const data of [bytes, { byteLength: bytes.length, spans: [bytes.subarray(0, at), bytes.subarray(at)] }]) {
        const source = lexerForView(byteView(data), 0, 0, true, {
          warn: ignore,
          maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
          maxObjectBytes: Number.POSITIVE_INFINITY,
          poll: () => {
            throw stop;
          },
        });
        source.next();
        source.next();
        expect(() => source.next()).toThrow(stop);
        expect(source.scanned).toBe(5 + 65_536);
      }
    }
  });

  // The poll is passed VALUE_WEIGHT (128) for the value read, the 5 bytes of `/K 12` scanned, and the run so far.
  it.each([
    [65_535, []],
    [65_536, [65_669]],
    [3 * 65_536 - 1, [65_669, 131_205]],
    [3 * 65_536, [65_669, 131_205, 196_741]],
  ])('polls a run of %i bytes at each 65,536 bytes of it, and reads the same token and scanned bytes as with no poll', (length, polls) => {
    for (const shape of ['white space', 'comment'] as const) {
      const token = { kind: 'dictionaryClose', start: 5 + length, end: 7 + length };
      const expected = { token, scanned: 5 + length + 2 };
      expect(pollsOver(length, shape, true)).toStrictEqual([
        { ...expected, polls },
        { ...expected, polls },
      ]);
      expect(pollsOver(length, shape, false)).toStrictEqual([
        { ...expected, polls: [] },
        { ...expected, polls: [] },
      ]);
    }
  });
});

const digitRun = (maxLength: number): fc.Arbitrary<string> => fc.string({ unit: fc.constantFrom('0', '1', '2', '3', '4', '5', '6', '7', '8', '9'), maxLength });

describe('properties', () => {
  const real = fc
    .tuple(fc.constantFrom('', '+', '-'), fc.nat({ max: 3 }), digitRun(17), digitRun(17))
    .filter(([, zeros, integer, fraction]) => zeros + integer.length + fraction.length > 0)
    .map(([sign, zeros, integer, fraction]) => `${sign}${'0'.repeat(zeros)}${integer}.${fraction}`);

  it('reads every real as Number() rounds its spelling, with zero unsigned', async () => {
    await fc.assert(
      fc.property(real, text => {
        const number = Number(text);
        const value = number === 0 ? 0 : number;
        expect(lex(`${text} ${text}`).tokens).toStrictEqual([
          { kind: 'real', value, start: 0, end: text.length },
          { kind: 'real', value, start: text.length + 1, end: 2 * text.length + 1 },
        ]);
      }),
    );
  });
});
