import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { DecodedObjectStream } from './objectStream.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { hexText } from '../bytes/hexText.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';

import { decodeObjectStream, parseMember, spanEnds } from './objectStream.ts';

const unlimited = (): WorkBudget => processedBytesBudget(Number.MAX_SAFE_INTEGER);

interface Decoded {
  stream: DecodedObjectStream;
  warnings: Array<LoadWarning>;
}

const context = (warnings: Array<LoadWarning>, maxObjectStreamMembers = 100): Parameters<typeof decodeObjectStream>[2] => ({
  warn: warning => {
    warnings.push(warning);
  },
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  names: new Map(),
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  maxDecodedBytes: 1_048_576,
  maxObjectStreamMembers,
});

const rawStream = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>, data: string): PdfObject => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value] as const)),
  data: latin1Bytes(data),
});

const objectStream = (header: string, body: string, entries: Array<[string, number]> = []): PdfObject =>
  rawStream(
    [
      ['Type', pdfName('ObjStm')],
      ['N', pdfInteger(header.trim().split(/\s+/u).length / 2)],
      ['First', pdfInteger(header.length)],
      ...entries.map(([key, value]) => [key, pdfInteger(value)] as const),
    ],
    header + body,
  );

const decode = (stream: PdfObject, maxObjectStreamMembers = 100): Decoded => {
  const warnings: Array<LoadWarning> = [];
  return { stream: decodeObjectStream(12, stream, context(warnings, maxObjectStreamMembers), unlimited()), warnings };
};

const member = (decoded: DecodedObjectStream, objectNumber: number, index: number, warnings: Array<LoadWarning> = []): string => {
  const value = parseMember(decoded, { objectNumber, index }, context(warnings), unlimited());
  return latin1Text(serializeObject(value, { fractionDigits: 6 }));
};

describe('object streams', () => {
  it('locates members by the header offsets relative to First', () => {
    const { stream, warnings } = decode(objectStream('11 0 12 12 13 17 ', '<</A 1 0 R>>(abc) [1 2]\n'));
    expect(stream.members).toStrictEqual([
      { objectNumber: 11, start: 17, end: 29 },
      { objectNumber: 12, start: 29, end: 34 },
      { objectNumber: 13, start: 34, end: 40 },
    ]);
    expect([member(stream, 11, 0), member(stream, 12, 1), member(stream, 13, 2), warnings]).toStrictEqual(['<</A 1 0 R>>', '(abc)', '[1 2]', []]);
  });

  it('takes the decoded data, and 64 bytes for each member its header has room for, before reading the header', () => {
    // A header of 15 bytes for three members and 16 bytes of members, as hexadecimal digits.
    const digits = hexText(latin1Bytes('11 0 12 5 13 9 (abc)(de)(fghi) '));
    const encoded = (count: number): PdfObject =>
      rawStream(
        [
          ['Type', pdfName('ObjStm')],
          ['N', pdfInteger(count)],
          ['First', pdfInteger(15)],
          ['Filter', pdfName('ASCIIHexDecode')],
        ],
        `${digits}>`,
      );
    const [read, damaged] = [new HeldBytes(), new HeldBytes()];
    decodeObjectStream(12, encoded(3), { ...context([]), held: read.account('The decode') }, unlimited());
    // 15 bytes hold at most four pairs of integers, however many the stream declares.
    expect(() => decodeObjectStream(12, encoded(100), { ...context([]), held: damaged.account('The decode') }, unlimited())).toThrow(ParseError);
    expect([read.usedBytes, damaged.usedBytes]).toStrictEqual([31 + 3 * 64, 31 + 4 * 64]);
  });

  it('derives member spans from sorted offsets when the header is unsorted', () => {
    const { stream, warnings } = decode(objectStream('21 4 20 0 ', '(a) (b)'));
    expect([member(stream, 20, 1), member(stream, 21, 0), warnings.map(warning => warning.code)]).toStrictEqual(['(a)', '(b)', ['objstm-offsets-unsorted']]);
  });

  it('rejects a member whose object number differs from the cross-reference entry', () => {
    const { stream } = decode(objectStream('11 0 ', '5'));
    expect(() => member(stream, 99, 0)).toThrow(ParseError);
    expect(() => member(stream, 11, 1)).toThrow(ParseError);
  });

  it('rejects a member with bytes after its value', () => {
    const { stream } = decode(objectStream('11 0 12 4 ', '5 6 (b)'));
    expect([member(stream, 12, 1)]).toStrictEqual(['(b)']);
    expect(() => member(stream, 11, 0)).toThrow(ParseError);
  });

  it('reports the lexer warnings of a member with the member object number', () => {
    const { stream } = decode(objectStream('11 0 ', '/A#zz'));
    const warnings: Array<LoadWarning> = [];
    member(stream, 11, 0, warnings);
    expect(warnings.map(warning => [warning.code, warning.objectNumber])).toStrictEqual([['malformed-name-escape', 11]]);
  });

  it('reads the stream an Extends reference names and ignores an Extends that is not a reference', () => {
    // ISO 32000-1:2008, 7.5.7, Table 16: Extends is "(Optional) A reference to another object stream".
    const reference = decode(
      rawStream(
        [
          ['Type', pdfName('ObjStm')],
          ['N', pdfInteger(1)],
          ['First', pdfInteger(5)],
          ['Extends', pdfReference(9, 0)],
        ],
        '11 0 5',
      ),
    ).stream;
    const integer = decode(objectStream('11 0 ', '5', [['Extends', 9]])).stream;
    expect([reference.extends, 'extends' in integer]).toStrictEqual([9, false]);
  });

  it.each([
    ['a value that is not a stream', { kind: 'integer', value: 1 } as const],
    [
      'a stream of another Type',
      rawStream(
        [
          ['Type', pdfName('XObject')],
          ['N', pdfInteger(1)],
          ['First', pdfInteger(5)],
        ],
        '11 0 5',
      ),
    ],
    [
      'a stream without N',
      rawStream(
        [
          ['Type', pdfName('ObjStm')],
          ['First', pdfInteger(5)],
        ],
        '11 0 5',
      ),
    ],
    [
      'a stream without First',
      rawStream(
        [
          ['Type', pdfName('ObjStm')],
          ['N', pdfInteger(1)],
        ],
        '11 0 5',
      ),
    ],
    ['a header shorter than N pairs', objectStream('11 0 ', '5', [['N', 2]])],
    [
      'a First beyond the decoded data',
      rawStream(
        [
          ['Type', pdfName('ObjStm')],
          ['N', pdfInteger(0)],
          ['First', pdfInteger(7)],
        ],
        '11 0 5',
      ),
    ],
  ])('rejects %s', (_, stream) => {
    expect(() => decode(stream)).toThrow(ParseError);
  });

  it('accepts a First at the end of the decoded data', () => {
    expect(
      decode(
        rawStream(
          [
            ['Type', pdfName('ObjStm')],
            ['N', pdfInteger(0)],
            ['First', pdfInteger(6)],
          ],
          '11 0 5',
        ),
      ).stream.members,
    ).toStrictEqual([]);
  });

  it('ends each member span before the white space that precedes the next distinct offset, charging only the decode and the header', () => {
    // Members 11 and 13 share offset 0, whose `1` ends 3 spaces before offset 4; 12 and 15 share offset 4, whose `(ab)` ends 2 spaces before offset 10; the span of 14 at offset 10 is 3 spaces.
    const stream = objectStream('11 0 13 0 12 4 15 4 14 10 ', '1   (ab)     ');
    const decodeUnder = (limit: number) => {
      const meter = processedBytesBudget(limit);
      return { members: decodeObjectStream(12, stream, context([]), meter).members, used: meter.used };
    };
    // 39 bytes of raw data and 25 bytes of header scanned; the 3 + 2 + 3 bytes of white space walked lie within the decoded data, which is charged.
    expect(decodeUnder(64)).toStrictEqual({
      members: [
        { objectNumber: 11, start: 26, end: 27 },
        { objectNumber: 13, start: 26, end: 27 },
        { objectNumber: 12, start: 30, end: 34 },
        { objectNumber: 15, start: 30, end: 34 },
        { objectNumber: 14, start: 36, end: 36 },
      ],
      used: 64,
    });
    expect(() => decodeUnder(63)).toThrow(ResourceLimitError);
    expect(() => decodeUnder(63)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('reads as many members as maxObjectStreamMembers and refuses one more', () => {
    // House limit, not a PDF rule.
    const stream = objectStream('11 0 12 1 ', '56');
    expect(decode(stream, 2).stream.members.map(item => item.objectNumber)).toStrictEqual([11, 12]);
    expect(() => decode(stream, 1)).toThrow(ResourceLimitError);
    expect(() => decode(stream, 1)).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
  });
});

// The end a member at `start` has when each member walks back on its own from the next greater offset.
const memberEnd = (data: Uint8Array, starts: ReadonlyArray<number>, start: number): number => {
  let end = Math.min(...starts.filter(other => other > start), data.length);
  while (end > start && [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20].includes(data[end - 1] ?? 0)) {
    end--;
  }
  return end;
};

describe('properties', () => {
  it('walks at most the decoded data once, however many members share an offset, and ends each span as a walk of its own would', async () => {
    await fc.assert(
      fc.property(
        fc
          .array(fc.constantFrom(0x20, 0x0a, 0x78), { maxLength: 40 })
          .chain(data => fc.tuple(fc.constant(Uint8Array.from(data)), fc.array(fc.integer({ min: 0, max: data.length }), { minLength: 1, maxLength: 12 }))),
        ([data, starts]) => {
          const sorted = starts.toSorted((left, right) => left - right);
          const distinct = [...new Set(sorted)];
          const { ends, walked } = spanEnds(data, sorted);
          // Each distinct offset walks back from the next one, so the walks cover disjoint gaps: the bytes from each span's end to the next offset or the end of the data.
          const gaps = distinct.reduce((sum, start, index) => sum + (distinct[index + 1] ?? data.length) - memberEnd(data, starts, start), 0);
          expect([distinct.map(start => ends.get(start)), walked]).toStrictEqual([distinct.map(start => memberEnd(data, starts, start)), gaps]);
          expect(walked).toBeLessThanOrEqual(data.length - (sorted[0] ?? 0));
        },
      ),
    );
  });

  // Values whose serialization is the text they are written as.
  const body = fc.constantFrom('5', '-3', 'null', 'true', '(abc)', '/Name', '[1 2]', '<</A 1>>', '<</A[1 (x)]>>', '2 0 R');

  it('parses every member back to its body, and warns exactly when the header lists offsets out of order', async () => {
    await fc.assert(
      fc.property(
        fc
          .array(body, { minLength: 1, maxLength: 8 })
          .chain(bodies => fc.tuple(fc.constant(bodies), fc.shuffledSubarray([...bodies.keys()], { minLength: bodies.length, maxLength: bodies.length }))),
        ([bodies, order]) => {
          let data = '';
          const offsets: Array<number> = [];
          for (const text of bodies) {
            offsets.push(data.length);
            data += `${text}\n`;
          }
          const header = order.map(position => `${String(100 + position)} ${String(offsets[position] ?? 0)} `).join('');
          const { stream, warnings } = decode(objectStream(header, data));
          const sorted = order.every((position, index) => index === 0 || (order[index - 1] ?? 0) < position);
          expect([order.map((position, index) => member(stream, 100 + position, index)), warnings.map(warning => warning.code)]).toStrictEqual([
            order.map(position => bodies[position]),
            sorted ? [] : ['objstm-offsets-unsorted'],
          ]);
        },
      ),
    );
  });
});
