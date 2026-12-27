import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/publicObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { ContentOperand, ContentOperation, ReadContentOptions, SpannedContentOperation } from './contentOperations.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { interpretPage as interpretPageRaw } from '../content/interpreter.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';
import { atCuts, atEveryCut, cutPositions, outcome as streamOutcome } from '../testing/streamCuts.ts';
import { textPdf, textPdfBytes } from '../testing/textPdf.ts';

import { operandHeldBytes, readContent, readContentByteSpans, readContentOperations, readTransientContent } from './contentOperations.ts';

const operations = (content: string | ReadonlyArray<string>): Array<ContentOperation> => [
  ...readContent(typeof content === 'string' ? latin1Bytes(content) : content.map(text => latin1Bytes(text)), 32),
];

const leftOver = (content: string | ReadonlyArray<string>): ReadonlyArray<ContentOperand> => {
  const reader = readContent(typeof content === 'string' ? latin1Bytes(content) : content.map(text => latin1Bytes(text)), 32);
  for (let step = reader.next(); ; step = reader.next()) {
    if (step.done === true) {
      return step.value;
    }
  }
};

// The spanned operations read and the operands left after the last operator.
const spansAndLeftOver = (content: string): readonly [Array<SpannedContentOperation<MemoryStreamBytes>>, ReadonlyArray<ContentOperand>] => {
  const reader = readContentByteSpans(latin1Bytes(content), 32);
  const read: Array<SpannedContentOperation<MemoryStreamBytes>> = [];
  for (let step = reader.next(); ; step = reader.next()) {
    if (step.done === true) {
      return [read, step.value];
    }
    read.push(step.value);
  }
};

// Arrays nested `depth` deep as the operand of TJ.
const dictionaryEntries = (count: number): string => Array.from({ length: count }, (_, index) => `/K${String(index)} 0`).join('');

const nested = (depth: number): string => `${'['.repeat(depth)}${']'.repeat(depth)} TJ`;
// An open array of count values, the array included, its last value ending the stream. Booleans, because an integer reads ahead for a reference and reaches the token after it before it is counted.
const openArray = (count: number): string => `[${'true '.repeat(count - 2)}true`;

const name = (text: string): ContentOperand => ({ kind: 'name', bytes: latin1Bytes(text) });
const integer = (value: number): ContentOperand => ({ kind: 'integer', value });
const literal = (text: string): ContentOperand => ({ kind: 'string', bytes: latin1Bytes(text), encoding: 'literal' });
const array = (...values: ReadonlyArray<number>): ContentOperand => ({
  kind: 'array',
  items: values.map((value): PdfDirectObject => ({ kind: 'integer', value })),
});

// SOI, a COM segment and EOI.
const jpeg = (comment: string): string => `\u00FF\u00D8\u00FF\u00FE\u0000${String.fromCodePoint(comment.length + 2)}${comment}\u00FF\u00D9`;
const dctImage = (data: string): string => `BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID ${data}\nEI`;
// The operators read, each inline image as its data.
const imageData = (content: string | ReadonlyArray<string>): Array<string> =>
  operations(content).flatMap(({ operator, inlineImage }) => (inlineImage === undefined ? [operator] : [latin1Text(inlineImage.data)]));

describe('content operations', () => {
  it.each(['array', 'spans'] as const)('refuses a detached %s after yielding an inline image', layout => {
    const bytes = latin1Bytes('BI /W 1 /H 1 /BPC 8 /CS /G ID x EI').slice();
    const input = layout === 'array' ? bytes : { byteLength: bytes.length, spans: [bytes.subarray(0, 10), bytes.subarray(10)] };
    const reader = readContentOperations(input);
    expect(reader.next()).toStrictEqual({
      done: false,
      value: {
        operator: 'BI',
        operands: [],
        stream: 0,
        offset: 0,
        inlineImage: { parameters: [name('W'), integer(1), name('H'), integer(1), name('BPC'), integer(8), name('CS'), name('G')], data: Uint8Array.of(120) },
      },
    });
    bytes.buffer.transfer();
    let failure: unknown;
    try {
      reader.next();
    } catch (error: unknown) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(InvalidArgumentError);
    expect(failure).toMatchObject({ reason: 'detached-input' });
  });

  it('reads each operator with its parsed operands and offset', () => {
    expect(operations('1 0 0 1 10 20.5 cm\n/F1 12 Tf [(A) -50 (B)] TJ')).toStrictEqual([
      {
        operator: 'cm',
        operands: [...[1, 0, 0, 1, 10].map(value => ({ kind: 'integer', value })), { kind: 'real', value: 20.5 }],
        stream: 0,
        offset: 16,
      },
      { operator: 'Tf', operands: [name('F1'), { kind: 'integer', value: 12 }], stream: 0, offset: 26 },
      {
        operator: 'TJ',
        operands: [
          {
            kind: 'array',
            items: [
              { kind: 'string', bytes: latin1Bytes('A'), encoding: 'literal' },
              { kind: 'integer', value: -50 },
              { kind: 'string', bytes: latin1Bytes('B'), encoding: 'literal' },
            ],
          },
        ],
        stream: 0,
        offset: 43,
      },
    ]);
  });

  it('keeps one operand stack across streams without joining tokens at their boundaries', () => {
    const [moveTo] = operations(['1', '0 0 m']);
    expect([moveTo?.operands, moveTo?.stream, moveTo?.offset]).toStrictEqual([
      [
        { kind: 'integer', value: 1 },
        { kind: 'integer', value: 0 },
        { kind: 'integer', value: 0 },
      ],
      1,
      4,
    ]);
  });

  describe('an array or dictionary operand split between streams', () => {
    // ISO 32000-1:2008, 7.7.3.3, Table 30, Contents: "The division between streams may occur only at the boundaries between lexical tokens", and these divisions fall between two tokens.
    it('reads the array as one operand without joining the tokens on either side of the division', () => {
      expect(operations(['[1', '2] TJ'])).toStrictEqual([{ operator: 'TJ', operands: [array(1, 2)], stream: 1, offset: 3 }]);
    });

    it('reads a dictionary divided between a key and its value', () => {
      expect(operations(['/Span <</MCID', '7>> BDC'])).toStrictEqual([
        {
          operator: 'BDC',
          operands: [name('Span'), { kind: 'dictionary', entries: new PdfDictionaryEntries([[latin1Bytes('MCID'), { kind: 'integer', value: 7 }]]) }],
          stream: 1,
          offset: 4,
        },
      ]);
    });

    it('reads an array divided over three streams, the middle one empty, and the operations after it', () => {
      expect(operations(['q [1 %c', '', '2]', 'TJ Q'])).toStrictEqual([
        { operator: 'q', operands: [], stream: 0, offset: 0 },
        { operator: 'TJ', operands: [array(1, 2)], stream: 3, offset: 0 },
        { operator: 'Q', operands: [], stream: 3, offset: 3 },
      ]);
    });

    it('reads an array parameter of an inline image divided between streams', () => {
      const [image] = operations(['BI /W 1 /H 1 /BPC 8 /CS /G /D [0', '1] ID A EI']);
      expect(image?.inlineImage?.parameters.slice(-2)).toStrictEqual([name('D'), array(0, 1)]);
    });

    it.each([
      ['a stream division falls between parameters', ['q BI /W 1 /H 1 /BPC 8 /CS /G', '/D [0 1] ID A EI'], 16],
      ['a stream division falls inside an array parameter', ['q BI /W 1 /H 1 /BPC 8 /CS /G /D [0', '1] ID A EI'], 10],
    ])('ends the span of an inline image in the stream of EI when %s', (_, streams, end) => {
      const spans = [
        ...readContentByteSpans(
          streams.map(text => latin1Bytes(text)),
          32,
        ),
      ].map(operation => [operation.operator, operation.stream, operation.start, operation.endStream, operation.end]);
      expect(spans).toStrictEqual([
        ['q', 0, 0, 0, 1],
        ['BI', 0, 2, 1, end],
      ]);
    });

    it('ends the span of a BI without ID in its own stream when the operator after it is in a later stream', () => {
      const spans = [...readContentByteSpans([latin1Bytes('q BI /W 1'), latin1Bytes('Q')], 32)].map(operation => [
        operation.operator,
        operation.stream,
        operation.start,
        operation.endStream,
        operation.end,
      ]);
      expect(spans).toStrictEqual([
        ['q', 0, 0, 0, 1],
        ['BI', 0, 2, 0, 4],
        ['Q', 1, 0, 1, 1],
      ]);
    });

    it('places the operation in the stream of its operator, starting the span at the operator', () => {
      const spans = [...readContentByteSpans([latin1Bytes('[1'), latin1Bytes('2] 0 d')], 32)].map(operation => [
        operation.stream,
        operation.offset,
        operation.start,
        operation.end,
      ]);
      expect(spans).toStrictEqual([[1, 5, 5, 6]]);
    });

    it('reads nesting up to maxNesting and refuses it past maxNesting', () => {
      expect(operations(['['.repeat(32), `${']'.repeat(32)} TJ`]).map(operation => operation.operator)).toStrictEqual(['TJ']);
      expect(() => operations(['['.repeat(33), `${']'.repeat(33)} TJ`])).toThrow(ResourceLimitError);
      expect(() => operations(['['.repeat(33), `${']'.repeat(33)} TJ`])).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    });

    it('reads nesting that reaches maxNesting only after the division and refuses it one past', () => {
      expect(operations(['['.repeat(20), `${'['.repeat(12)}${']'.repeat(32)} TJ`]).map(operation => operation.operator)).toStrictEqual(['TJ']);
      expect(() => operations(['['.repeat(20), `${'['.repeat(13)}${']'.repeat(33)} TJ`])).toThrow(ResourceLimitError);
      expect(() => operations(['['.repeat(20), `${'['.repeat(13)}${']'.repeat(33)} TJ`])).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    });

    it('refuses an array still open after the last stream as it refuses the same bytes in one stream', () => {
      // The end of the content is read as one more value, so 16,383 values and the end pass the limit.
      expect(() => operations(['[', '0 '.repeat(16_382)])).toThrow(ParseError);
      expect(() => operations(['[', '0 '.repeat(16_383)])).toThrow(ResourceLimitError);
      expect(() => operations(['[', '0 '.repeat(16_383)])).toThrow(expect.objectContaining({ reason: 'object-values' }));
      expect(() => operations(`[${'0 '.repeat(16_382)}`)).toThrow(ParseError);
      expect(() => operations(`[${'0 '.repeat(16_383)}`)).toThrow(ResourceLimitError);
      expect(() => operations(`[${'0 '.repeat(16_383)}`)).toThrow(expect.objectContaining({ reason: 'object-values' }));
    });

    it('reads an array of 16,384 values, the array included, and refuses one of 16,385', () => {
      const [operation] = operations([`[${'0 '.repeat(8000)}`, `${'0 '.repeat(8383)}] TJ`]);
      const [read] = operation?.operands ?? [];
      expect(read?.kind === 'array' ? read.items.length : undefined).toBe(16_383);
      expect(() => operations([`[${'0 '.repeat(8000)}`, `${'0 '.repeat(8384)}] TJ`])).toThrow(ResourceLimitError);
      expect(() => operations([`[${'0 '.repeat(8000)}`, `${'0 '.repeat(8384)}] TJ`])).toThrow(expect.objectContaining({ reason: 'object-values' }));
    });

    it.each([
      ['16,384 values', [openArray(16_384), '(a']],
      ['nesting of 32', ['[', `${'['.repeat(31)}(a`]],
      ['nesting of 32 reached in a middle stream', ['[', '['.repeat(31), '(a']],
    ])('reports an unterminated string after %s in one or several streams', (_, streams) => {
      expect(() => operations(streams.join('\n'))).toThrow(ParseError);
      expect(() => operations(streams)).toThrow(ParseError);
    });

    it.each([
      ['16,385 values', [openArray(16_385), '(a'], 'object-values'],
      ['nesting of 33', ['[', `${'['.repeat(32)}(a`], 'max-nesting'],
      ['nesting of 33 reached in a middle stream', ['[', '['.repeat(32), '(a'], 'max-nesting'],
    ])('refuses %s before an unterminated string in one or several streams', (_, streams, reason) => {
      expect(() => operations(streams.join('\n'))).toThrow(ResourceLimitError);
      expect(() => operations(streams.join('\n'))).toThrow(expect.objectContaining({ reason }));
      expect(() => operations(streams)).toThrow(ResourceLimitError);
      expect(() => operations(streams)).toThrow(expect.objectContaining({ reason }));
    });

    it.each([
      ['a string divided inside the array', ['[(a', 'b)] TJ']],
      ['an array still open after the last stream', ['[1', '2']],
      ['an array closed by a dictionary delimiter', ['[1', '>> TJ']],
    ])('throws ParseError for %s', (_, streams) => {
      expect(() => operations(streams)).toThrow(ParseError);
    });
  });

  it('reads an inline image as one BI operation with its parameters and data', () => {
    const [save, image, restore] = operations('q BI /W 6 /H 1 /BPC 8 /CS /G ID\nA EI B EI Q');
    expect([save?.operator, image, restore]).toStrictEqual([
      'q',
      {
        operator: 'BI',
        operands: [],
        inlineImage: {
          parameters: [name('W'), integer(6), name('H'), integer(1), name('BPC'), integer(8), name('CS'), name('G')],
          data: latin1Bytes('A EI B'),
        },
        stream: 0,
        offset: 2,
      },
      { operator: 'Q', operands: [], stream: 0, offset: 42 },
    ]);
  });

  // ISO 32000-1:2008, 8.9.7 sets no bound on the white space before EI, so 65 spaces still end the measured samples, which hold bytes that read as text operators.
  it('ends measured samples at the EI that a long run of white space separates from them', () => {
    const samples = '\nEI\nBT /F1 10 Tf 10 120 Td (INSIDE) Tj ET\n';
    const content = `BT (BEFORE) Tj ET q BI /W ${String(samples.length)} /H 1 /BPC 8 /CS /G ID ${samples}${' '.repeat(65)}EI Q BT (AFTER) Tj ET`;
    const at = (text: string, from = 0): number => content.indexOf(text, from);
    expect(publicRead(content)).toStrictEqual({
      read: [
        { operator: 'BT', operands: [], stream: 0, offset: 0 },
        { operator: 'Tj', operands: [{ kind: 'string', bytes: latin1Bytes('BEFORE'), encoding: 'literal' }], stream: 0, offset: at('Tj') },
        { operator: 'ET', operands: [], stream: 0, offset: at('ET') },
        { operator: 'q', operands: [], stream: 0, offset: at('q ') },
        {
          operator: 'BI',
          operands: [],
          inlineImage: {
            parameters: [name('W'), integer(samples.length), name('H'), integer(1), name('BPC'), integer(8), name('CS'), name('G')],
            data: latin1Bytes(samples),
          },
          stream: 0,
          offset: at('BI'),
        },
        { operator: 'Q', operands: [], stream: 0, offset: at('Q') },
        { operator: 'BT', operands: [], stream: 0, offset: at('BT', at('Q')) },
        { operator: 'Tj', operands: [{ kind: 'string', bytes: latin1Bytes('AFTER'), encoding: 'literal' }], stream: 0, offset: at('Tj', at('Q')) },
        { operator: 'ET', operands: [], stream: 0, offset: at('ET', at('Q')) },
      ],
      returned: [],
    });
  });

  describe('a DCT inline image', () => {
    it('reads past an EI sequence in a COM segment to the EI after the end of the JPEG', () => {
      expect(imageData(`q ${dctImage(jpeg(' EI '))} Q`)).toStrictEqual(['q', jpeg(' EI '), 'Q']);
    });

    // The first walk skips by a segment length past the end of the stream and finds no end.
    it('reads a JPEG after one whose markers lead nowhere as it reads it in a stream of its own', () => {
      const unending = '\u00FF\u00D8\u00FF\u00FE\u00FF\u00FF';
      const second = jpeg(' EI '.padEnd(64, 'c'));
      expect([imageData(`${dctImage(unending)} ${dctImage(second)} Q`), imageData([dctImage(unending), `${dctImage(second)} Q`])]).toStrictEqual([
        [unending, second, 'Q'],
        [unending, second, 'Q'],
      ]);
    });
  });

  it('reports byte spans for rewriting without changing ordinary reads', () => {
    const bytes = latin1Bytes('q 0.5 0 0 rg\nBI /W 1 /H 1 /BPC 8 /CS /G ID\nA EI\nQ');
    const ranged = [...readContentByteSpans(bytes, 32)];
    expect(ranged.map(operation => [operation.start, operation.end, new TextDecoder().decode(bytes.subarray(operation.start, operation.end))])).toStrictEqual([
      [0, 1, 'q'],
      [2, 12, '0.5 0 0 rg'],
      [13, 47, 'BI /W 1 /H 1 /BPC 8 /CS /G ID\nA EI'],
      [48, 49, 'Q'],
    ]);
  });

  it.each([
    ['an inline image', '0 BI /W 1 /H 1 /BPC 8 /CS /G ID A EI', 38],
    ['a BI without ID', '0 BI /W 1 Q', 6],
    ['a BI that the content ends before ID', '0 BI', 6],
  ])('starts the span of %s at the operand before BI', (_, content, end) => {
    // SpannedContentOperation.start: "First operand byte, or the operator byte when it has no operands."
    const [, image] = readContentByteSpans(latin1Bytes(`q ${content}`), 32);
    expect([image?.operator, image?.operands, image?.offset, image?.start, image?.end]).toStrictEqual(['BI', [integer(0)], 4, 2, end]);
  });

  it('marks an inline image whose data no EI ends, whatever the data ends with', () => {
    const image = 'BI /W 1 /H 1 /BPC 8 /CS /G ID a';
    expect([' EI', ' EI q', 'EI', '', 'EIq', ' EIq'].map(end => spansAndLeftOver(`${image}${end}`)[0][0]?.unendedImage)).toStrictEqual([
      undefined,
      undefined,
      undefined,
      true,
      true,
      true,
    ]);
  });

  it('starts the span of a BI at BI when its operand is in an earlier stream', () => {
    const spans = [...readContentByteSpans([latin1Bytes('0'), latin1Bytes('BI /W 1 /H 1 /BPC 8 /CS /G ID A EI')], 32)].map(operation => [
      operation.stream,
      operation.offset,
      operation.start,
      operation.end,
    ]);
    expect(spans).toStrictEqual([[1, 0, 0, 34]]);
  });

  it('leaves the parameters of a BI without ID to the next operator', () => {
    expect(operations('BI /W 1 Q')).toStrictEqual([
      { operator: 'BI', operands: [], stream: 0, offset: 0 },
      { operator: 'Q', operands: [name('W'), { kind: 'integer', value: 1 }], stream: 0, offset: 8 },
    ]);
  });

  it.each([']', '>>', ')'])('keeps the stray closing delimiter %s as an operand', delimiter => {
    expect(operations(`0 ${delimiter} w`)[0]?.operands).toStrictEqual([integer(0), { kind: 'stray-delimiter', bytes: latin1Bytes(delimiter) }]);
  });

  it('reports a BI that the content ends before ID without an image, leaving its parameters over', () => {
    expect(spansAndLeftOver('BI /W 1')).toStrictEqual([
      [{ operator: 'BI', operands: [], stream: 0, offset: 0, start: 0, endStream: 0, end: 2 }],
      [name('W'), integer(1)],
    ]);
  });

  it('reports a BI followed by another BI without an image, and gives the second the parameters after it', () => {
    expect(operations('BI /W 1 BI /W 1 /H 1 /BPC 8 /CS /G ID\nA EI Q')).toStrictEqual([
      { operator: 'BI', operands: [], stream: 0, offset: 0 },
      {
        operator: 'BI',
        operands: [name('W'), integer(1)],
        inlineImage: { parameters: [name('W'), integer(1), name('H'), integer(1), name('BPC'), integer(8), name('CS'), name('G')], data: latin1Bytes('A') },
        stream: 0,
        offset: 8,
      },
      { operator: 'Q', operands: [], stream: 0, offset: 43 },
    ]);
  });

  it('refuses operands nested deeper than maxNesting and reads them at it', () => {
    expect(operations(nested(32)).map(operation => operation.operator)).toStrictEqual(['TJ']);
    expect(() => operations(nested(33))).toThrow(ResourceLimitError);
    expect(() => operations(nested(33))).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('returns the operands left after the last operator', () => {
    expect(leftOver('0 0 m 1 true')).toStrictEqual([
      { kind: 'integer', value: 1 },
      { kind: 'boolean', value: true },
    ]);
  });

  it('refuses an oversized pending operand stack before the operator', () => {
    expect(() => operations('0 '.repeat(16_385))).toThrow(ResourceLimitError);
    expect(() => operations('0 '.repeat(16_385))).toThrow(expect.objectContaining({ reason: 'content-operands' }));
  });

  it('reads an operator with 16,384 operands', () => {
    const [operation] = operations(`${'0 '.repeat(16_384)}n`);
    expect([operation?.operator, operation?.operands.length]).toStrictEqual(['n', 16_384]);
  });

  it('refuses an array operand of 16,385 values, the array included, while it is parsed', () => {
    expect(() => operations(`[${'0 '.repeat(16_384)}] TJ`)).toThrow(ResourceLimitError);
    expect(() => operations(`[${'0 '.repeat(16_384)}] TJ`)).toThrow(expect.objectContaining({ reason: 'object-values' }));
  });

  it('reads an array operand of 16,384 values, the array included', () => {
    const [operation] = operations(`[${'0 '.repeat(16_383)}] TJ`);
    const [array] = operation?.operands ?? [];
    expect([operation?.operator, array?.kind === 'array' ? array.items.length : undefined]).toStrictEqual(['TJ', 16_383]);
  });

  it('counts the values of a dictionary operand but not its keys', () => {
    const [operation] = operations(`<<${dictionaryEntries(16_383)}>> BDC`);
    const [dictionary] = operation?.operands ?? [];
    expect([operation?.operator, dictionary?.kind === 'dictionary' ? dictionary.entries.size : undefined]).toStrictEqual(['BDC', 16_383]);
    expect(() => operations(`<<${dictionaryEntries(16_384)}>> BDC`)).toThrow(ResourceLimitError);
    expect(() => operations(`<<${dictionaryEntries(16_384)}>> BDC`)).toThrow(expect.objectContaining({ reason: 'object-values' }));
  });

  it('throws ParseError for an operand it cannot read', () => {
    expect(() => operations('(unterminated Tj')).toThrow(ParseError);
  });
});

// What a reader yields, and what it returns or throws after that.
type Outcome =
  | { readonly read: Array<ContentOperation>; readonly returned: ReadonlyArray<ContentOperand> }
  | { readonly read: Array<ContentOperation>; readonly thrown: string };

const thrown = (error: unknown): string => {
  if (error instanceof ResourceLimitError) {
    return `ResourceLimitError ${error.reason}`;
  }
  if (error instanceof ParseError) {
    return `ParseError ${String(error.reason)} at ${String(error.offset)}`;
  }
  throw error;
};

const outcome = (reader: Generator<ContentOperation, ReadonlyArray<ContentOperand>>): Outcome => {
  const read: Array<ContentOperation> = [];
  try {
    for (let step = reader.next(); ; step = reader.next()) {
      if (step.done === true) {
        return { read, returned: step.value };
      }
      read.push(step.value);
    }
  } catch (error: unknown) {
    return { read, thrown: thrown(error) };
  }
};

const bytesOf = (content: string | ReadonlyArray<string>): Uint8Array | Array<Uint8Array> =>
  typeof content === 'string' ? latin1Bytes(content) : content.map(text => latin1Bytes(text));

const publicRead = (content: string | ReadonlyArray<string>, options?: ReadContentOptions): Outcome =>
  outcome(readContentOperations(bytesOf(content), options));

const operators = (result: Outcome): Array<string> => result.read.map(({ operator }) => operator);

// The levels of arrays in each operation's first operand, each holding only the next and the innermost empty, counted without recursion; -1 for any other shape.
const levels = (result: Outcome): Array<[string, number]> =>
  result.read.map(({ operator, operands }) => {
    let count = 0;
    let operand: ContentOperand | undefined = operands[0];
    while (operand?.kind === 'array' && operand.items.length === 1) {
      count++;
      operand = operand.items[0];
    }
    return [operator, operand === undefined ? 0 : operand.kind === 'array' && operand.items.length === 0 ? count + 1 : -1];
  });

// One operation per operator in the text, each without operands.
const bare = (text: string): Array<ContentOperation> => {
  const read: Array<ContentOperation> = [];
  for (const match of text.matchAll(/\S+/gu)) {
    read.push({ operator: match[0], operands: [], stream: 0, offset: match.index });
  }
  return read;
};

// Dictionaries nested `depth` deep as the operand of BDC.
const dictionaries = (depth: number): string => `${'<</K '.repeat(depth)}1${'>>'.repeat(depth)} BDC`;

// The array of the name each operation takes as its first operand, read by readTransientContent, which reuses its operations, as each is given.
const transientNameArrays = (content: string): Array<Uint8Array | undefined> =>
  Array.from(readTransientContent([latin1Bytes(content)], 32), operation => {
    const operand = operation.operands[0];
    return operand?.kind === 'name' ? operand.bytes : undefined;
  });

// Whether each of the first 130 names shares its array with the name 130 operations later.
const sharing = (arrays: ReadonlyArray<Uint8Array | undefined>): Array<boolean> =>
  arrays.slice(0, 130).map((array, index) => array !== undefined && array === arrays[index + 130]);

describe('names shared within one stream', () => {
  // Each operation names /N0 to /N128 once with gs, then a 128-byte name, twice over: with bounded sharing the 128 names read first share one array between their two readings, and /N128, the 129th distinct name, and the 128-byte name do not.
  const long = `L${'x'.repeat(127)}`;
  const names = [...Array.from({ length: 129 }, (_, index) => `/N${String(index)} gs`), `/${long} gs`].join(' ');

  // Whether each name a reader gives shares its array with its second reading.
  const readNames = (read: (bytes: Uint8Array) => Iterable<Pick<ContentOperation, 'operands'>>): Array<boolean> =>
    sharing(
      Array.from(read(latin1Bytes(`${names} ${names}`)), operation => {
        const operand = operation.operands[0];
        return operand?.kind === 'name' ? operand.bytes : undefined;
      }),
    );

  it('shares the array of each of the first 128 distinct names of at most 127 bytes of a stream read for execution, and of no name after them', () => {
    const shared = sharing(transientNameArrays(`${names} ${names}`));
    expect([shared.slice(0, 128).every(Boolean), shared[128], shared[129]]).toStrictEqual([true, false, false]);
  });

  it('shares the arrays of the first 128 names of at most 127 bytes when reading byte spans, and of every name when reading operations', () => {
    expect([readNames(bytes => readContentByteSpans(bytes, 32)), readNames(bytes => readContent(bytes, 32))]).toStrictEqual([
      [...Array<boolean>(128).fill(true), false, false],
      Array<boolean>(130).fill(true),
    ]);
  });
});

// Counts the bytes taken and not given back, as a call's ledger would.
const heldRecorder = (): { readonly current: () => number; reserve: (bytes: number) => void; release: (bytes: number) => void } => {
  let current = 0;
  return {
    current: () => current,
    reserve: bytes => {
      current += bytes;
    },
    release: bytes => {
      current -= bytes;
    },
  };
};

// The first operand of `text` followed by an operator, as readContentOperations parses it.
const firstOperand = (text: string, maxNesting = 256): ContentOperand => {
  const [operation] = readContentOperations(latin1Bytes(`${text} n`), { maxNesting });
  const operand = operation?.operands[0];
  if (operand === undefined) {
    throw new Error(`no operand in ${text}`);
  }
  return operand;
};

// The bytes held while each operation is given, and after the reader is done.
const heldAt = (content: ReadonlyArray<string>): ReadonlyArray<readonly [string, number]> => {
  const held = heldRecorder();
  const seen: Array<readonly [string, number]> = [];
  for (const operation of readTransientContent(
    content.map(text => latin1Bytes(text)),
    32,
    undefined,
    undefined,
    held,
  )) {
    seen.push([operation.operator, held.current()]);
  }
  return [...seen, ['end', held.current()]];
};

// The most bytes held while `content` is read, all of which are given back by its end.
const peakOf = (content: string): number => {
  let peak = 0;
  const held = heldRecorder();
  const reserve = (bytes: number): void => {
    held.reserve(bytes);
    peak = Math.max(peak, held.current());
  };
  Array.from(readTransientContent([latin1Bytes(content)], 32, undefined, undefined, { reserve, release: held.release }));
  expect(held.current()).toBe(0);
  return peak;
};

describe('operands held', () => {
  it('counts each operand at its slot and every value it holds', () => {
    const counted = [
      '0',
      '-2.5',
      'true',
      'null',
      '1 0 R',
      '(abc)',
      '<0102>',
      '/',
      '/Name',
      '1.2.3',
      ')',
      '[]',
      '[0 (ab)]',
      '[[] []]',
      '<<>>',
      '<</A 1/BC null>>',
    ].map(text => [text, operandHeldBytes(firstOperand(text))]);
    expect(counted).toStrictEqual([
      ['0', 96],
      ['-2.5', 96],
      ['true', 96],
      ['null', 96],
      ['1 0 R', 112],
      ['(abc)', 339],
      ['<0102>', 338],
      ['/', 336],
      ['/Name', 340],
      ['1.2.3', 341],
      [')', 337],
      ['[]', 272],
      ['[0 (ab)]', 706],
      ['[[] []]', 816],
      ['<<>>', 528],
      // The entry whose value is null is stored, and counted, though it reads as absent.
      ['<</A 1/BC null>>', 1718],
    ]);
  });

  it('counts an operand nested deeper than the call stack walks', () => {
    expect([
      operandHeldBytes(firstOperand(`${'['.repeat(16_383)}${']'.repeat(16_383)}`, 16_383)),
      operandHeldBytes(firstOperand(`${'['.repeat(16_384)}${']'.repeat(16_384)}`, 16_384)),
    ]).toStrictEqual([4_456_176, 4_456_448]);
  });

  it('holds the operands before an operator until it has run, the ones it does not take included', () => {
    expect([heldAt(['0 1 m [[] []] /F Do 5 f']), heldAt(['0 1 2 m [[] []] [[] [] []] /F Do 5 6 f'])]).toStrictEqual([
      [
        ['m', 192],
        ['Do', 1153],
        ['f', 96],
        ['end', 0],
      ],
      [
        ['m', 288],
        ['Do', 2241],
        ['f', 192],
        ['end', 0],
      ],
    ]);
  });

  it('holds operands across streams, and an inline image with its parameters and the operands before BI', () => {
    expect([heldAt(['0 1', ' m']), heldAt(['/A BI /W 1 /H 1 /BPC 8 /CS /G ID \u0080 EI 0 g'])]).toStrictEqual([
      [
        ['m', 192],
        ['end', 0],
      ],
      [
        ['BI', 2313],
        ['g', 96],
        ['end', 0],
      ],
    ]);
  });

  it('holds the operands before a BI without ID only while the BI is given, and its parameters until the operator that follows has run', () => {
    expect([heldAt(['/A BI /W 1 g']), heldAt(['/A /B BI /W 1 /H 2 g'])]).toStrictEqual([
      [
        ['BI', 770],
        ['g', 433],
        ['end', 0],
      ],
      [
        ['BI', 1540],
        ['g', 866],
        ['end', 0],
      ],
    ]);
  });

  // The tables hold 4 bytes for each 64 bytes of the stream, and the record of failed walks one bit for each byte.
  it.each([
    ['samples that white space separates from EI', `BI /W 1 /H 1 /BPC 8 /CS /G ID x${' '.repeat(65_536)} EI`, 4 * Math.ceil((31 + 65_536 + 3) / 64)],
    [
      'a JPEG without an end marker',
      `BI /F /DCT ID \u00FF\u00D8\u00FF\u00DA\u0000\u0002${'a'.repeat(65_536)}`,
      4 * Math.ceil((14 + 6 + 65_536) / 64) + Math.ceil((14 + 6 + 65_536) / 8) + 1,
    ],
  ])('takes the tables that find the end of %s before allocating them, until the stream ends', (_, text, tables) => {
    // The same image, or another JPEG with an end, whose data needs no table.
    const short = text.replace(/ {65536}/u, '').replace(/a{65536}/u, '\u00FF\u00D9\nEI');
    expect(peakOf(text) - peakOf(short)).toBe(tables);
    const refused = new Error('refused');
    const reader = readTransientContent([latin1Bytes(text)], 32, undefined, undefined, {
      reserve: bytes => {
        if (bytes > 4096) {
          throw refused;
        }
      },
      release: () => undefined,
    });
    expect(() => reader.next()).toThrow(refused);
  });

  it('keeps the table counted that finds the EI long after encoded data, and what reading the data holds only while it is read', () => {
    const image = `BI /W 1 /H 1 /BPC 8 /CS /G /F /Fl ID ${latin1Text(deflateZlib(Uint8Array.of(65)))}`;
    const [short, long] = [`${image}\nEI q`, `${image}${' '.repeat(65_536)}EI q`];
    const [atShort = 0, atLong = 0] = [short, long].map(text => heldAt([text])[0]?.[1]);
    expect([atLong - atShort, peakOf(short) - atShort]).toStrictEqual([4 * Math.ceil(long.length / 64), 16_384]);
  });

  it('gives back what it holds when the caller stops early or reading throws', () => {
    const stopped = heldRecorder();
    for (const operation of readTransientContent([latin1Bytes('0 1 m 2 3 4 l')], 32, undefined, undefined, stopped)) {
      expect(operation.operator).toBe('m');
      break;
    }
    const thrown = heldRecorder();
    const read = (): void => {
      for (const operation of readTransientContent([latin1Bytes('0 1 m 2 3 (abc')], 32, undefined, undefined, thrown)) {
        expect(operation.operator).toBe('m');
      }
    };
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ offset: 10 }));
    expect([stopped.current(), thrown.current()]).toStrictEqual([0, 0]);
  });
});

describe('pending names between streams', () => {
  it('reports a newly carried name only when its stream ends', () => {
    const ended: Array<[number, string | undefined]> = [];
    const reader = readTransientContent(
      ['/A /B', '', 'cs /C 2', 'MP'].map(stream => latin1Bytes(stream)),
      32,
      undefined,
      (stream, name) => {
        ended.push([stream, name === undefined ? undefined : latin1Text(name)]);
      },
    );
    expect(reader.next().value).toMatchObject({ operator: 'cs', stream: 2 });
    expect(ended).toStrictEqual([
      [0, 'B'],
      [1, undefined],
    ]);
    expect(reader.next().value).toMatchObject({ operator: 'MP', stream: 3 });
    expect(reader.next()).toStrictEqual({ done: true, value: [] });
    expect(ended).toStrictEqual([
      [0, 'B'],
      [1, undefined],
      [2, undefined],
    ]);
  });
});

describe('readContentOperations', () => {
  it('reads every kind of operand, compatibility sections and unknown operators, and skips comments', () => {
    const content = '/Tx BMC BX 1 2 foo EX % 0 0 m Do\n<</K [1 (a\\)b) <4142>]/K 2>> -0.5 true null 3 0 R 1..2 [m] ] gs EMC 7 /N#20x';
    const at = (operator: string): number => content.indexOf(` ${operator} `) + 1;
    expect(publicRead(content)).toStrictEqual({
      read: [
        { operator: 'BMC', operands: [name('Tx')], stream: 0, offset: 4 },
        { operator: 'BX', operands: [], stream: 0, offset: 8 },
        { operator: 'foo', operands: [integer(1), integer(2)], stream: 0, offset: at('foo') },
        { operator: 'EX', operands: [], stream: 0, offset: at('EX') },
        {
          operator: 'gs',
          operands: [
            { kind: 'dictionary', entries: new PdfDictionaryEntries([[latin1Bytes('K'), { kind: 'integer', value: 2 }]]) },
            { kind: 'real', value: -0.5 },
            { kind: 'boolean', value: true },
            { kind: 'null' },
            { kind: 'reference', objectNumber: 3, generation: 0 },
            { kind: 'invalid', bytes: latin1Bytes('1..2'), reason: 'malformed-number' },
            { kind: 'array', items: [{ kind: 'invalid', bytes: latin1Bytes('m'), reason: 'unknown-keyword' }] },
            { kind: 'stray-delimiter', bytes: latin1Bytes(']') },
          ],
          stream: 0,
          offset: at('gs'),
        },
        { operator: 'EMC', operands: [], stream: 0, offset: at('EMC') },
      ],
      returned: [integer(7), name('N x')],
    });
  });

  it('reads an array operand and the parameters of an inline image that continue into the next stream', () => {
    expect(publicRead(['q [1', '2] 0 d BI /W 1 /H 1', '/BPC 8 /CS /G ID A EI Q'])).toStrictEqual({
      read: [
        { operator: 'q', operands: [], stream: 0, offset: 0 },
        { operator: 'd', operands: [array(1, 2), integer(0)], stream: 1, offset: 5 },
        {
          operator: 'BI',
          operands: [],
          inlineImage: {
            parameters: [name('W'), integer(1), name('H'), integer(1), name('BPC'), integer(8), name('CS'), name('G')],
            data: latin1Bytes('A'),
          },
          stream: 1,
          offset: 7,
        },
        { operator: 'Q', operands: [], stream: 2, offset: 22 },
      ],
      returned: [],
    });
  });

  it('gives inline image data as a view of the content, and every name operand an array of its own', () => {
    const content = latin1Bytes('/A gs BI /W 2 /H 1 /BPC 8 /CS /G ID xy EI /A gs');
    const [first, image, second] = readContentOperations(content);
    const data = image?.inlineImage?.data;
    expect([data?.buffer === content.buffer, data?.byteOffset, data === undefined ? undefined : latin1Text(data)]).toStrictEqual([
      true,
      latin1Text(content).indexOf('xy'),
      'xy',
    ]);
    const [one] = first?.operands ?? [];
    const [two] = second?.operands ?? [];
    expect([one?.kind === 'name' && two?.kind === 'name' && one.bytes !== two.bytes, two]).toStrictEqual([true, name('A')]);
  });

  it('copies content whose memory is a resizable ArrayBuffer when it is called', () => {
    const buffer = new ArrayBuffer(16, { maxByteLength: 32 });
    const content = new Uint8Array(buffer);
    content.set(latin1Bytes('BI /W 1 /H 1 ID x EI'.slice(0, 16)));
    const reader = readContentOperations(content);
    content.fill(0x20);
    expect(operators(outcome(reader))).toStrictEqual(['BI']);
  });

  it('yields operations that a caller can keep, each unchanged after the ones read later', () => {
    const content = '1 0 0 RG 2 w /A gs q Q';
    const at = (operator: string): number => content.indexOf(` ${operator}`) + 1;
    expect([...readContentOperations(latin1Bytes(content))]).toStrictEqual([
      { operator: 'RG', operands: [integer(1), integer(0), integer(0)], stream: 0, offset: at('RG') },
      { operator: 'w', operands: [integer(2)], stream: 0, offset: at('w') },
      { operator: 'gs', operands: [name('A')], stream: 0, offset: at('gs') },
      { operator: 'q', operands: [], stream: 0, offset: at('q') },
      { operator: 'Q', operands: [], stream: 0, offset: at('Q') },
    ]);
  });

  it('keeps names that a caller changes out of later operations', () => {
    const reader = readContentOperations(latin1Bytes('/A gs /A gs'));
    const first = reader.next();
    const [operand] = first.done === true ? [] : first.value.operands;
    if (operand?.kind === 'name') {
      operand.bytes.fill(0x5a);
    }
    const second = reader.next();
    expect([operand, second.done === true ? undefined : second.value.operands]).toStrictEqual([name('Z'), [name('A')]]);
  });

  describe('maxOperations', () => {
    it('reads maxOperations operations and returns the operands after them', () => {
      expect(publicRead('q 1 w Q 2', { maxOperations: 3 })).toStrictEqual({
        read: [...bare('q'), { operator: 'w', operands: [integer(1)], stream: 0, offset: 4 }, { operator: 'Q', operands: [], stream: 0, offset: 6 }],
        returned: [integer(2)],
      });
    });

    it('throws for the operation past maxOperations before yielding it', () => {
      expect(publicRead('q 1 w Q 2', { maxOperations: 2 })).toStrictEqual({
        read: [...bare('q'), { operator: 'w', operands: [integer(1)], stream: 0, offset: 4 }],
        thrown: 'ResourceLimitError max-operations',
      });
    });

    it('counts a BI that the content ends before ID', () => {
      expect([publicRead('q BI /W 1', { maxOperations: 2 }), publicRead('q BI /W 1', { maxOperations: 1 })]).toStrictEqual([
        { read: bare('q BI'), returned: [name('W'), integer(1)] },
        { read: bare('q'), thrown: 'ResourceLimitError max-operations' },
      ]);
    });

    it('reads content without operators under a maxOperations of 0 and refuses its first operator', () => {
      expect([publicRead('% q\n1', { maxOperations: 0 }), publicRead('q', { maxOperations: 0 })]).toStrictEqual([
        { read: [], returned: [integer(1)] },
        { read: [], thrown: 'ResourceLimitError max-operations' },
      ]);
    });
  });

  describe('maxNesting', () => {
    it('reads arrays nested 256 deep by default and refuses 257', () => {
      expect([operators(publicRead(nested(256))), publicRead(nested(257))]).toStrictEqual([['TJ'], { read: [], thrown: 'ResourceLimitError max-nesting' }]);
    });

    it('reads a dictionary nested maxNesting deep and refuses one more level', () => {
      expect([operators(publicRead(dictionaries(3), { maxNesting: 3 })), publicRead(dictionaries(4), { maxNesting: 3 })]).toStrictEqual([
        ['BDC'],
        { read: [], thrown: 'ResourceLimitError max-nesting' },
      ]);
    });

    it('reads arrays nested to the operand value limit under a raised maxNesting, in one stream or continued into the next', () => {
      expect([
        levels(publicRead(nested(16_384), { maxNesting: 16_384 })),
        levels(publicRead([`q ${'['.repeat(9000)}`, `${'['.repeat(7384)}${']'.repeat(16_384)} TJ`], { maxNesting: 16_384 })),
      ]).toStrictEqual([
        [['TJ', 16_384]],
        [
          ['q', 0],
          ['TJ', 16_384],
        ],
      ]);
    });

    it('refuses an operand one level past a raised maxNesting, and one value past the operand value limit', () => {
      expect([publicRead(nested(16_384), { maxNesting: 16_383 }), publicRead(nested(16_385), { maxNesting: 100_000 })]).toStrictEqual([
        { read: [], thrown: 'ResourceLimitError max-nesting' },
        { read: [], thrown: 'ResourceLimitError object-values' },
      ]);
    });

    it('reads flat operands under a maxNesting of 0 and refuses an array', () => {
      expect([operators(publicRead('1 w', { maxNesting: 0 })), publicRead('q [] 0 d', { maxNesting: 0 })]).toStrictEqual([
        ['w'],
        { read: bare('q'), thrown: 'ResourceLimitError max-nesting' },
      ]);
    });
  });

  it.each([
    ['an unterminated literal string', 'q (a', 'ParseError undefined at 2'],
    ['a hexadecimal string with a character that is not a digit', 'q <4G>', 'ParseError undefined at 4'],
    ['the keyword R inside an array', 'q [1 R]', 'ParseError undefined at 5'],
    ['a closing parenthesis inside a dictionary', 'q <</K )>>', 'ParseError undefined at 7'],
    ['a dictionary key that is not a name', 'q <<1 2>>', 'ParseError undefined at 4'],
    ['more than 16,384 operands before an operator', `q ${'0 '.repeat(16_385)}n`, 'ResourceLimitError content-operands'],
    ['an array of more than 16,384 values', `q [${'0 '.repeat(16_384)}] TJ`, 'ResourceLimitError object-values'],
    ['a name of more than 65,536 bytes', `q /${'a'.repeat(65_536)} gs`, 'ResourceLimitError max-token-bytes'],
  ])('throws for %s after the operations before it', (_, content, error) => {
    expect(publicRead(content)).toStrictEqual({ read: bare('q'), thrown: error });
  });

  it('reads a name of 65,536 source bytes, the slash included', () => {
    expect(operators(publicRead(`/${'a'.repeat(65_535)} gs`))).toStrictEqual(['gs']);
  });

  it('reads nothing past where the caller stops', () => {
    const content = latin1Bytes('q Q (unterminated');
    const read: Array<string> = [];
    for (const operation of readContentOperations(content, { maxOperations: 1 })) {
      read.push(operation.operator);
      break;
    }
    expect([read, publicRead('q Q (unterminated')]).toStrictEqual([['q'], { read: bare('q Q'), thrown: 'ParseError undefined at 4' }]);
  });

  it('yields the first operation before reading the rest of the content', () => {
    const reader = readContentOperations(latin1Bytes(`q ${'0 0 m '.repeat(100_000)}(unterminated`));
    expect(reader.next()).toStrictEqual({ done: false, value: { operator: 'q', operands: [], stream: 0, offset: 0 } });
    reader.return([]);
  });

  describe('options', () => {
    it.each([
      ['a negative maxNesting', { maxNesting: -1 }],
      ['a fractional maxNesting', { maxNesting: 1.5 }],
      ['a negative maxOperations', { maxOperations: -1 }],
      ['a fractional maxOperations', { maxOperations: 1.5 }],
      ['a maxNesting that is not a number', { maxNesting: '8' }],
      ['an infinite maxOperations', { maxOperations: Number.POSITIVE_INFINITY }],
      ['a maxOperations of NaN', { maxOperations: Number.NaN }],
      ['a maxOperations past the largest safe integer', { maxOperations: 2 ** 53 }],
      ['options that are null', null],
    ])('refuses %s when called', (_, options) => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(() => readContentOperations(latin1Bytes('q'), options)).toThrow(InvalidArgumentError);
    });

    it.each([
      ['a string', 'q'],
      ['an array holding something other than a Uint8Array', [latin1Bytes('q'), 'Q']],
    ])('refuses content that is %s when called', (_, content) => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(() => readContentOperations(content)).toThrow(InvalidArgumentError);
    });

    // As LoadOptions and InflateOptions read them, null takes the default.
    it('reads a maxNesting of null as 256 and a maxOperations of null as 10,000,000', () => {
      // @ts-expect-error -- a caller without type checking can pass null.
      const nullNesting = (depth: number): Outcome => publicRead(nested(depth), { maxNesting: null });
      // @ts-expect-error -- a caller without type checking can pass null.
      const nullOperations = publicRead('q 1 w Q 2', { maxOperations: null });
      expect([operators(nullNesting(256)), nullNesting(257), nullOperations]).toStrictEqual([
        ['TJ'],
        { read: [], thrown: 'ResourceLimitError max-nesting' },
        publicRead('q 1 w Q 2'),
      ]);
    });

    it('accepts the largest safe integer as maxOperations', () => {
      expect(operators(publicRead('q Q', { maxOperations: Number.MAX_SAFE_INTEGER }))).toStrictEqual(['q', 'Q']);
    });
  });

  describe('content from an iterable', () => {
    it('reads an operation divided between streams as one operation, with one operand stack across them', () => {
      const log: Array<string> = [];
      expect([outcome(readContentOperations(supplier(['BT [(Hel) -20 ', '(lo)] TJ ET'], log))), log]).toStrictEqual([
        {
          read: [
            { operator: 'BT', operands: [], stream: 0, offset: 0 },
            { operator: 'TJ', operands: [{ kind: 'array', items: [literal('Hel'), integer(-20), literal('lo')] }], stream: 1, offset: 6 },
            { operator: 'ET', operands: [], stream: 1, offset: 9 },
          ],
          returned: [],
        },
        ['pull 0', 'pull 1', 'end', 'closed'],
      ]);
    });

    it('pulls a stream only once the reader needs it, and none after the caller stops', () => {
      const log: Array<string> = [];
      const reader = readContentOperations(supplier(['q 1 w', ' Q', '(unterminated'], log));
      const before = [...log];
      const first = reader.next();
      const afterFirst = [...log];
      const second = reader.next();
      const afterSecond = [...log];
      reader.return([]);
      expect([before, first.value, afterFirst, second.value, afterSecond, log]).toStrictEqual([
        [],
        { operator: 'q', operands: [], stream: 0, offset: 0 },
        ['pull 0'],
        { operator: 'w', operands: [integer(1)], stream: 0, offset: 4 },
        ['pull 0'],
        ['pull 0', 'closed'],
      ]);
    });

    it('pulls nothing when the caller stops before the first operation', () => {
      const log: Array<string> = [];
      readContentOperations(supplier(['q', 'Q'], log)).return([]);
      expect(log).toStrictEqual([]);
    });

    it('closes the supplier when reading throws', () => {
      const parse: Array<string> = [];
      const operationsLimit: Array<string> = [];
      expect([
        outcome(readContentOperations(supplier(['q', '(unterminated', 'Q'], parse))),
        parse,
        outcome(readContentOperations(supplier(['q', 'Q', 'q'], operationsLimit), { maxOperations: 1 })),
        operationsLimit,
      ]).toStrictEqual([
        { read: bare('q'), thrown: 'ParseError undefined at 0' },
        ['pull 0', 'pull 1', 'closed'],
        { read: bare('q'), thrown: 'ResourceLimitError max-operations' },
        ['pull 0', 'pull 1', 'closed'],
      ]);
    });

    it('lets an error thrown by the supplier through without closing it', () => {
      const failure = new Error('supplier failed');
      let closed = false;
      const streams: Iterable<Uint8Array> = {
        [Symbol.iterator]: () => ({
          next: (): IteratorResult<Uint8Array> => {
            throw failure;
          },
          return: (): IteratorResult<Uint8Array> => {
            closed = true;
            return { done: true, value: undefined };
          },
        }),
      };
      let thrown: unknown;
      try {
        readContentOperations(streams).next();
      } catch (error: unknown) {
        thrown = error;
      }
      expect([thrown, closed]).toStrictEqual([failure, false]);
    });

    it('counts pending operands across pulled streams, reading 16,384 and refusing 16,385', () => {
      expect([
        operators(outcome(readContentOperations(supplier(['0 '.repeat(8192), `${'0 '.repeat(8192)}n`], []), { maxOperations: 1 }))),
        outcome(readContentOperations(supplier(['0 '.repeat(8192), `${'0 '.repeat(8193)}n`], []))),
      ]).toStrictEqual([['n'], { read: [], thrown: 'ResourceLimitError content-operands' }]);
    });

    it('refuses an array still open after the last pulled stream as it refuses the same streams in an array', () => {
      expect([
        pulledRead(['q [', '0 '.repeat(16_382)]),
        pulledRead(['q [', '0 '.repeat(16_383)]),
        pulledRead(['q [1', '2']),
        pulledRead(['q [ (a', ')']),
      ]).toStrictEqual([
        publicRead(['q [', '0 '.repeat(16_382)]),
        publicRead(['q [', '0 '.repeat(16_383)]),
        publicRead(['q [1', '2']),
        publicRead(['q [ (a', ')']),
      ]);
    });

    it('reports a BI still waiting for ID after the last pulled stream and returns the operands after it', () => {
      expect(pulledRead(['q BI', '/W 1'])).toStrictEqual({
        read: [...bare('q'), { operator: 'BI', operands: [], stream: 0, offset: 2 }],
        returned: [name('W'), integer(1)],
      });
    });

    it('reads an iterable that supplies no stream as empty content', () => {
      expect(pulledRead([])).toStrictEqual({ read: [], returned: [] });
    });

    it('refuses a stream that is not stream bytes when it is pulled, after the operations before it, and closes the supplier', () => {
      const log: Array<string> = [];
      const streams = function* (): Generator {
        try {
          yield latin1Bytes('q');
          yield 'Q';
        } finally {
          log.push('closed');
        }
      };
      // @ts-expect-error -- a caller without type checking can supply any value.
      const reader = readContentOperations(streams());
      const first = reader.next();
      const logBefore = [...log];
      let failure: unknown;
      try {
        reader.next();
      } catch (error: unknown) {
        failure = error;
      }
      expect([first.value, logBefore, failure instanceof InvalidArgumentError, log]).toStrictEqual([
        { operator: 'q', operands: [], stream: 0, offset: 0 },
        [],
        true,
        ['closed'],
      ]);
    });

    it('copies a pulled stream whose memory is a resizable ArrayBuffer when it is pulled', () => {
      const buffer = new ArrayBuffer(4, { maxByteLength: 8 });
      const second = new Uint8Array(buffer);
      second.set(latin1Bytes('Q w '));
      const streams = function* (): Generator<Uint8Array> {
        yield latin1Bytes('q ');
        yield second;
      };
      const reader = readContentOperations(streams());
      const read = [reader.next().value, reader.next().value];
      second.fill(0x20);
      expect([read, operators(outcome(reader))]).toMatchObject([[{ operator: 'q' }, { operator: 'Q' }], ['w']]);
    });

    it('refuses content that is neither stream bytes nor iterable when it is called', () => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(() => readContentOperations({ byteLength: 1 })).toThrow(InvalidArgumentError);
    });

    it.each([
      ['an empty Uint8ClampedArray', new Uint8ClampedArray(0)],
      ['a Uint8ClampedArray', new Uint8ClampedArray([0x71])],
      ['an empty Int8Array', new Int8Array(0)],
    ])('refuses %s, a view that is not a Uint8Array, when it is called', (_, content) => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(() => readContentOperations(content)).toThrow(InvalidArgumentError);
    });

    it.each([
      ['an unterminated literal string', ['q', ' (a']],
      ['a hexadecimal string with a character that is not a digit', ['q <4', 'G>']],
      ['the keyword R inside an array', ['q [1', ' R]']],
      ['a closing parenthesis inside a dictionary', ['q <</K', ' )>>']],
      ['a dictionary key that is not a name', ['q <<', '1 2>>']],
      ['an array of more than 16,384 values', ['q [', `${'0 '.repeat(16_384)}] TJ`]],
      ['an array nested past maxNesting', ['q [[', '[]]] TJ']],
      ['an unterminated literal string ending the only stream', ['q (a']],
      ['an array that the only stream ends after 16,382 values, the array included', [`q [${'0 '.repeat(16_382)}`]],
      ['an array that the only stream ends after 16,383 values, the array included', [`q [${'0 '.repeat(16_383)}`]],
    ])('throws for %s as it throws for the same streams in an array', (_, content) => {
      expect(pulledRead(content, { maxNesting: 2 })).toStrictEqual(publicRead(content, { maxNesting: 2 }));
    });
  });
});

// Yields each stream as the reader pulls it, recording each pull, the end of the streams and the reader's closing of the supplier.
const supplier = function* (streams: ReadonlyArray<string>, log: Array<string>): Generator<Uint8Array> {
  try {
    for (const [index, stream] of streams.entries()) {
      log.push(`pull ${String(index)}`);
      yield latin1Bytes(stream);
    }
    log.push('end');
  } finally {
    log.push('closed');
  }
};

const pulledRead = (content: ReadonlyArray<string>, options?: ReadContentOptions): Outcome => outcome(readContentOperations(supplier(content, []), options));

// A view of `bytes` that counts the bytes read through it by index.
const counted = (bytes: Uint8Array, count: { reads: number }): Uint8Array => {
  return new Proxy(bytes, {
    get: (target, key) => {
      if (typeof key === 'string' && /^\d+$/u.test(key)) {
        count.reads++;
        return target[Number(key)];
      }
      if (key === 'subarray' || key === 'slice') {
        return key === 'subarray' ? target.subarray.bind(target) : target.slice.bind(target);
      }
      return key === 'length' || key === 'byteLength' ? target.length : undefined;
    },
  });
};

const padded = (value: number): string => String(value).padStart(7, '0');

// Images whose measured length lands in one shared run of white space that EI does not follow, each one earlier in the run than the one before.
const measuredUnit = (length: number): string => `BI /W ${padded(length)} /H 1 /BPC 8 /CS /G ID x\nEI\n`;

const sharedRun = (images: number): string => {
  const size = measuredUnit(0).length;
  const dataStart = measuredUnit(0).indexOf('ID') + 3;
  return `${Array.from({ length: images }, (_, index) => measuredUnit(images * size + images - index - index * size - dataStart)).join('')}${' '.repeat(images * 40)}Z`;
};

// DCT images whose COM segments skip from each one to the next, so that every walk would otherwise follow the rest of the chain.
const comChain = (images: number): string => {
  const head = 'BI /F /DCT ID ';
  const tail = 'x\nEI\n';
  return `${`${head}\u00FF\u00D8\u00FF\u00FE\u0000${String.fromCodePoint(2 + tail.length + head.length + 2)}${tail}`.repeat(images)}Q`;
};

// DCT images whose SOS headers skip into one long run of scan data, each one earlier in it than the one before.
const sharedScan = (images: number): string => {
  const head = 'BI /F /DCT ID ';
  const size = head.length + 10;
  const unit = (index: number): string => {
    const length = images * size + images - index - (index * size + head.length + 2) - 2;
    return `${head}\u00FF\u00D8\u00FF\u00DA${String.fromCodePoint(length >> 8, length & 255)}\nEI\n`;
  };
  return `${Array.from({ length: images }, (_, index) => unit(index)).join('')}${' '.repeat(images * 20)}\u00FF\u00D9 Z`;
};

describe('work on hostile inline images', () => {
  // Each image ends at the EI after its x, as the scan for EI finds it; the content ends with one more operator.
  it.each([
    ['measured lengths that land in one run of white space', sharedRun, ['Z']],
    ['JPEG walks that follow one chain of COM segments', comChain, ['Q']],
    ['JPEG walks that scan one run of entropy-coded data', sharedScan, ['\u00FF\u00D9', 'Z']],
  ])('reads each byte a bounded number of times for %s, at 250 images and at 1,000', (_, make, after) => {
    const perByte = [250, 1000].map(images => {
      const bytes = latin1Bytes(make(images));
      const count = { reads: 0 };
      const middle = Math.floor(bytes.length / 2);
      const spans = [counted(bytes.subarray(0, middle), count), counted(bytes.subarray(middle), count)];
      const read = [...readContent({ byteLength: bytes.length, spans }, 256)].map(({ operator }) => operator);
      expect(read).toStrictEqual([...Array.from({ length: images }, () => 'BI'), ...after]);
      return count.reads / bytes.length;
    });
    expect(perByte.map(value => value <= 4)).toStrictEqual([true, true]);
  });
});

describe('readers of the same content', () => {
  const interpretPage = inOperationOf(interpretPageRaw);

  // The operators each reader sees: the public generator's, whether appendContent accepts the bytes, which it refuses for a Do, and how many operations the interpreter counts.
  const seen = (content: string): readonly [Array<string>, string, number] => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '' }] }));
    let appended = 'accepted';
    try {
      document.page(0).appendContent(latin1Bytes(content));
    } catch (error: unknown) {
      if (!(error instanceof ValidationError)) {
        throw error;
      }
      appended = `ValidationError ${String(error.reason)}`;
    }
    return [operators(publicRead(content)), appended, interpretPage(textPdf({ pages: [{ content }] }), 0).operations];
  };

  // Each hides a Do from a reader that ends inline image data, a string or a comment where these readers do not.
  it.each([
    ['unfiltered inline image samples', 'BI /W 4 /H 1 /BPC 8 /CS /G ID x Do EI'],
    ['DCT inline image data with EI in a COM segment', dctImage(jpeg(' EI Do '))],
    ['a string', String.raw`(\) Do) Tj`],
    ['a comment', '% Do\n0 w'],
  ])('reads %s alike', (_, hidden) => {
    const content = `q ${hidden} Q`;
    const read = operators(publicRead(content));
    expect(read.includes('Do')).toBe(false);
    expect(seen(content)).toStrictEqual([read, 'accepted', read.length]);
  });

  it('sees a Do outside them', () => {
    expect(seen('q /Im1 Do Q')).toStrictEqual([['q', 'Do', 'Q'], 'ValidationError raw-content-unchecked', 3]);
  });
});

// ISO 32000-1:2008, Annex A, Table A.1, without the BI, ID and EI of an inline image, which come as whole images or alone as malformed content.
const ANNEX_A_OPERATORS =
  'b B b* B* BDC BMC BT BX c cm CS cs d d0 d1 Do DP EMC ET EX f F f* G g gs h i j J K k l m M MP n q Q re RG rg ri s S SC sc SCN scn sh T* Tc Td TD Tf Tj TJ TL Tm Tr Ts Tw Tz v w W W* y \' "'.split(
    ' ',
  );
// A value with the text that writes it.
interface Written {
  readonly text: string;
  readonly value: PdfDirectObject;
}

const written = (text: string, value: PdfDirectObject): Written => ({ text, value });
const stringValue = (text: string, encoding: 'literal' | 'hex'): PdfDirectObject => ({ kind: 'string', bytes: latin1Bytes(text), encoding });

const SCALARS: ReadonlyArray<Written> = [
  written('0', { kind: 'integer', value: 0 }),
  written('-12', { kind: 'integer', value: -12 }),
  written('+7', { kind: 'integer', value: 7 }),
  written('1.5', { kind: 'real', value: 1.5 }),
  written('-.5', { kind: 'real', value: -0.5 }),
  written('4.', { kind: 'real', value: 4 }),
  written('/A', { kind: 'name', bytes: latin1Bytes('A') }),
  written('/#41b', { kind: 'name', bytes: latin1Bytes('Ab') }),
  written('/', { kind: 'name', bytes: latin1Bytes('') }),
  written(String.raw`(a\)b)`, stringValue('a)b', 'literal')),
  written('(nested (pair))', stringValue('nested (pair)', 'literal')),
  written(String.raw`(\101\n)`, stringValue('A\n', 'literal')),
  written('<41 42>', stringValue('AB', 'hex')),
  written('<>', stringValue('', 'hex')),
  written('<4>', stringValue('@', 'hex')),
  written('true', { kind: 'boolean', value: true }),
  written('false', { kind: 'boolean', value: false }),
  written('null', { kind: 'null' }),
  written('3 0 R', { kind: 'reference', objectNumber: 3, generation: 0 }),
  written('1..2', { kind: 'invalid', bytes: latin1Bytes('1..2'), reason: 'malformed-number' }),
];

const { value: anyValue } = fc.letrec<{ value: Written }>(tie => ({
  value: fc.oneof(
    { depthSize: 'small', maxDepth: 3 },
    fc.constantFrom(...SCALARS),
    fc
      .array(tie('value'), { maxLength: 3 })
      .map(items => written(`[${items.map(item => item.text).join(' ')}]`, { kind: 'array', items: items.map(item => item.value) })),
    fc.uniqueArray(fc.tuple(fc.constantFrom('K', 'L', 'M'), tie('value')), { selector: ([key]) => key, maxLength: 3 }).map(entries =>
      written(`<<${entries.map(([key, entry]) => `/${key} ${entry.text}`).join(' ')}>>`, {
        kind: 'dictionary',
        entries: new PdfDictionaryEntries(entries.map(([key, entry]) => [latin1Bytes(key), entry.value])),
      }),
    ),
  ),
}));

// An operand as it is written and as it reads: a value, or a closing delimiter or brace with nothing open.
interface WrittenOperand {
  readonly text: string;
  readonly value: ContentOperand;
}

const operand = fc.oneof(
  { weight: 6, arbitrary: anyValue.map((entry): WrittenOperand => entry) },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom(']', '>>', ')', '{', '}')
      .map((text): WrittenOperand => ({ text, value: { kind: 'stray-delimiter', bytes: latin1Bytes(text) } })),
  },
);

// An inline image as it is written, the parameters and data it reads as, and the white space between its data and EI.
interface WrittenImage {
  readonly parameters: string;
  readonly values: ReadonlyArray<PdfDirectObject>;
  readonly data: string;
  readonly before: string;
}

const grayParameters = (width: number): ReadonlyArray<PdfDirectObject> => [
  ...['W', width, 'H', 1, 'BPC', 8].map((entry): PdfDirectObject => (typeof entry === 'number' ? { kind: 'integer', value: entry } : pdfName(entry))),
  pdfName('CS'),
  pdfName('G'),
];

// SOI, a COM segment holding EI between white space, SOS, scan data and EOI (ITU-T T.81 (1992), B.1.1.4).
const DCT_DATA = `ÿØÿþ\u0000\u0006 EI ÿÚ\u0000\u0008\u0001\u0001\u0000\u0000?\u0000abcÿÙ`;

const image = fc.oneof(
  // Unfiltered data is measured, so the EI in its samples and the white space before EI, however long, do not end it early.
  fc.integer({ min: 1, max: 4 }).chain(width =>
    fc
      .tuple(
        fc.array(fc.constantFrom('E', 'I', ' ', '\n', 'A', 'ÿ'), { minLength: width, maxLength: width }),
        fc.array(fc.constantFrom(' ', '\n', '\r', '\t', '\f', '\u0000'), { minLength: 1, maxLength: 80 }),
      )
      .map(([samples, space]): WrittenImage => ({
        parameters: `/W ${String(width)} /H 1 /BPC 8 /CS /G`,
        values: grayParameters(width),
        data: samples.join(''),
        before: space.join(''),
      })),
  ),
  // ISO 32000-1:2008, 8.9.7, Table 94 abbreviations and full names; hexadecimal digits never hold EI between white space.
  fc
    .tuple(
      fc.constantFrom('AHx', 'A85', 'LZW', 'Fl', 'RL', 'CCF', 'ASCIIHexDecode', 'FlateDecode'),
      fc.array(fc.constantFrom(...'0123456789ABCDEF'.split('')), { maxLength: 8 }),
    )
    .map(([filter, digits]): WrittenImage => ({
      parameters: `/W 1 /H 1 /BPC 8 /CS /G /F /${filter}`,
      values: [...grayParameters(1), pdfName('F'), pdfName(filter)],
      data: digits.join(''),
      before: ' ',
    })),
  fc.constantFrom('DCT', 'DCTDecode').map((filter): WrittenImage => ({
    parameters: `/W 1 /H 1 /BPC 8 /CS /G /F /${filter}`,
    values: [...grayParameters(1), pdfName('F'), pdfName(filter)],
    data: DCT_DATA,
    before: '\n',
  })),
);

const item = fc.oneof(
  { weight: 4, arbitrary: fc.tuple(fc.array(operand, { maxLength: 4 }), fc.constantFrom(...ANNEX_A_OPERATORS, 'foo', 'BX', 'EX')) },
  { weight: 1, arbitrary: fc.tuple(fc.array(operand, { maxLength: 2 }), image) },
);

// Separators start with white space, so that EI is followed by white space; a comment holds an operator and a delimiter that must not be read.
const layout = fc.array(fc.tuple(fc.constantFrom(' ', '\n', '\r\n', '\t', '\f', '\u0000', '  ', '\n% Do ] (\n'), fc.boolean()), {
  minLength: 1,
  maxLength: 64,
});

interface Place {
  readonly stream: number;
  readonly offset: number;
}

interface Expected {
  readonly streams: ReadonlyArray<string>;
  readonly outcome: Outcome;
}

// Writes the items and leftover operands as content, divided into streams between tokens, and the operations and return value they read as.
const assemble = (
  items: ReadonlyArray<readonly [ReadonlyArray<WrittenOperand>, string | WrittenImage]>,
  leftover: ReadonlyArray<WrittenOperand>,
  spacing: ReadonlyArray<readonly [string, boolean]>,
): Expected => {
  const streams: Array<string> = [];
  let current = '';
  let unit = 0;
  const put = (text: string): Place => {
    const [space, cut] = spacing[unit++ % spacing.length] ?? [' ', false];
    if (cut) {
      streams.push(current);
      current = '';
    }
    const place = { stream: streams.length, offset: current.length };
    current = `${current}${text}${space}`;
    return place;
  };
  const read: Array<ContentOperation> = [];
  for (const [operands, last] of items) {
    for (const { text } of operands) {
      put(text);
    }
    const values = operands.map(({ value }) => value);
    if (typeof last === 'string') {
      read.push({ operator: last, operands: values, ...put(last) });
    } else {
      const place = put(`BI ${last.parameters} ID ${last.data}${last.before}EI`);
      read.push({ operator: 'BI', operands: values, inlineImage: { parameters: last.values, data: latin1Bytes(last.data) }, ...place });
    }
  }
  for (const { text } of leftover) {
    put(text);
  }
  streams.push(current);
  return { streams, outcome: { read, returned: leftover.map(({ value }) => value) } };
};

const content = fc
  .tuple(fc.array(item, { maxLength: 20 }), fc.array(operand, { maxLength: 3 }), layout)
  .map(([items, leftover, spacing]) => assemble(items, leftover, spacing));

// Whole objects and operators, so that every boundary between two of them is a boundary between lexical tokens.
const OPERAND_UNITS = ['0', '-12', '1.5', '/A', '/Name#20x', '(a b)', '<41>', '[1 (x) /N]', '<</K 1/L[2]>>', 'true', 'null'];
const OPERATOR_UNITS = ['m', 'Tj', 're', 'q', 'foo', "'"];
// Operands as their lexical tokens, arrays and dictionaries included, so that a division can fall inside an array or dictionary.
const { operandTokens } = fc.letrec<{ operandTokens: ReadonlyArray<string> }>(tie => ({
  operandTokens: fc.oneof(
    { depthSize: 'small', maxDepth: 3 },
    fc.constantFrom('0', '-12', '1.5', '/A', '/Name#20x', '(a b)', '<41>', 'true', 'null').map(token => [token]),
    fc.array(tie('operandTokens'), { maxLength: 3 }).map(items => ['[', ...items.flat(), ']']),
    fc
      .array(fc.tuple(fc.constantFrom('/K', '/L'), tie('operandTokens')), { maxLength: 3 })
      .map(entries => ['<<', ...entries.flatMap(([key, value]) => [key, ...value]), '>>']),
  ),
}));
const tokens = fc
  .array(
    fc.oneof(
      operandTokens,
      fc.constantFrom(...OPERATOR_UNITS).map(operator => [operator]),
    ),
    { maxLength: 20 },
  )
  .map(units => units.flat());

const withoutPlaces = (
  read: ReadonlyArray<ContentOperation<MemoryStreamBytes>>,
): Array<Pick<ContentOperation<MemoryStreamBytes>, 'operator' | 'operands' | 'inlineImage'>> =>
  read.map(({ operator, operands, inlineImage }) => (inlineImage === undefined ? { operator, operands } : { operator, operands, inlineImage }));

describe('properties', () => {
  it('reads the same operations from content split into streams at any token boundaries', async () => {
    // ISO 32000-1:2008, 7.7.3.3, Table 30, Contents: "The division between streams may occur only at the boundaries between lexical tokens".
    await fc.assert(
      fc.property(tokens, fc.array(fc.boolean(), { maxLength: 60 }), (sequence, cuts) => {
        const streams: Array<Array<string>> = [[]];
        for (const [index, unit] of sequence.entries()) {
          if (cuts[index] === true) {
            streams.push([]);
          }
          streams.at(-1)?.push(unit);
        }
        const whole = [...readContent(latin1Bytes(sequence.join(' ')), 32)];
        const split = [
          ...readContent(
            streams.map(stream => latin1Bytes(stream.join(' '))),
            32,
          ),
        ];
        expect(withoutPlaces(split)).toStrictEqual(withoutPlaces(whole));
        expect(leftOver(streams.map(stream => stream.join(' ')))).toStrictEqual(leftOver(sequence.join(' ')));
      }),
    );
  });

  it('reads each operation again from its span alone', async () => {
    // An inline image follows an operator, an operand that BI then carries, or whatever unit comes before it.
    const image = fc
      .tuple(fc.constantFrom('q ', '0 ', ''), fc.integer({ min: 0, max: 255 }))
      .map(([before, sample]) => `${before}BI /W 1 /H 1 /BPC 8 /CS /G ID ${String.fromCodePoint(sample)} EI`);
    await fc.assert(
      fc.property(fc.array(fc.oneof(fc.constantFrom(...OPERAND_UNITS, ...OPERATOR_UNITS), image), { maxLength: 30 }), sequence => {
        const bytes = latin1Bytes(sequence.join(' '));
        for (const operation of readContentByteSpans(bytes, 32)) {
          const again = [...readContent(bytes.subarray(operation.start, operation.end), 32)];
          expect(withoutPlaces(again)).toStrictEqual(withoutPlaces([operation]));
        }
      }),
    );
  });
  it('yields the operations and returns the operands that generated content was written from', async () => {
    await fc.assert(
      fc.property(content, ({ streams, outcome: expected }) => {
        expect([outcome(readContentOperations(streams.map(text => latin1Bytes(text)))), pulledRead(streams)]).toStrictEqual([expected, expected]);
      }),
    );
  });

  it('reads content pulled from an iterable as it reads the same streams in an array, wherever the content ends', async () => {
    await fc.assert(
      fc.property(tokens, fc.array(fc.boolean(), { maxLength: 60 }), fc.nat(), (sequence, cuts, end) => {
        const streams: Array<Array<string>> = [[]];
        for (const [index, unit] of sequence.slice(0, end % (sequence.length + 1)).entries()) {
          if (cuts[index] === true) {
            streams.push([]);
          }
          streams.at(-1)?.push(unit);
        }
        const texts = streams.map(stream => stream.join(' '));
        const options = { maxNesting: 2 };
        expect(fullOutcome(readContentOperations(supplier(texts, []), options))).toStrictEqual(fullOutcome(readContentOperations(bytesOf(texts), options)));
      }),
    );
  });
});

// What a reader yields, and what it returns or the class, message, reason and offset of what it throws.
type FullOutcome =
  | { readonly read: Array<ContentOperation>; readonly returned: ReadonlyArray<ContentOperand> }
  | { readonly read: Array<ContentOperation>; readonly thrown: ReadonlyArray<string | number | undefined> };

const fullOutcome = (reader: Generator<ContentOperation, ReadonlyArray<ContentOperand>>): FullOutcome => {
  const read: Array<ContentOperation> = [];
  try {
    for (let step = reader.next(); ; step = reader.next()) {
      if (step.done === true) {
        return { read, returned: step.value };
      }
      read.push(step.value);
    }
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return { read, thrown: ['ParseError', error.message, error.reason, error.offset] };
    }
    if (error instanceof ResourceLimitError) {
      return { read, thrown: ['ResourceLimitError', error.message, error.reason] };
    }
    throw error;
  }
};

const contentResult = (data: StreamBytes | ReadonlyArray<StreamBytes>, options?: ReadContentOptions) =>
  streamOutcome(() => {
    const reader = readContentOperations(data, options);
    const operations: Array<ContentOperation> = [];
    for (let step = reader.next(); ; step = reader.next()) {
      if (step.done === true) {
        return { operations, rest: step.value };
      }
      operations.push(step.value);
    }
  });

const everyByte = (data: Uint8Array) => ({ byteLength: data.length, spans: Array.from(data, (_, i) => data.subarray(i, i + 1)) });

describe('content stream spans', () => {
  const tokens = String.raw`q /ABC#20def 5.25 /RelativeColorimetric ri /P << /N [true null -.2 [123 (nested (parentheses)\053) <af 2>] /bad#x /nul#00] >> BDC
BT /F1 12 Tf 0 3 Td (A\
B) Tj [(C) -15 <4445>] TJ ET 0 0 m 2 3 l 0 0 1 1 re W* n 1 0 0 rg 1 0 0 0 K S f* /X Do /S sh EMC BX ) { + 7 undocumented EX Q (rest)`;
  const source = latin1Bytes(`% q ignored\r\n${tokens}`);
  const filters = [
    ['no filter', 'BI /W 6 /H 1 /BPC 8 /CS /G ID a EI b\nEI'],
    ['ASCIIHexDecode', 'BI /F /AHx ID 41 42> EI'],
    ['ASCII85Decode', 'BI /F /A85 ID 5sb~> EI'],
    ['FlateDecode', 'BI /F /Fl ID \u0078\u0001\u0073\u0004\u0000\u0000\u0042\u0000\u0042 EI'],
    ['LZWDecode', 'BI /F /LZW ID \u0080\u0010\u0060\u0020 EI'],
    ['RunLengthDecode', 'BI /F /RL ID \u0000a\u0080 EI'],
    ['CCITTFaxDecode', 'BI /F /CCF ID \u0000\u0010\u0001 EI'],
    ['DCTDecode', dctImage(jpeg('fake EI inside'))],
  ] as const;

  it('keeps all tokens, operands and offsets the same at every cut', () => {
    const expected = contentResult(source);
    for (const split of [...atEveryCut(source), everyByte(source)]) {
      expect(contentResult(split)).toStrictEqual(expected);
    }
  });

  it.each(filters)('ends a %s inline image identically at every cut', (_, image) => {
    const data = latin1Bytes(`q ${image}\r\n0 0 m Q`);
    const expected = contentResult(data);
    for (const split of [...atEveryCut(data), everyByte(data)]) {
      expect(contentResult(split)).toStrictEqual(expected);
    }
  });

  it('keeps lexical boundaries between streams while continuing operands', () => {
    const data = [latin1Bytes('[12 (a) % keep this as a comment'), latin1Bytes('34 /Key#20Name] TJ')];
    expect(contentResult(data.map(everyByte))).toStrictEqual(contentResult(data));
  });

  it.each(['(broken', '<9za> Tj', '[/A 22 >>', '<< /K 12 /X >> Tj'])('preserves the parse error and offset in %s', content => {
    const data = latin1Bytes(content);
    const expected = contentResult(data);
    expect(expected).toHaveProperty('type', ParseError);
    for (const split of [...atEveryCut(data), everyByte(data)]) {
      expect(contentResult(split)).toStrictEqual(expected);
    }
  });

  it('enforces the operations, nesting and token limits at their boundaries', () => {
    for (const [allowed, excess, options, reason] of [
      ['q Q', 'q Q q', { maxOperations: 2 }, 'max-operations'],
      [nested(2), nested(3), { maxNesting: 2 }, 'max-nesting'],
      [`/${'A'.repeat(65_535)} Do`, `/${'A'.repeat(65_536)} Do`, {}, 'max-token-bytes'],
    ] as const) {
      const valid = latin1Bytes(allowed);
      const optionsAtLimit = contentResult(valid, options);
      expect(optionsAtLimit).toHaveProperty('value');
      expect(contentResult(everyByte(valid), options)).toStrictEqual(optionsAtLimit);
      expect(contentResult(everyByte(latin1Bytes(excess)), options)).toStrictEqual({ type: ResourceLimitError, reason });
    }
  });

  describe('properties', () => {
    it('keeps a long literal string and the operators around it at arbitrary cuts', async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 500, max: 1600 }), cutPositions, (size, cuts) => {
          const data = latin1Bytes(`[(${'(a)\\053\r\n'.repeat(size)}) 12 <ff01>] TJ Q`);
          expect(contentResult(atCuts(data, cuts))).toStrictEqual(contentResult(data));
        }),
      );
    });
  });
});

it('reads the bytes of a Uint8Array subclass with a spans getter', () => {
  class Content extends Uint8Array {
    override get byteLength(): number {
      return super.byteLength;
    }

    get spans(): ReadonlyArray<Uint8Array> {
      return [latin1Bytes('Q'), latin1Bytes(' ')];
    }
  }
  expect([...readContentOperations(new Content(latin1Bytes('q ')))]).toStrictEqual([{ operator: 'q', operands: [], stream: 0, offset: 0 }]);
});

it('continues an array operand from a byte array with a spans property into the next stream', () => {
  const first = Object.assign(latin1Bytes('[1 '), { spans: [latin1Bytes('[8 ')] });
  expect([...readContentOperations([first, latin1Bytes('2] TJ')])]).toStrictEqual([
    {
      operator: 'TJ',
      operands: [
        {
          kind: 'array',
          items: [
            { kind: 'integer', value: 1 },
            { kind: 'integer', value: 2 },
          ],
        },
      ],
      stream: 1,
      offset: 3,
    },
  ]);
});

const trailingHole: Array<StreamBytes> = [latin1Bytes('q ')];
trailingHole.length = 2;
const leadingHole: Array<StreamBytes> = [];
leadingHole[1] = latin1Bytes('q ');

it.each([
  ['a trailing hole', trailingHole],
  ['a leading hole', leadingHole],
  ['a non-stream item', [latin1Bytes('q '), 17]],
  ['an invalid segmented item', [latin1Bytes('q '), { byteLength: 3, spans: [Uint8Array.of(0x71), Uint8Array.of(0x20)] }]],
])('rejects %s when called, before yielding any operation', (_, input) => {
  const args: [Parameters<typeof readContentOperations>[0]] = [[]];
  Reflect.set(args, 0, input);
  const read = () => readContentOperations(...args);
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: undefined }));
});

it('keeps an EI that neither white space precedes nor content follows inside inline image data across cuts', () => {
  const bytes = latin1Bytes('q BI /F /Fl ID abEI \u0001d EI Q');
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect([...readContentOperations(input)]).toStrictEqual([
      { operator: 'q', operands: [], stream: 0, offset: 0 },
      { operator: 'BI', operands: [], stream: 0, offset: 2, inlineImage: { parameters: [pdfName('F'), pdfName('Fl')], data: latin1Bytes('abEI \u0001d') } },
      { operator: 'Q', operands: [], stream: 0, offset: 26 },
    ]);
  }
});
