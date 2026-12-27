import type { InvalidArgumentReason } from '../error/invalidArgumentError.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ContentOperand, ContentOperation } from '../parse/contentOperations.ts';
import type { WriteContentOptions } from './writeContentOperations.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pt } from '../length/length.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { readContentOperations } from '../parse/contentOperations.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';

import { writeContentOperations } from './writeContentOperations.ts';

// An operation as the writer takes it: `stream` and `offset` mean nothing in the one stream written.
type WrittenContentOperation = Pick<ContentOperation, 'operator' | 'operands' | 'inlineImage'>;

const written = (operations: Iterable<WrittenContentOperation>, options?: WriteContentOptions): string =>
  latin1Text(writeContentOperations(operations, options));

// The operations as written: `stream` and `offset` dropped.
const withoutPlaces = (operations: Iterable<ContentOperation>): Array<WrittenContentOperation> =>
  Array.from(operations, ({ operator, operands, inlineImage }) => (inlineImage === undefined ? { operator, operands } : { operator, operands, inlineImage }));

const read = (content: string | ReadonlyArray<string>, maxNesting?: number): Array<WrittenContentOperation> =>
  withoutPlaces(
    readContentOperations(
      typeof content === 'string' ? latin1Bytes(content) : content.map(text => latin1Bytes(text)),
      maxNesting === undefined ? {} : { maxNesting },
    ),
  );

const name = (text: string): PdfDirectObject => ({ kind: 'name', bytes: latin1Bytes(text) });
const integer = (value: number): PdfDirectObject => ({ kind: 'integer', value });
const real = (value: number): PdfDirectObject => ({ kind: 'real', value });
const invalid = (text: string, reason: Extract<PdfDirectObject, { kind: 'invalid' }>['reason']): PdfDirectObject => ({
  kind: 'invalid',
  bytes: latin1Bytes(text),
  reason,
});
const stray = (text: string): ContentOperand => ({ kind: 'stray-delimiter', bytes: latin1Bytes(text) });
const array = (...items: Array<PdfDirectObject>): PdfDirectObject => ({ kind: 'array', items });
const dictionary = (...entries: Array<readonly [string, PdfDirectObject]>): PdfDirectObject => ({
  kind: 'dictionary',
  entries: parsedDictionaryEntries(entries.map(([key, value]) => [latin1Bytes(key), value] as const)),
});
const literal = (text: string): PdfDirectObject => ({ kind: 'string', bytes: latin1Bytes(text), encoding: 'literal' });
const operation = (operator: string, ...operands: Array<ContentOperand>): WrittenContentOperation => ({ operator, operands });
const image = (operands: ReadonlyArray<ContentOperand>, parameters: ReadonlyArray<ContentOperand>, data: string): WrittenContentOperation => ({
  operator: 'BI',
  operands,
  inlineImage: { parameters, data: latin1Bytes(data) },
});
const gray = (width: number): Array<PdfDirectObject> => [name('W'), integer(width), name('H'), integer(1), name('BPC'), integer(8), name('CS'), name('G')];

// A space of a name the ColorSpace resources give can have 1 to 4 components, so these images measure to four lengths past the data they hold (ISO 32000-1:2008, 8.9.7).
const resourceSpace = (width: number): Array<PdfDirectObject> => [...gray(width).slice(0, -1), name('Foo')];
// Sixteen images, each measured to end past its data: fifteen at byte 6 of the last operation and the first at its end, then 100 bytes of another operation, so that each image is written in 36 bytes.
// The last operation shows `spaces` spaces and EI, spaces + 9 bytes, and only a comment of as many bytes keeps the first image: the search starts at 8 bytes, counts 16 checks for each length, one for each position, and tries no further length once it has counted 8 × (spaces + 9 + 16).
const crowded = (spaces: number): Array<WrittenContentOperation> => [
  ...Array.from({ length: 16 }, (_, index) => image([], gray((16 - index) * 36 - 32 + 100 + (index === 0 ? spaces + 9 : 6)), '')),
  operation('Tj', literal('x'.repeat(94))),
  operation('Tj', literal(`${' '.repeat(spaces)}EI `)),
];

const zeros = (count: number): Array<PdfDirectObject> => Array.from({ length: count }, () => integer(0));
const spelledZeros = (count: number): string => Array.from({ length: count }, () => '0').join(' ');
const nested = (levels: number): PdfDirectObject => {
  let value: PdfDirectObject = array();
  for (let level = 1; level < levels; level++) {
    value = array(value);
  }
  return value;
};
const characters = (alphabet: ReadonlyArray<string>, maxLength: number): fc.Arbitrary<string> =>
  fc.array(fc.constantFrom(...alphabet), { maxLength }).map(list => list.join(''));

// Writes the operations, asserts that the output reads back as them, and returns the output for the caller to assert whole.
const roundTrip = (operations: ReadonlyArray<WrittenContentOperation>): string => {
  const text = written(operations);
  expect(read(text)).toEqual(operations);
  return text;
};

// The reason and operation index of the InvalidArgumentError writing the operations throws, any other error as text, or `written` when nothing is thrown.
type Refusal = { readonly reason: InvalidArgumentReason | undefined; readonly operation: string | undefined } | string;

const refusal = (operations: ReadonlyArray<WrittenContentOperation>, options?: WriteContentOptions): Refusal => {
  try {
    writeContentOperations(operations, options);
  } catch (error: unknown) {
    return error instanceof InvalidArgumentError ? { reason: error.reason, operation: /operation (\d+) /v.exec(error.message)?.[1] } : String(error);
  }
  return 'written';
};

const content = (index = 0): Refusal => ({ reason: 'content-operation', operation: String(index) });
const imageData = (index = 0): Refusal => ({ reason: 'inline-image-data', operation: String(index) });

// A caller without type checking, such as one passing parsed JSON, can give any value; each case follows a valid operation, so that the refusal names the index of the operation that holds the value.
const untypedRefusal = (operator: string, operand: unknown): Refusal =>
  // @ts-expect-error -- a caller without type checking can pass any value.
  refusal([operation('q'), { operator, operands: [operand] }]);
const untypedImageRefusal = (data: unknown): Refusal =>
  // @ts-expect-error -- a caller without type checking can pass any value.
  refusal([operation('q'), { operator: 'BI', operands: [], inlineImage: { parameters: [], data } }]);
// Operations that hold bytes in every place an operation can: a string, a name, a dictionary key, an invalid token, a stray delimiter and inline image data.
const everyByteField = (bytes: (text: string) => Uint8Array): Array<WrittenContentOperation> => [
  {
    operator: 'n',
    operands: [
      { kind: 'string', bytes: bytes('a(b'), encoding: 'literal' },
      { kind: 'name', bytes: bytes('N') },
      { kind: 'dictionary', entries: parsedDictionaryEntries([[bytes('K'), { kind: 'invalid', bytes: bytes('foo'), reason: 'unknown-keyword' }]]) },
      { kind: 'stray-delimiter', bytes: bytes('}') },
    ],
  },
  { operator: 'BI', operands: [], inlineImage: { parameters: [], data: bytes('xy') } },
];

// Whether the line feed and EI written after an image's data would end it elsewhere: data that is not of a length its parameters give, a /W first and a /CS last among them, and that the line feed would bring to such a length, or that ends in EI after white space, which the line feed would make the EI that ends it.
const endsElsewhere = ({ inlineImage }: WrittenContentOperation): boolean => {
  if (inlineImage === undefined) {
    return false;
  }
  const { data, parameters } = inlineImage;
  const width = parameters[1];
  const space = parameters.at(-1);
  const counts = space?.kind === 'name' && latin1Text(space.bytes) === 'G' ? [1] : [1, 2, 3, 4];
  const lengths = new Set(width?.kind === 'integer' ? counts.map(count => count * width.value) : []);
  return !lengths.has(data.length) && (lengths.has(data.length + 1) || /(?:^|\s)EI$/u.test(latin1Text(data)));
};

describe('writeContentOperations', () => {
  it('writes every operand kind with one space between tokens and a line feed after each operation', () => {
    expect(
      roundTrip([
        operation(
          'X',
          { kind: 'null' },
          { kind: 'boolean', value: true },
          { kind: 'boolean', value: false },
          integer(-12),
          real(1.5),
          name('A b#'),
          { kind: 'string', bytes: latin1Bytes('a(b)\\\n\u0000é'), encoding: 'literal' },
          { kind: 'string', bytes: latin1Bytes('AB'), encoding: 'hex' },
          array(integer(1), name('N'), array()),
          dictionary(['K', real(0.5)], ['L', array()], ['M', integer(2)]),
          { kind: 'reference', objectNumber: 9_999_999_999, generation: -1 },
          invalid('1..2', 'malformed-number'),
          array(invalid('foo', 'unknown-keyword')),
          stray(')'),
        ),
        operation('Y'),
      ]),
    ).toBe('null true false -12 1.5 /A#20b#23 (a\\(b\\)\\\\\\n\\000\\351) <4142> [1 /N []] <</K 0.5/L[]/M 2>> 9999999999 -1 R 1..2 [foo] ) X\nY\n');
  });

  it('writes operations read from several streams as one stream', () => {
    const operations = read(['q BI /F /AHx ID 61> EI 1 0', '0 1 2 3 cm Q']);
    expect(roundTrip(operations)).toBe('q\nBI /F /AHx ID 61>\nEI\n1 0 0 1 2 3 cm\nQ\n');
  });

  it('writes each real as the shortest decimal that reads back as the same number', () => {
    const cases: ReadonlyArray<readonly [number, string]> = [
      [1, '1.0'],
      [-2.5, '-2.5'],
      [0.12345678901, '0.12345678901'],
      [0.30000000000000004, '0.30000000000000004'],
      [1.234e-7, '0.0000001234'],
      [1e21, '1000000000000000000000.0'],
      [5e-324, `0.${'0'.repeat(323)}5`],
    ];
    for (const [value, text] of cases) {
      expect(roundTrip([operation('w', real(value))])).toBe(`${text} w\n`);
    }
  });

  it('writes negative zero as 0.0, which reads back as zero', () => {
    const text = written([operation('w', real(-0))]);
    expect(text).toBe('0.0 w\n');
    expect(read(text)).toEqual([operation('w', real(0))]);
  });

  it('rounds reals as serializeObject does at fractionDigits 0 and 10', () => {
    const operations = [operation('w', real(2.5), real(3.5), real(0.12345678901), real(1e21))];
    expect(written(operations, { fractionDigits: 0 })).toBe('2 4 0 1000000000000000000000.0 w\n');
    expect(written(operations, { fractionDigits: 10 })).toBe('2.5 3.5 0.123456789 1000000000000000000000.0 w\n');
    expect(written(operations)).toBe('2.5 3.5 0.12345678901 1000000000000000000000.0 w\n');
  });

  it('refuses fractionDigits outside the integers from 0 to 10, and options that are not an object', () => {
    for (const fractionDigits of [-1, 11, 1.5, Number.NaN, '2']) {
      const options: unknown = { fractionDigits };
      // @ts-expect-error a caller without types can pass a value outside the option's type
      expect(() => writeContentOperations([], options)).toThrow(InvalidArgumentError);
      // @ts-expect-error a caller without types can pass a value outside the option's type
      expect(() => writeContentOperations([], options)).toThrow(expect.objectContaining({ argument: 'options.fractionDigits' }));
    }
    // @ts-expect-error a caller without types can pass options that are not an object
    expect(() => writeContentOperations([], null)).toThrow(expect.objectContaining({ argument: 'options' }));
    // @ts-expect-error a caller without types can pass null for an option
    expect(written([operation('w', real(0.1))], { fractionDigits: null })).toBe('0.1 w\n');
  });

  it('writes names of 127 and 128 bytes, with and without a null byte, as operands and as dictionary keys', () => {
    const names = ['a'.repeat(127), 'a'.repeat(128), `${'a'.repeat(126)}\u0000`, `${'a'.repeat(127)}\u0000`];
    const spelled = names.map(text => `/${text.replace('\u0000', '#00')}`);
    expect(roundTrip([operation('n', ...names.map(text => name(text)), dictionary(...names.map((text, index) => [text, integer(index)] as const)))])).toBe(
      `${spelled.join(' ')} <<${spelled.map((key, index) => `${key} ${String(index)}`).join('')}>> n\n`,
    );
  });

  it('writes each stray delimiter as its bytes with white space on each side, so that > before > stays two', () => {
    expect(roundTrip([operation('s', stray(')'), stray('>'), stray('>'), stray(']'), stray('>>'), stray('{'), stray('}'))])).toBe(') > > ] >> { } s\n');
    expect(refusal([operation('s', stray('('))])).toEqual(content());
    expect(refusal([operation('s', stray('>>>'))])).toEqual(content());
  });

  it('refuses an operator that does not read back as one keyword, beside the nearest accepted one', () => {
    expect(roundTrip([operation('truex'), operation('R'), operation('ID'), operation('EI'), operation('obj')])).toBe('truex\nR\nID\nEI\nobj\n');
    for (const operator of ['true', 'false', 'null', '', 'T j', '1x', '.x', 'Tj/', `TĀ`]) {
      expect(refusal([operation(operator)])).toEqual(content());
    }
  });

  it('refuses R after two integers, which reads back as a reference, and writes it after one', () => {
    expect(roundTrip([operation('R', integer(1)), operation('R', real(1), integer(2)), operation('R', integer(1), real(2))])).toBe('1 R\n1.0 2 R\n1 2.0 R\n');
    expect(refusal([operation('q'), operation('R', integer(-1), integer(2))])).toEqual(content(1));
  });

  it('refuses R after two reals written with no decimal point, which read back as integers, and writes it after one written with one', () => {
    expect(refusal([operation('R', real(1), real(2)), operation('Q')], { fractionDigits: 2 })).toEqual(content());
    expect(refusal([operation('R', { kind: 'real', value: pt(1) }, { kind: 'real', value: pt(2) }), operation('Q')])).toEqual(content());
    const operations = [operation('R', real(1.5), integer(2))];
    const text = written(operations, { fractionDigits: 1 });
    expect(text).toBe('1.5 2 R\n');
    expect(read(text)).toEqual(operations);
  });

  it('refuses an invalid operand that does not read back as the token it holds', () => {
    expect(
      roundTrip([
        operation('i', invalid('1..2', 'malformed-number'), invalid('99999999999999999', 'integer-out-of-range')),
        operation('i', array(invalid('foo', 'unknown-keyword')), dictionary(['K', invalid('EI', 'unknown-keyword')])),
      ]),
    ).toBe('1..2 99999999999999999 i\n[foo] <</K EI>> i\n');
    expect(refusal([operation('i', invalid('foo', 'unknown-keyword'))])).toEqual(content());
    expect(refusal([operation('i', array(invalid('R', 'unknown-keyword')))])).toEqual(content());
    expect(refusal([operation('i', array(invalid('true', 'unknown-keyword')))])).toEqual(content());
    expect(refusal([operation('i', array(invalid('endobj', 'unknown-keyword')))])).toEqual(content());
    expect(refusal([operation('i', invalid('12', 'malformed-number'))])).toEqual(content());
    expect(refusal([operation('i', invalid('1..2', 'integer-out-of-range'))])).toEqual(content());
    expect(refusal([operation('i', invalid('1 2', 'malformed-number'))])).toEqual(content());
  });

  it('refuses an inline image on an operator other than BI', () => {
    expect(roundTrip([image([], [], 'x')])).toBe('BI ID x\nEI\n');
    expect(refusal([{ operator: 'Do', operands: [], inlineImage: { parameters: [], data: latin1Bytes('x') } }])).toEqual(content());
  });

  it('refuses an ID operation after a BI without an image, and writes another operator there', () => {
    expect(roundTrip([operation('BI'), operation('Tj', name('W'), integer(1)), operation('ID')])).toBe('BI\n/W 1 Tj\nID\n');
    expect(refusal([operation('BI'), operation('ID', name('W'), integer(1))])).toEqual(content(1));
  });

  it("refuses a name whose escaped spelling is longer than the reader's 65,536-byte token cap", () => {
    expect(roundTrip([operation('n', name('a'.repeat(65_535)))])).toBe(`/${'a'.repeat(65_535)} n\n`);
    expect(refusal([operation('n', name('a'.repeat(65_536)))])).toEqual(content());
    const escaped = '\u0080'.repeat(21_845);
    expect(roundTrip([operation('n', name(escaped))])).toBe(`/${'#80'.repeat(21_845)} n\n`);
    expect(refusal([operation('n', dictionary([`${escaped}\u0080`, integer(1)]))])).toEqual(content());
  });

  it("refuses an operator longer than the reader's 65,536-byte token cap", () => {
    expect(roundTrip([operation('a'.repeat(65_536))])).toBe(`${'a'.repeat(65_536)}\n`);
    expect(refusal([operation('a'.repeat(65_537))])).toEqual(content());
  });

  it('refuses more than 16,384 operands before one operator or between BI and ID', () => {
    expect(roundTrip([operation('o', ...zeros(16_384))])).toBe(`${'0 '.repeat(16_384)}o\n`);
    expect(refusal([operation('o', ...zeros(16_385))])).toEqual(content());
    expect(roundTrip([image([], zeros(16_384), '')])).toBe(`BI ${'0 '.repeat(16_384)}ID \nEI\n`);
    expect(refusal([image([], zeros(16_385), '')])).toEqual(content());
  });

  it('refuses an operand of more than 16,384 values, counting the operand itself and nested values but not dictionary keys', () => {
    expect(roundTrip([operation('v', array(...zeros(16_383)))])).toBe(`[${spelledZeros(16_383)}] v\n`);
    expect(refusal([operation('v', array(...zeros(16_384)))])).toEqual(content());
    expect(roundTrip([operation('v', array(array(...zeros(8190)), array(...zeros(8191))))])).toBe(`[[${spelledZeros(8190)}] [${spelledZeros(8191)}]] v\n`);
    expect(refusal([operation('v', array(array(...zeros(8191)), array(...zeros(8191))))])).toEqual(content());
    const entries = Array.from({ length: 16_383 }, (_, index) => [`k${String(index)}`, integer(0)] as const);
    expect(roundTrip([operation('v', dictionary(...entries))])).toBe(`<<${entries.map(([key]) => `/${key} 0`).join('')}>> v\n`);
  });

  it('writes an array nested 16,384 levels deep, which reads back with maxNesting raised, and refuses one level more', () => {
    const text = written([operation('d', nested(16_384))]);
    expect(text).toBe(`${'['.repeat(16_384)}${']'.repeat(16_384)} d\n`);
    const [back] = read(text, 16_384);
    let levels = 0;
    for (let value = back?.operands[0]; value?.kind === 'array'; value = value.items[0]) {
      levels++;
    }
    expect(levels).toBe(16_384);
    expect(refusal([operation('d', nested(16_385))])).toEqual(content());
  });

  describe('operands of a caller without type checking', () => {
    const injected = [-7, ...latin1Bytes(' 0 0 1 rg 0 0 99 99 re f '), -8];

    it('refuses string bytes in an Int8Array or a number array, whose negative bytes the literal-string escaper would write as operators', () => {
      expect(untypedRefusal('Tj', { kind: 'string', bytes: Int8Array.from(injected), encoding: 'literal' })).toEqual(content(1));
      expect(untypedRefusal('Tj', { kind: 'string', bytes: injected, encoding: 'literal' })).toEqual(content(1));
      expect(untypedRefusal('Tj', { kind: 'string', bytes: Int8Array.from(injected), encoding: 'hex' })).toEqual(content(1));
    });

    it('refuses name bytes in a Uint16Array or a number array, whose byte 0x10E the name escaper would write as a null that ends the name', () => {
      expect(untypedRefusal('BDC', { kind: 'name', bytes: Uint16Array.of(0x1_0e, 0x4d, 0x43) })).toEqual(content(1));
      expect(untypedRefusal('BDC', { kind: 'name', bytes: [0x1_0e, 0x4d, 0x43] })).toEqual(content(1));
      expect(untypedRefusal('BDC', { kind: 'array', items: [{ kind: 'name', bytes: [0x4f] }] })).toEqual(content(1));
      expect(untypedRefusal('BDC', { kind: 'dictionary', entries: new Map([[Uint16Array.of(0x1_0e, 0x4d, 0x43), integer(1)]]) })).toEqual(content(1));
      expect(untypedRefusal('BDC', { kind: 'dictionary', entries: new Map([[[0x4f], integer(1)]]) })).toEqual(content(1));
    });

    it('refuses invalid and stray-delimiter bytes that are not a Uint8Array, such as [41.5]', () => {
      expect(untypedRefusal('i', { kind: 'invalid', bytes: [0x31, 0x2e, 0x2e, 0x32], reason: 'malformed-number' })).toEqual(content(1));
      expect(untypedRefusal('s', { kind: 'stray-delimiter', bytes: [41.5] })).toEqual(content(1));
      expect(untypedRefusal('s', { kind: 'stray-delimiter', bytes: [0x29] })).toEqual(content(1));
    });

    it('refuses an integer, real, boolean or reference field of another type, and a value of no operand kind', () => {
      expect(untypedRefusal('n', { kind: 'integer', value: '1' })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'real', value: '1' })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'real', value: { numerator: 1, denominator: 1n } })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'real', value: { numerator: 1n, denominator: 1 } })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'boolean', value: 'false' })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'reference', objectNumber: '1', generation: 0 })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'reference', objectNumber: 1, generation: '0' })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'operator', bytes: latin1Bytes('Do') })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'array', items: [{ kind: 'stray-delimiter', bytes: latin1Bytes(')') }] })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'array', items: [null] })).toEqual(content(1));
      expect(untypedRefusal('n', 'name')).toEqual(content(1));
    });

    it('refuses an undefined operand, parameter or dictionary value, and leaves an undefined array item to the writer as a hole', () => {
      expect(untypedRefusal('n', undefined)).toEqual(content(1));
      const holed: Array<unknown> = [];
      holed[1] = integer(1);
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(refusal([operation('q'), { operator: 'n', operands: holed }])).toEqual(content(1));
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(refusal([operation('q'), { operator: 'BI', operands: [], inlineImage: { parameters: [undefined], data: latin1Bytes('a') } }])).toEqual(content(1));
      expect(untypedRefusal('BDC', { kind: 'dictionary', entries: new Map([[latin1Bytes('A'), undefined]]) })).toEqual(content(1));
      expect(untypedRefusal('n', { kind: 'array', items: [undefined] })).toEqual({ reason: 'sparse-array', operation: '1' });
    });

    it('writes a real whose value is a length, which serializeObject accepts too', () => {
      expect(written([operation('n', { kind: 'real', value: pt(1.5) })])).toBe('1.5 n\n');
    });

    it('refuses inline image data that is not a Uint8Array before the image is written', () => {
      expect(untypedImageRefusal(Int8Array.of(0x61))).toEqual(content(1));
      expect(untypedImageRefusal([0x61])).toEqual(content(1));
      expect(untypedImageRefusal('a')).toEqual(content(1));
    });

    it('writes bytes in a Uint8Array subclass as it writes the same bytes in a Uint8Array', () => {
      class Bytes extends Uint8Array {}
      const text = String.raw`(a\(b) /N <</K foo>> } n` + '\nBI ID xy\nEI\n';
      expect(written(everyByteField(bytes => Bytes.from(latin1Bytes(bytes))))).toBe(text);
      expect(roundTrip(everyByteField(bytes => latin1Bytes(bytes)))).toBe(text);
    });
  });

  describe('inline images', () => {
    it('writes measured data that holds a line feed and EI among its samples as stored', () => {
      expect(roundTrip([image([], gray(3), '\nEI'), operation('Q')])).toBe('BI /W 3 /H 1 /BPC 8 /CS /G ID \nEI\nEI\nQ\n');
    });

    it('writes JPEG data that holds white space, EI and white space in a COM segment as stored', () => {
      const jpeg = 'ÿØÿþ\u0000\u0006 EI ÿÙ';
      expect(roundTrip([image([], [name('F'), name('DCT')], jpeg), operation('Q')])).toBe(`BI /F /DCT ID ${jpeg}\nEI\nQ\n`);
    });

    it('writes data that ends at the first EI, empty data, and data with leading and trailing white space as stored', () => {
      expect(roundTrip([image([integer(1)], [name('F'), name('AHx')], '616263>'), image([], [], ''), image([], [name('F'), name('AHx')], '\n00> ')])).toBe(
        '1 BI /F /AHx ID 616263>\nEI\nBI ID \nEI\nBI /F /AHx ID \n00> \nEI\n',
      );
    });

    it('covers the measured position of an image read by its first EI with a comment', () => {
      const operations = read('BI /W 8 /H 1 /BPC 8 /CS /G ID ab\nEI  12 EI\n');
      expect(operations).toEqual([image([], gray(8), 'ab'), operation('EI', integer(12))]);
      expect(roundTrip(operations)).toBe('BI /W 8 /H 1 /BPC 8 /CS /G ID ab\nEI\n%%%\n12 EI\n');
    });

    it('writes a one-character comment when the measured position falls on the line feed after the image', () => {
      const operations = read('BI /W 5 /H 1 /BPC 8 /CS /G ID ab EI %\nEI\n');
      expect(operations).toEqual([image([], gray(5), 'ab'), operation('EI')]);
      expect(roundTrip(operations)).toBe('BI /W 5 /H 1 /BPC 8 /CS /G ID ab\nEI\n%\nEI\n');
    });

    it('measures an image by a real written with no decimal point as the integer it reads back as, and covers that position with a comment', () => {
      const operations = read('BI /W 4.0 /H 1 /BPC 8 /CS /G ID a EI EI');
      expect(operations).toEqual([image([], [name('W'), real(4), ...gray(4).slice(2)], 'a'), operation('EI')]);
      const text = 'BI /W 4 /H 1 /BPC 8 /CS /G ID a\nEI\n%\nEI\n';
      expect(written(operations, { fractionDigits: 3 })).toBe(text);
      expect(written([image([], [name('W'), real(3.6), ...gray(4).slice(2)], 'a'), operation('EI')], { fractionDigits: 0 })).toBe(text);
      expect(written([image([], [name('W'), { kind: 'real', value: pt(4) }, ...gray(4).slice(2)], 'a'), operation('EI')])).toBe(text);
      expect(read(text)).toEqual([image([], gray(4), 'a'), operation('EI')]);
    });

    it('checks an image whose data holds EI by the integer its real width reads back as', () => {
      // The data holds ` EI `, so the image reads back whole only when the check measures it by the width `/W 6` reads back as.
      const text = 'BI /W 6 /H 1 /BPC 8 /CS /G ID a EI b\nEI\n';
      expect(written([image([], [name('W'), real(6), ...gray(6).slice(2)], 'a EI b')], { fractionDigits: 0 })).toBe(text);
      expect(written([image([], [name('W'), { kind: 'real', value: pt(6) }, ...gray(6).slice(2)], 'a EI b')])).toBe(text);
      expect(read(text)).toEqual([image([], gray(6), 'a EI b')]);
    });

    it('keeps the shorter comment when a moved measured position falls before EI followed by a regular character', () => {
      const operations = [image([], gray(46), 'a'), image([], gray(8), 'b'), operation('EIx', integer(1))];
      expect(roundTrip(operations)).toBe('BI /W 46 /H 1 /BPC 8 /CS /G ID a\nEI\nBI /W 8 /H 1 /BPC 8 /CS /G ID b\nEI\n%%%%\n1 EIx\n');
    });

    it('lengthens the comment when the operation it moves would put another measured position where data would end', () => {
      const operations = read('BI /W 45 /H 1 /BPC 8 /CS /G ID a EI BI /W 12 /H 1 /BPC 8 /CS /G ID b EI 1 EI');
      expect(operations).toEqual([image([], gray(45), 'a'), image([], gray(12), 'b'), operation('EI', integer(1))]);
      expect(roundTrip(operations)).toBe('BI /W 45 /H 1 /BPC 8 /CS /G ID a\nEI\nBI /W 12 /H 1 /BPC 8 /CS /G ID b\nEI\n%%%%%%\n1 EI\n');
    });

    it('lengthens the comment when its own line feed would fall on a measured position before an EI operation', () => {
      const operations = read('BI /W 42 /H 1 /BPC 8 /CS /G ID a EI BI /W 8 /H 1 /BPC 8 /CS /G ID b EI EI');
      expect(operations).toEqual([image([], gray(42), 'a'), image([], gray(8), 'b'), operation('EI')]);
      expect(roundTrip(operations)).toBe('BI /W 42 /H 1 /BPC 8 /CS /G ID a\nEI\nBI /W 8 /H 1 /BPC 8 /CS /G ID b\nEI\n%%%%\nEI\n');
    });

    it('writes Flate data that holds white space, EI and white space before its end as stored', () => {
      const flate = latin1Text(deflateZlib(latin1Bytes('ab\nEI\ncd'), { level: 0 }));
      expect(roundTrip([image([], [name('F'), name('Fl')], flate), operation('Q')])).toBe(`BI /F /Fl ID ${flate}\nEI\nQ\n`);
    });

    it('refuses data that would read back ending at white space, EI and white space it holds', () => {
      expect(refusal([operation('q'), image([], [name('F'), name('Fl')], 'ab\nEI\ncd')])).toEqual(imageData(1));
    });

    it('refuses an unterminated image whose data past its measured length is white space, and writes one whose data is not', () => {
      const operations = read('BI /W 2 /H 1 /BPC 8 /CS /G ID ab\n');
      expect(operations).toEqual([image([], gray(2), 'ab\n')]);
      expect(refusal(operations)).toEqual(imageData());
      expect(roundTrip(read('BI /W 2 /H 1 /BPC 8 /CS /G ID abc'))).toBe('BI /W 2 /H 1 /BPC 8 /CS /G ID abc\nEI\n');
    });

    it('refuses an image one byte short of its measured length, which would read back with the line feed as that byte, and writes one two bytes short', () => {
      expect(refusal([image([], gray(3), 'ab')])).toEqual(imageData());
      expect(roundTrip([image([], gray(4), 'ab')])).toBe('BI /W 4 /H 1 /BPC 8 /CS /G ID ab\nEI\n');
    });

    it('refuses data that ends in EI after white space, which the line feed after it would end', () => {
      const operations = read('BI /F /Fl ID a EIEI Q');
      expect(operations).toEqual([image([], [name('F'), name('Fl')], 'a EI'), operation('Q')]);
      expect(refusal(operations)).toEqual(imageData());
    });

    it('covers a measured position that falls on an EI operation with a comment', () => {
      // The data would measure 5 bytes to the EI of the operation after the image, with no white space between them.
      const operations = [image([], gray(6), 'ab'), operation('EI')];
      expect(roundTrip(operations)).toBe('BI /W 6 /H 1 /BPC 8 /CS /G ID ab\nEI\n%\nEI\n');
    });
  });

  describe('the comment before an operation', () => {
    it('writes a comment two bytes longer than the operation it precedes where only that keeps the image', () => {
      const operations = [image([], resourceSpace(3), 'a'), operation('EI', integer(1))];
      expect(roundTrip(operations)).toBe('BI /W 3 /H 1 /BPC 8 /CS /Foo ID a\nEI\n%%%%%%\n1 EI\n');
    });

    it('refuses an image that only a comment three bytes longer than the operation it precedes would keep', () => {
      expect(refusal([image([], resourceSpace(2), ''), operation('EI')])).toEqual(imageData());
    });

    it('finds the comment at the last length its checks reach', () => {
      const images = Array.from(
        { length: 16 },
        (_, index) => `BI /W ${String((16 - index) * 36 - 32 + 100 + (index === 0 ? 31 : 6))} /H 1 /BPC 8 /CS /G ID \nEI\n`,
      );
      expect(roundTrip(crowded(22))).toBe(`${images.join('')}(${'x'.repeat(94)}) Tj\n${'%'.repeat(30)}\n(${' '.repeat(22)}EI ) Tj\n`);
    });

    it('refuses an image whose comment is one length past what its checks reach', () => {
      expect(refusal(crowded(23))).toEqual(imageData());
    });
  });

  describe('properties', () => {
    const nestedOnly = fc.constantFrom(invalid('foo', 'unknown-keyword'), invalid('EI', 'unknown-keyword'));
    const scalar = fc.oneof(
      fc.constant<PdfDirectObject>({ kind: 'null' }),
      fc.boolean().map((value): PdfDirectObject => ({ kind: 'boolean', value })),
      fc.maxSafeInteger().map(value => integer(value)),
      // Negative zero reads back as zero (parse/lexer.ts), so the generator gives zero for it.
      fc.double({ noNaN: true, noDefaultInfinity: true }).map(value => real(value === 0 ? 0 : value)),
      fc.uint8Array({ maxLength: 300 }).map((bytes): PdfDirectObject => ({ kind: 'name', bytes })),
      fc
        .tuple(fc.uint8Array({ maxLength: 40 }), fc.constantFrom<'literal' | 'hex'>('literal', 'hex'))
        .map(([bytes, encoding]): PdfDirectObject => ({ kind: 'string', bytes, encoding })),
      fc
        .tuple(fc.maxSafeInteger(), fc.maxSafeInteger())
        .map(([objectNumber, generation]): PdfDirectObject => ({ kind: 'reference', objectNumber, generation })),
      fc.constantFrom(
        invalid('1..2', 'malformed-number'),
        invalid('-.', 'malformed-number'),
        invalid('99999999999999999', 'integer-out-of-range'),
        invalid(`1${'0'.repeat(400)}.`, 'real-out-of-range'),
      ),
    );
    const { value } = fc.letrec<{ value: PdfDirectObject }>(tie => ({
      value: fc.oneof(
        { depthSize: 'small', maxDepth: 3 },
        scalar,
        fc.array(fc.oneof(tie('value'), nestedOnly), { maxLength: 4 }).map(items => array(...items)),
        fc
          .uniqueArray(fc.tuple(fc.uint8Array({ maxLength: 20 }), fc.oneof(tie('value'), nestedOnly)), { selector: ([key]) => latin1Text(key), maxLength: 3 })
          .map((entries): PdfDirectObject => ({
            kind: 'dictionary',
            // A null value reads back absent (ISO 32000-1:2008, 7.3.7).
            entries: parsedDictionaryEntries(entries.filter(([, entry]) => entry.kind !== 'null')),
          })),
      ),
    }));
    const operand = fc.oneof(
      { weight: 6, arbitrary: value.map((entry): ContentOperand => entry) },
      { weight: 1, arbitrary: fc.constantFrom(')', '>', ']', '>>', '{', '}').map(text => stray(text)) },
    );
    const operations = fc.array(
      fc.record({ operator: fc.constantFrom('q', 'Q', 'cm', 'Tj', 'TJ', 'Do', 'BX', 'EX', 'EI', 'foo'), operands: fc.array(operand, { maxLength: 5 }) }),
      { maxLength: 8 },
    );

    it('reads back the operations it writes, over operands of every kind', async () => {
      await fc.assert(
        fc.property(operations, list => {
          expect(read(written(list))).toEqual(list);
        }),
        { numRuns: 200 },
      );
    });

    // Source text as the reader meets it: inline images of the measured class, short and exact, of the JPEG class and of the first-EI class, ID and EI operators, strings holding EI after white space or before a delimiter, and comments.
    const piece = fc.oneof(
      fc.constantFrom(
        'q',
        'Q',
        'ID',
        'EI',
        '1 EI',
        '( EI ) Tj',
        '(a\nEI\nb) Tj',
        '% EI \n',
        '(EI) Tj',
        '( EI/ ) Tj',
        '[(EI)/EI] TJ',
        '1 0 0 1 2 3 cm',
        '[ EI ] TJ',
      ),
      fc
        .tuple(characters(['a', ' ', '\n', 'E', 'I'], 8), fc.oneof(fc.integer({ min: -3, max: 12 }), fc.integer({ min: 13, max: 120 })))
        .chain(([bytes, extra]) => fc.constantFrom('\n', '').map(space => `BI /W ${String(bytes.length + extra)} /H 1 /BPC 8 /CS /G ID ${bytes}${space}EI`)),
      // In a space the resources name, whose number of components the text does not give.
      fc
        .tuple(characters(['a', ' ', '\n', 'E', 'I'], 8), fc.integer({ min: 1, max: 12 }))
        .map(([bytes, width]) => `BI /W ${String(width)} /H 1 /BPC 8 /CS /R0 ID ${bytes}\nEI`),
      fc.constant('BI /F /DCT ID ÿØÿþ\u0000\u0006 EI ÿÙ\nEI'),
      characters(['6', '1', ' ', '\n', 'E'], 6).map(bytes => `BI /F /AHx ID ${bytes}>\nEI`),
      characters(['6', '1', ' ', 'E'], 6).map(bytes => `BI /F /AHx ID ${bytes}>EI`),
      characters(['x', ' ', 'E', 'I'], 4).map(bytes => `BI /F /Fl ID ${bytes}EI`),
    );
    // An image that runs to the end of its stream with no EI, and whether its data past its measured length is only white space, which the writer refuses.
    interface Unterminated {
      readonly text: string;
      readonly refused: boolean;
    }
    const unterminated = fc.oneof(
      fc.tuple(characters(['a', 'b', ' ', '\n'], 6), fc.integer({ min: -3, max: 6 })).map(([bytes, extra]): Unterminated => {
        const width = bytes.length + extra;
        const trailing = width > 0 ? bytes.slice(width) : '';
        return { text: `BI /W ${String(width)} /H 1 /BPC 8 /CS /G ID ${bytes}`, refused: trailing.length > 0 && trailing.trim() === '' };
      }),
      characters(['6', '1', ' ', '\n'], 6).map((bytes): Unterminated => ({ text: `BI /F /AHx ID ${bytes}`, refused: false })),
    );
    const source = fc.record({
      first: fc.array(piece, { maxLength: 6 }),
      last: fc.option(unterminated, { nil: undefined }),
      second: fc.option(fc.array(piece, { maxLength: 4 }), { nil: undefined }),
      separator: fc.constantFrom(' ', '\n'),
    });

    it('reads back the operations of generated source text, or refuses exactly an image that the line feed and EI written after it would end elsewhere', async () => {
      await fc.assert(
        fc.property(source, ({ first, last, second, separator }) => {
          const streams = [[...first, ...(last === undefined ? [] : [last.text])].join(separator), ...(second === undefined ? [] : [second.join(separator)])];
          const operations = read(streams);
          let reason: unknown;
          let back: Array<WrittenContentOperation> | undefined;
          try {
            back = read(written(operations));
          } catch (error: unknown) {
            reason = error instanceof InvalidArgumentError ? error.reason : error;
          }
          expect({ reason, back }).toEqual(
            last?.refused === true || operations.some(entry => endsElsewhere(entry))
              ? { reason: 'inline-image-data', back: undefined }
              : { reason: undefined, back: operations },
          );
        }),
        { numRuns: 2000 },
      );
    });
  });
});
