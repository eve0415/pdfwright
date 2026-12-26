import type { LoadOptions, LoadedDocument } from '../document/loadDocument.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { DocumentComparison, PdfDifference } from './pdfDifference.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { hexText } from '../bytes/hexText.ts';
import { MAX_CONTENT_OPERANDS, readContentOperations } from '../content/contentOperations.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { sameStreamBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { compareDocuments } from './compareDocuments.ts';
import { contentOperationIterator } from './contentTokens.ts';

vi.mock(import('../object/streamBytes.ts'), { spy: true });

const unlimited = (): WorkBudget => processedBytesBudget(Number.MAX_SAFE_INTEGER);

// The text of each operation of a content stream.
const contentOperations = (data: Uint8Array, meter = unlimited()): Array<string> =>
  Array.from(contentOperationIterator({ bytes: data }, 32, meter), ({ operands, operator }) => (operator === undefined ? operands : `${operands} ${operator}`));

const page = (entries: string, objects: ReadonlyArray<TestObject>, options: LoadOptions = {}): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]/Resources<<>>>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R${entries}>>` },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

const document = (contents: string, streams: ReadonlyArray<TestObject>): LoadedDocument => page(`/Contents ${contents}`, streams);

const stream = (data: string, options: LoadOptions = {}): LoadedDocument => page('/Contents 4 0 R', [{ number: 4, body: streamBody('', data) }], options);

const content = (comparison: DocumentComparison): ReadonlyArray<PdfDifference> => comparison.differences;

const compareStreams = (a: string, b: string): ReadonlyArray<PdfDifference> => content(compareDocuments(stream(a), stream(b)));

const single = document('4 0 R', [{ number: 4, body: streamBody('', '0 0 m 10 10 l S 0.50 g') }]);

const filtered = (filter: string): ReturnType<typeof document> =>
  document('4 0 R', [
    { number: 4, body: streamBody('/Filter 6 0 R', '302030206D>') },
    { number: 6, body: filter },
  ]);

// A Contents array that names one 15-byte stream three times, so that the joined content is 45 bytes.
const repeated = (maxDecodedBytes: number): LoadedDocument =>
  page('/Contents[4 0 R 4 0 R 4 0 R]', [{ number: 4, body: streamBody('', '0 0 m 10 10 l S') }], { maxDecodedBytes });

// Filter parameters reached through a chain of references, each object an array naming the next.
const chained = (references: number): LoadedDocument => {
  const links = Array.from({ length: references - 1 }, (_, index): TestObject => ({ number: 10 + index, body: `[${String(11 + index)} 0 R]` }));
  return page('/Contents 4 0 R', [{ number: 4, body: streamBody('/DecodeParms 10 0 R', '0 0 m') }, ...links, { number: 9 + references, body: '1' }]);
};

// Two objects whose values are references to each other.
const loop: ReadonlyArray<TestObject> = [
  { number: 5, body: '6 0 R' },
  { number: 6, body: '5 0 R' },
];

const encoded = (dictionary: string, data: string, objects: ReadonlyArray<TestObject> = []): LoadedDocument =>
  document('4 0 R', [{ number: 4, body: streamBody(dictionary, data) }, ...objects]);

// The differences, with the reason of each undecodable one left out.
const where = (comparison: DocumentComparison): ReadonlyArray<unknown> =>
  comparison.differences.map(difference =>
    difference.kind === 'undecodable' ? { kind: difference.kind, where: difference.where, document: difference.document } : difference,
  );

// How many times comparing two like pages, whose Contents name one stream `times` times, compares stored stream bytes.
const storedComparisons = (times: number): number => {
  const repeating = (): LoadedDocument => document(`[${'4 0 R '.repeat(times)}]`, [{ number: 4, body: streamBody('', 'q Q') }]);
  const [a, b] = [repeating(), repeating()];
  vi.mocked(sameStreamBytes).mockClear();
  expect(compareDocuments(a, b, { include: ['content'] })).toStrictEqual({ equal: true, differences: [] });
  return vi.mocked(sameStreamBytes).mock.calls.length;
};

// The bytes comparing the content of two documents charges, after checking that it finds no difference.
const chargedEqual = (a: LoadedDocument, b: LoadedDocument): number => {
  const limits = { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER };
  const [result, used] = withOperation([a, b], limits, () => [compareDocuments(a, b, { include: ['content'] }), currentMeter().used] as const);
  expect(result).toStrictEqual({ equal: true, differences: [] });
  return used;
};

// Two documents of eight like content streams of 2,000 bytes, the second's hex-encoded where `encoded`, whose Contents pair each stream of one with every stream of the other, or, of the same length, with one alone.
const PAIRED_BYTES = 2000;
const paired = (encoded: boolean, every: boolean): readonly [LoadedDocument, LoadedDocument] => {
  const data = 'q Q '.repeat(PAIRED_BYTES / 4);
  const digits = hexText(latin1Bytes(data));
  const numbers = Array.from({ length: 8 }, (_, at) => at + 1);
  const sharing = (inOrder: boolean, hex: boolean): LoadedDocument =>
    document(
      `[${numbers.flatMap(row => numbers.map(column => `1${String(inOrder ? column : row)} 0 R`)).join(' ')}]`,
      numbers.map(number => ({ number: 10 + number, body: hex ? streamBody('/Filter/ASCIIHexDecode', `${digits}>`) : streamBody('', data) })),
    );
  return [sharing(true, false), sharing(!every, encoded)];
};

// Three pages that share their first content stream and have a second of their own.
const sharingContent = (): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3/MediaBox[0 0 100 100]/Resources<<>>>>' },
          ...[3, 4, 5].map(number => ({ number, body: `<</Type/Page/Parent 2 0 R/Contents[6 0 R ${String(number + 4)} 0 R]>>` })),
          { number: 6, body: streamBody('', 'q Q') },
          ...[7, 8, 9].map(number => ({ number, body: streamBody('', `${String(number)} w`) })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

// A page whose content is one stream repeated.
const repeatedContent = (data: string, times: number): LoadedDocument =>
  page(`/Contents[${'4 0 R '.repeat(times)}]`, [{ number: 4, body: streamBody('', data) }], { maxProcessedBytes: 500_000 });

describe('page content comparison', () => {
  it('compares a stream with non-stream content without resolving unrelated stream entries', () => {
    const source = page(
      '/Contents 4 0 R',
      [
        { number: 4, body: streamBody('/Unused 9 0 R', 'q') },
        { number: 9, body: `[${'1 '.repeat(32)}]` },
      ],
      { maxObjectValues: 32 },
    );
    const empty = document('4 0 R', [{ number: 4, body: '7' }]);
    expect(compareDocuments(source, empty, { include: ['content'] })).toStrictEqual({
      equal: false,
      differences: [{ kind: 'undecodable', where: ['page', 0, 'Contents'], document: 'b', reason: 'not a stream' }],
    });
  });

  it('walks equal-length operation tails once when their prefixes differ', () => {
    const a = stream(`${'q '.repeat(1024)}Q`);
    const b = stream(`${'Q '.repeat(1024)}Q`);
    const limits = { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER };
    const [result, used] = withOperation([a, b], limits, () => [compareDocuments(a, b, { include: ['content'] }), currentMeter().used] as const);
    expect(result).toStrictEqual({
      equal: false,
      differences: [{ kind: 'page-content', page: 0, operationsA: 1025, operationsB: 1025, commonPrefix: 0, commonSuffix: 1 }],
    });
    // Decoding and lexing each stream once cost twice its bytes, plus the page and stream dictionaries.
    expect(used).toBeLessThanOrEqual(4 * 2049 + 2048);
  });

  it.each(['left', 'right'] as const)('checks the last byte before a stream division on the %s', side => {
    const split = document('[4 0 R 5 0 R]', [
      { number: 4, body: streamBody('', ' q') },
      { number: 5, body: streamBody('', 'Q') },
    ]);
    const joined = stream(' qQ');
    expect(side === 'left' ? compareDocuments(split, joined) : compareDocuments(joined, split)).toStrictEqual({
      equal: false,
      differences: [
        { kind: 'page-content', page: 0, operationsA: side === 'left' ? 2 : 1, operationsB: side === 'left' ? 1 : 2, commonPrefix: 0, commonSuffix: 0 },
      ],
    });
  });

  const strokeThenSave = document('[4 0 R 5 0 R]', [
    { number: 4, body: streamBody('', '0 0 m 1 1 l S') },
    { number: 5, body: streamBody('', 'q Q') },
  ]);

  it('distinguishes an operator ending a stream from merged operator bytes', () => {
    const merged = stream('0 0 m 1 1 l Sq Q');
    expect(content(compareDocuments(strokeThenSave, merged))).toStrictEqual([
      { kind: 'page-content', page: 0, operationsA: 5, operationsB: 4, commonPrefix: 2, commonSuffix: 1 },
    ]);
  });

  it('treats a stream boundary like white space between operators', () => {
    expect(content(compareDocuments(strokeThenSave, stream('0 0 m 1 1 l S q Q')))).toStrictEqual([]);
  });

  it('treats content split, compressed or spelled differently as equal', () => {
    const split = document('[4 0 R 5 0 R]', [
      { number: 4, body: streamBody('', '0 0 m 10 10 l ') },
      { number: 5, body: streamBody('', 'S .5 g') },
    ]);
    const deflated = latin1Text(deflateZlib(latin1Bytes('0 0 m\n10 10 l\nS\n0.5 g')));
    const compressed = document('4 0 R', [{ number: 4, body: streamBody('/Filter/FlateDecode', deflated) }]);
    expect([content(compareDocuments(single, split)), content(compareDocuments(single, compressed))]).toStrictEqual([[], []]);
  });

  it('ends a comment at a stream division before comparing operations', () => {
    const split = document('[4 0 R 5 0 R]', [
      { number: 4, body: streamBody('', '% comment ') },
      { number: 5, body: streamBody('', 'q') },
    ]);
    expect(compareDocuments(split, stream('% comment q'))).toStrictEqual({
      equal: false,
      differences: [{ kind: 'page-content', page: 0, operationsA: 1, operationsB: 0, commonPrefix: 0, commonSuffix: 0 }],
    });
  });

  it.each(['left', 'right'] as const)('takes a stream division inside a string into account on the %s', side => {
    const joined = stream('(abc def) Tj');
    const split = document('[4 0 R 5 0 R]', [
      { number: 4, body: streamBody('', '(abc ') },
      { number: 5, body: streamBody('', 'def) Tj') },
    ]);
    expect(side === 'left' ? compareDocuments(split, joined) : compareDocuments(joined, split)).toStrictEqual({
      equal: false,
      differences: [{ kind: 'page-content', page: 0, operationsA: 1, operationsB: 1, commonPrefix: 0, commonSuffix: 0 }],
    });
  });

  it('counts shared trailing operations from each side’s own offset', () => {
    const a = stream('q Q 0 0 m 1 1 l S Q');
    const b = stream('q   Q 0 0 m 7 7 l 8 8 l S Q');
    expect(compareDocuments(a, b)).toStrictEqual({
      equal: false,
      differences: [{ kind: 'page-content', page: 0, operationsA: 6, operationsB: 7, commonPrefix: 3, commonSuffix: 2 }],
    });
  });

  it('compares a stream division between inline image data and EI as the content reader does', () => {
    const image = 'BI /W 2 /H 1 /CS /G /BPC 8 ID ab';
    const layouts = [[image, 'EI Q'], [`${image}\nEI Q`], [image, 'EI', 'Q']];
    const pages = layouts.map(streams =>
      document(
        `[${streams.map((_, index) => `${String(index + 4)} 0 R`).join(' ')}]`,
        streams.map((data, index) => ({ number: index + 4, body: streamBody('', data) })),
      ),
    );
    const operations = layouts.map(streams =>
      Array.from(readContentOperations(streams.map(latin1Bytes)), ({ operator, operands, inlineImage }) => ({ operator, operands, inlineImage })),
    );
    expect(operations.map(sequence => sequence.map(operation => operation.operator))).toStrictEqual([
      ['BI', 'EI', 'Q'],
      ['BI', 'Q'],
      ['BI', 'EI', 'Q'],
    ]);
    expect(operations[1]).toStrictEqual(operations[0]?.filter(operation => operation.operator !== 'EI'));
    expect(operations[2]).toStrictEqual(operations[0]);
    expect(pages.map(left => pages.map(right => compareDocuments(left, right).equal))).toStrictEqual([
      [true, false, true],
      [false, true, false],
      [true, false, true],
    ]);
  });

  it('reports operation counts and the common prefix and suffix', () => {
    const appended = document('[4 0 R 5 0 R]', [
      { number: 4, body: streamBody('', '0 0 m 10 10 l S 0.50 g') },
      { number: 5, body: streamBody('', '/CS1 cs 1 scn 0 0 5 5 re f') },
    ]);
    const changed = document('4 0 R', [{ number: 4, body: streamBody('', '0 0 m 20 20 l S 0.5 g') }]);
    expect([content(compareDocuments(single, appended)), content(compareDocuments(single, changed))]).toStrictEqual([
      [{ kind: 'page-content', page: 0, operationsA: 4, operationsB: 8, commonPrefix: 4, commonSuffix: 0 }],
      [{ kind: 'page-content', page: 0, operationsA: 4, operationsB: 4, commonPrefix: 1, commonSuffix: 2 }],
    ]);
  });

  it('compares the filters content names indirectly by what they resolve to', () => {
    const [hex, plain] = [filtered('/ASCIIHexDecode'), filtered('null')];
    expect(content(compareDocuments(hex, plain))).toMatchObject([{ kind: 'page-content', page: 0 }]);
  });

  it('holds the joined content of a page under maxDecodedBytes', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents[4 0 R 4 0 R 4 0 R]>>' },
          { number: 4, body: streamBody('', '0 0 m 10 10 l S') },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const repeated = loadDocument(pdf, { maxDecodedBytes: 40 });
    expect(() => compareDocuments(single, repeated)).toThrow(ResourceLimitError);
    expect(() => compareDocuments(single, repeated)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('treats identical Contents values that are not streams as the same', () => {
    const dictionary = document('4 0 R', [{ number: 4, body: '<</Length 0/Filter[]>>' }]);
    const same = document('4 0 R', [{ number: 4, body: '<</Filter[]/Length 0>>' }]);
    const other = document('4 0 R', [{ number: 4, body: '<</Length 1>>' }]);
    expect([content(compareDocuments(dictionary, same)), content(compareDocuments(dictionary, other)).length]).toStrictEqual([[], 2]);
  });

  // ISO 32000-1:2008, 7.3.8.2, Table 5: each entry of a DecodeParms array belongs to the filter at the same position.
  it('decodes content whose filter parameters refer back to their array rather than passing it when the parameters swap places', () => {
    const hexDeflated = `${[...deflateZlib(latin1Bytes('0 0 m 1 1 l S'))].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;
    const parameters = (order: string): LoadedDocument =>
      document('4 0 R', [
        { number: 4, body: streamBody('/Filter[/ASCIIHexDecode/FlateDecode]/DecodeParms 10 0 R', hexDeflated) },
        { number: 10, body: `[${order}]` },
        { number: 11, body: '<</X 10 0 R>>' },
        { number: 12, body: '<</Predictor 2/Columns 3/X 10 0 R>>' },
      ]);
    expect([
      content(compareDocuments(parameters('11 0 R 12 0 R'), parameters('11 0 R 12 0 R'))),
      content(compareDocuments(parameters('11 0 R 12 0 R'), parameters('12 0 R 11 0 R'))),
    ]).toMatchObject([[], [{ kind: 'page-content', page: 0 }]]);
  });

  // A chain of references that comes back to where it started names no filter or parameter the decoder can apply, so content that names one is not taken to be the content that names none.
  describe('filters and parameters that lead into a cycle of references alone', () => {
    const hexDeflated = `${[...deflateZlib(latin1Bytes('0 0 m'))].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

    it.each([
      { name: 'its Filter', plain: '', looped: '/Filter 5 0 R', data: '0 0 m' },
      { name: 'its DecodeParms', plain: '/Filter/ASCIIHexDecode', looped: '/Filter/ASCIIHexDecode/DecodeParms 5 0 R', data: '302030206D>' },
      {
        name: 'an item of its DecodeParms',
        plain: '/Filter[/ASCIIHexDecode]/DecodeParms[null]',
        looped: '/Filter[/ASCIIHexDecode]/DecodeParms[5 0 R]',
        data: '302030206D>',
      },
      {
        name: 'a parameter of its filter',
        plain: '/Filter[/ASCIIHexDecode/FlateDecode]/DecodeParms[null<<>>]',
        looped: '/Filter[/ASCIIHexDecode/FlateDecode]/DecodeParms[null<</Predictor 5 0 R>>]',
        data: hexDeflated,
      },
    ])('reports content as undecodable, not as the same as content without it, when $name leads into one', ({ plain, looped, data }) => {
      const [without, within] = [encoded(plain, data), encoded(looped, data, loop)];
      expect([where(compareDocuments(without, within)), where(compareDocuments(within, without))]).toStrictEqual([
        [{ kind: 'undecodable', where: ['page', 0, 'Contents'], document: 'b' }],
        [{ kind: 'undecodable', where: ['page', 0, 'Contents'], document: 'a' }],
      ]);
    });

    it('still takes a filter that names an undefined object as no filter, and two like cycles as the same', () => {
      expect([
        content(compareDocuments(encoded('', '0 0 m'), encoded('/Filter 9 0 R', '0 0 m'))),
        content(compareDocuments(encoded('/Filter 5 0 R', '0 0 m', loop), encoded('/Filter 5 0 R', '0 0 m', loop))),
      ]).toStrictEqual([[], []]);
    });
  });

  it('resolves filter parameters that share objects or nest deeply without repeated work or call stack', () => {
    const shared = Array.from({ length: 40 }, (_, index): TestObject => ({
      number: 10 + index,
      body: `[${String(11 + index)} 0 R ${String(11 + index)} 0 R]`,
    }));
    const nested = Array.from({ length: 20 }, (_, index): TestObject => ({
      number: 60 + index,
      body: `${'['.repeat(250)}${String(61 + index)} 0 R${']'.repeat(250)}`,
    }));
    const streams = [{ number: 4, body: streamBody('/DecodeParms[10 0 R 60 0 R]', '0 0 m') }, ...shared, ...nested];
    const [one, two] = [document('4 0 R', streams), document('4 0 R', streams)];
    expect(content(compareDocuments(one, two))).toStrictEqual([]);
  });

  it('reads content streams that refer to missing objects as empty', () => {
    const missing = document('[4 0 R 9 0 R]', [{ number: 4, body: streamBody('', '0 0 m 10 10 l S 0.50 g') }]);
    expect(content(compareDocuments(single, missing))).toStrictEqual([]);
  });

  it('reports content that cannot be decoded instead of passing it', () => {
    const encoded = document('4 0 R', [{ number: 4, body: streamBody('/Filter/DCTDecode', 'xx') }]);
    expect(content(compareDocuments(single, encoded))).toMatchObject([{ kind: 'undecodable', where: ['page', 0, 'Contents'], document: 'b' }]);
  });

  it('reads inline image data as raw bytes and ignores comments', () => {
    const commented = contentOperations(latin1Bytes('BI /W 1 /H 1 ID\nab EI % comment\nQ'));
    const same = contentOperations(latin1Bytes('BI /W 1 /H 1 ID\nab EI\nQ'));
    const other = contentOperations(latin1Bytes('BI /W 1 /H 1 ID\nac EI\nQ'));
    expect(commented).toStrictEqual(same);
    expect([same.length, other[0] === same[0], other[1] === same[1], other[2] === same[2]]).toStrictEqual([3, true, false, true]);
  });

  it('keeps an EI sequence inside unfiltered inline image samples', () => {
    const operations = contentOperations(latin1Bytes('BI /W 6 /H 1 /BPC 8 /CS /G ID\nA EI B EI Q'));
    expect(operations).toHaveLength(3);
    expect(operations[1]).toContain('412045492042');
  });

  // The last sample, a line feed or a carriage return right before EI, reads as a separator unless the space is known to have 3 components.
  it.each(['page', 'form'])('compares every sample of an inline image in a space that the resources of a %s name', where => {
    const painted = (last: string, separator: string): LoadedDocument => {
      const spaces = '/Resources<</ColorSpace<</Z/DeviceRGB>>/XObject<</Fm 5 0 R>>>>';
      const image = `BI /W 1 /H 1 /BPC 8 /CS /Z ID \u00FD@${last}${separator}EI`;
      return page(`${spaces}/Contents 4 0 R`, [
        { number: 4, body: streamBody('', where === 'page' ? image : '/Fm Do') },
        { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</ColorSpace<</Z/DeviceRGB>>>>', where === 'form' ? image : 'n') },
      ]);
    };
    const one = painted('\n', '');
    expect([compareDocuments(one, painted('\n', ' ')).equal, compareDocuments(one, painted('\r', '')).equal]).toStrictEqual([true, false]);
  });

  it('keeps the first byte of ASCII base-85 inline image data that follows ID directly', () => {
    const [, direct] = contentOperations(latin1Bytes('BI /F /A85 ID<~9j~> EI'));
    const [, spaced] = contentOperations(latin1Bytes('BI /F /A85 ID\n<~9j~> EI'));
    expect([direct, spaced]).toStrictEqual(['/46 /413835 ID3c7e396a7e3e ID', '/46 /413835 ID3c7e396a7e3e ID']);
  });

  it('compares operations exactly, so strings that a checksum could not tell apart still differ', () => {
    const thueMorse = Array.from({ length: 32 }, (_, index) => index.toString(2).split('1').length % 2);
    const text = (low: string, high: string): string => thueMorse.map(bit => `${high}${low}`.charAt(bit)).join('');
    const one = document('4 0 R', [{ number: 4, body: streamBody('', `BT <${text('a', 'b')}> Tj ET`) }]);
    const two = document('4 0 R', [{ number: 4, body: streamBody('', `BT <${text('b', 'a')}> Tj ET`) }]);
    expect(content(compareDocuments(one, two))).toMatchObject([{ kind: 'page-content', commonPrefix: 1, commonSuffix: 1 }]);
  });

  // Each run of 300 bytes is one byte from the other, at its end.
  it.each([
    { name: 'a string', holding: (bytes: string) => `(${bytes}) Tj Q` },
    { name: 'a name', holding: (bytes: string) => `/${bytes} gs Q` },
    { name: 'a key', holding: (bytes: string) => `/P <</${bytes} 1>> BDC Q` },
    { name: 'inline image data', holding: (bytes: string) => `/W 300 /H 1 /BPC 8 /CS /G ID ${bytes} EI Q` },
  ])('compares every byte of $name too long to spell, from the start and from the end of the content', ({ holding }) => {
    const [one, other] = ['a', 'b'].map(last => holding(`${'a'.repeat(299)}${last}`));
    const difference = { kind: 'page-content', page: 0 };
    expect([
      compareStreams(`1 g ${String(one)}`, `1.0 g ${String(one)}`),
      compareStreams(`1 g ${String(one)}`, `1.0 g ${String(other)}`),
      compareStreams(`1 g ${String(one)}`, `q 2 g ${String(one)}`),
      compareStreams(`1 g ${String(one)}`, `q 2 g ${String(other)}`),
    ]).toStrictEqual([
      [],
      [{ ...difference, operationsA: 3, operationsB: 3, commonPrefix: 1, commonSuffix: 1 }],
      [{ ...difference, operationsA: 3, operationsB: 4, commonPrefix: 0, commonSuffix: 2 }],
      [{ ...difference, operationsA: 3, operationsB: 4, commonPrefix: 0, commonSuffix: 1 }],
    ]);
  });

  it('reports content with operands it cannot read as undecodable', () => {
    const one = document('4 0 R', [{ number: 4, body: streamBody('', '(abc Tj') }]);
    const two = document('4 0 R', [{ number: 4, body: streamBody('', '(abd Tj') }]);
    expect(content(compareDocuments(one, two)).map(difference => difference.kind)).toStrictEqual(['undecodable', 'undecodable']);
  });

  it.each([
    { a: 'q Q', b: 'q Q q Q', difference: { operationsA: 2, operationsB: 4, commonPrefix: 2, commonSuffix: 0 } },
    { a: 'q Q q Q', b: 'q Q', difference: { operationsA: 4, operationsB: 2, commonPrefix: 2, commonSuffix: 0 } },
    { a: '0 0 m S', b: '0 0 m S S', difference: { operationsA: 2, operationsB: 3, commonPrefix: 2, commonSuffix: 0 } },
    { a: '0 0 m S S', b: '0 0 m S', difference: { operationsA: 3, operationsB: 2, commonPrefix: 2, commonSuffix: 0 } },
    { a: '1 g', b: '2 g', difference: { operationsA: 1, operationsB: 1, commonPrefix: 0, commonSuffix: 0 } },
    { a: '/P <</MCID 1>> BDC EMC', b: '/P <</MCID 0>> BDC EMC', difference: { operationsA: 2, operationsB: 2, commonPrefix: 0, commonSuffix: 1 } },
    { a: 'BT (a) Tj ET', b: 'BT <62> Tj ET', difference: { operationsA: 3, operationsB: 3, commonPrefix: 1, commonSuffix: 1 } },
    { a: '] Q', b: 'Q', difference: { operationsA: 1, operationsB: 1, commonPrefix: 0, commonSuffix: 0 } },
  ])('reports $a against $b with a common prefix and suffix that do not overlap', ({ a, b, difference }) => {
    expect(content(compareDocuments(stream(a), stream(b)))).toStrictEqual([{ kind: 'page-content', page: 0, ...difference }]);
  });

  // Content may end with operands that no operator follows, and an operator may be spelled like the text of an operand.
  it.each([
    { name: 'an integer', operand: '1', operator: 'n1' },
    { name: 'an invalid token', operand: '+', operator: '?2b' },
    { name: 'an invalid token too long to spell', operand: '+'.repeat(71), operator: '?#71' },
  ])('tells $name without an operator from the operator $operator, whichever comes first', ({ operand, operator }) => {
    const [last, painted] = [`5 ${operand}`, `5 ${operator}`];
    const difference = { kind: 'page-content', page: 0, operationsA: 1, operationsB: 1, commonPrefix: 0, commonSuffix: 0 };
    expect([compareStreams(last, painted), compareStreams(painted, last)]).toStrictEqual([[difference], [difference]]);
  });

  it.each([
    ['1 g', '1.0 g'],
    ['/P <</MCID 0/X 1>> BDC EMC', '/P <</X 1/MCID 0>> BDC EMC'],
    ['BT (a) Tj ET', 'BT <61> Tj ET'],
  ])('treats %s and %s as the same operations', (a, b) => {
    expect(content(compareDocuments(stream(a), stream(b)))).toStrictEqual([]);
  });

  it('holds the joined content at exactly maxDecodedBytes and refuses one byte more', () => {
    expect(content(compareDocuments(single, repeated(45))).map(difference => difference.kind)).toStrictEqual(['page-content']);
    expect(() => compareDocuments(single, repeated(44))).toThrow(ResourceLimitError);
    expect(() => compareDocuments(single, repeated(44))).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('treats a page without Contents like one with empty content', () => {
    expect([content(compareDocuments(page('', []), stream(''))), content(compareDocuments(page('', []), page('', [])))]).toStrictEqual([[], []]);
  });

  // ISO 32000-1:2008, 7.7.3.3, Table 30: Contents is a stream or an array of streams.
  it('reports a Contents value that is not a stream in the document that holds it', () => {
    const integer = page('/Contents 4 0 R', [{ number: 4, body: '7' }]);
    expect(content(compareDocuments(integer, stream('0 0 m')))).toMatchObject([{ kind: 'undecodable', where: ['page', 0, 'Contents'], document: 'a' }]);
  });

  it('reads operands nested exactly maxNesting deep and refuses one level more', () => {
    expect(content(compareDocuments(stream('[[[[1]]]] Tj', { maxNesting: 4 }), stream('0 0 m'))).map(difference => difference.kind)).toStrictEqual([
      'page-content',
    ]);
    expect(() => compareDocuments(stream('[[[[[1]]]]] Tj', { maxNesting: 4 }), stream('0 0 m'))).toThrow(ResourceLimitError);
    expect(() => compareDocuments(stream('[[[[[1]]]]] Tj', { maxNesting: 4 }), stream('0 0 m'))).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('compares the stored bytes of a pair of content streams once however often Contents repeats it', () => {
    expect([storedComparisons(2), storedComparisons(6)]).toStrictEqual([1, 1]);
  });

  it('compares the stored bytes of a content stream that pages share once', () => {
    const [a, b] = [sharingContent(), sharingContent()];
    vi.mocked(sameStreamBytes).mockClear();
    expect(compareDocuments(a, b, { include: ['content'] })).toStrictEqual({ equal: true, differences: [] });
    // The shared stream, and each page's own.
    expect(vi.mocked(sameStreamBytes)).toHaveBeenCalledTimes(4);
  });

  it('charges the stored bytes of content streams compared past the length of both files', () => {
    const [once, every] = [paired(false, false), paired(false, true)];
    const files = every.reduce((sum, loaded) => sum + (internalsOf(loaded)?.objects.store.source.length ?? 0), 0);
    expect(files).toBeGreaterThan(16 * PAIRED_BYTES);
    expect(chargedEqual(...every) - chargedEqual(...once)).toBe(64 * PAIRED_BYTES - files);
  });

  it('charges the decoded bytes of content streams compared past twice those of the streams decoded', () => {
    // Of the 128,000 bytes that pairing every stream with every other compares, 64,000 are free, as the 16,000 of pairing each with one are.
    expect(chargedEqual(...paired(true, true)) - chargedEqual(...paired(true, false))).toBe(64 * PAIRED_BYTES - 2 * 2 * 8 * PAIRED_BYTES);
  });

  it('charges the bytes compared across divisions of repeated streams that differ', () => {
    // Both contents are 1,000,000 bytes, one a stream of 1,000 repeated and one a stream of 2,000, divided after white space.
    const [thousand, twoThousand] = ['q Q '.repeat(250), 'q Q '.repeat(500)];
    expect(compareDocuments(repeatedContent(thousand, 100), repeatedContent(twoThousand, 50), { include: ['content'] }).equal).toBe(true);
    expect(() => compareDocuments(repeatedContent(thousand, 1000), repeatedContent(twoThousand, 500), { include: ['content'] })).toThrow(
      expect.objectContaining({ reason: 'max-processed-bytes' }),
    );
  });

  it('reads the content of each document within the maxNesting of that document', () => {
    const [deep, limited] = [stream('[[[[[1]]]]] Tj', { maxNesting: 8 }), stream('[[[[[1]]]]] TJ', { maxNesting: 4 })];
    expect(() => compareDocuments(deep, limited)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    expect(() => compareDocuments(limited, deep)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('follows filter parameters through a chain of references of any length', () => {
    expect(content(compareDocuments(chained(1000), chained(1000)))).toStrictEqual([]);
  });
});

describe('content operations', () => {
  it.each([
    ['0 0 m 1 1', ['n0 n0 m', 'n1 n1']],
    ['] Q', ['?5d Q']],
    ['true null x', ['true null x']],
    ['false x', ['false x']],
  ])('splits %s into operations', (text, operations) => {
    expect(contentOperations(latin1Bytes(text))).toStrictEqual(operations);
  });
});

type Operand =
  | { readonly kind: 'integer'; readonly value: number }
  | { readonly kind: 'real'; readonly hundredths: number }
  | { readonly kind: 'string'; readonly bytes: Uint8Array }
  | { readonly kind: 'name'; readonly name: string }
  | { readonly kind: 'dictionary'; readonly entries: ReadonlyArray<readonly [string, number]> };

interface Operation {
  readonly operands: ReadonlyArray<Operand>;
  readonly operator: string;
}

const operand: fc.Arbitrary<Operand> = fc.oneof(
  fc.record({ kind: fc.constant('integer'), value: fc.integer({ min: -999, max: 999 }) }),
  fc.record({ kind: fc.constant('real'), hundredths: fc.integer({ min: -9999, max: 9999 }) }),
  fc.record({ kind: fc.constant('string'), bytes: fc.uint8Array({ maxLength: 4 }) }),
  fc.record({ kind: fc.constant('name'), name: fc.constantFrom('F1', 'CS0', 'P') }),
  fc.record({
    kind: fc.constant('dictionary'),
    entries: fc.uniqueArray(fc.tuple(fc.constantFrom('A', 'B', 'MCID', 'X'), fc.integer({ min: 0, max: 9 })), { selector: ([key]) => key, maxLength: 3 }),
  }),
);

const operation: fc.Arbitrary<Operation> = fc.record({
  operands: fc.array(operand, { maxLength: 3 }),
  operator: fc.constantFrom('m', 'l', 'S', 'g', 'Tj', 'BDC', 're', 'cm', 'w'),
});

// One spelling of an operand: the plain one, or a respelled one that has the same value.
const spell = (value: Operand, respelled: boolean): ReadonlyArray<string> => {
  switch (value.kind) {
    case 'integer': {
      // ISO 32000-1:2008, 7.3.3: an integer written as a real has the same value.
      return [respelled ? `${String(value.value)}.0` : String(value.value)];
    }
    case 'real': {
      return [respelled ? (value.hundredths / 100).toFixed(3) : String(value.hundredths / 100)];
    }
    case 'string': {
      // ISO 32000-1:2008, 7.3.4.2 and 7.3.4.3: a literal string of octal escapes and a hexadecimal string hold the same bytes.
      return [respelled ? `(${[...value.bytes].map(byte => `\\${byte.toString(8).padStart(3, '0')}`).join('')})` : `<${hexText(value.bytes)}>`];
    }
    case 'name': {
      return [`/${value.name}`];
    }
    default: {
      // ISO 32000-1:2008, 7.3.7: the order of dictionary entries carries no meaning.
      const entries = respelled ? value.entries.toReversed() : value.entries;
      return ['<<', ...entries.flatMap(([key, item]) => [`/${key}`, String(item)]), '>>'];
    }
  }
};

const tokens = (operations: ReadonlyArray<Operation>, respelled: boolean): Array<string> =>
  operations.flatMap(({ operands, operator }) => [...operands.flatMap(value => spell(value, respelled)), operator]);

const contentStreams = (parts: ReadonlyArray<{ readonly text: string; readonly compressed: boolean }>): LoadedDocument => {
  const streams = parts.map(({ text, compressed }, index): TestObject => ({
    number: 4 + index,
    body: compressed ? streamBody('/Filter/FlateDecode', latin1Text(deflateZlib(latin1Bytes(text)))) : streamBody('', text),
  }));
  return page(`/Contents[${streams.map(({ number }) => `${String(number)} 0 R`).join(' ')}]`, streams);
};

const plainContent = (operations: ReadonlyArray<Operation>): LoadedDocument =>
  contentStreams([{ text: tokens(operations, false).join(' '), compressed: false }]);

const joinedContent = (operations: ReadonlyArray<string>): LoadedDocument => contentStreams([{ text: operations.join(' '), compressed: false }]);

const sameList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean => JSON.stringify(left) === JSON.stringify(right);

// The longest common prefix, and the longest common suffix within what the prefix leaves of the shorter list, found by trying every length.
interface SharedEnds {
  readonly prefix: number;
  readonly suffix: number;
}

const sharedEnds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): SharedEnds => {
  const lengths = Array.from({ length: Math.min(a.length, b.length) + 1 }, (_, length) => length);
  const prefix = Math.max(...lengths.filter(length => sameList(a.slice(0, length), b.slice(0, length))));
  const suffix = Math.max(
    ...lengths.filter(length => length <= Math.min(a.length, b.length) - prefix && sameList(a.slice(a.length - length), b.slice(b.length - length))),
  );
  return { prefix, suffix };
};

const separator = fc.constantFrom(' ', '\n', '  ', '\t', '\r\n', ' % note\n');

const respelling = fc.array(operation, { maxLength: 8 }).chain(operations => {
  const count = tokens(operations, true).length;
  return fc.record({
    operations: fc.constant(operations),
    separators: fc.array(separator, { minLength: count, maxLength: count }),
    cuts: fc.uniqueArray(fc.integer({ min: 1, max: Math.max(1, count - 1) }), { maxLength: 3 }),
    compressed: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
  });
});

const changedOperation = fc
  .array(operation, { minLength: 1, maxLength: 8 })
  .chain(operations => fc.record({ operations: fc.constant(operations), index: fc.integer({ min: 0, max: operations.length - 1 }) }));

const operationList = fc.array(fc.constantFrom('q', 'Q', '0 g'), { maxLength: 4 });

// Unrelated lists, and lists that share a start and an end around different middles, where a prefix and a suffix found independently would overlap, with either list first.
const operationLists = fc.oneof(
  fc.tuple(operationList, operationList),
  fc
    .tuple(operationList, operationList, operationList)
    .map(
      ([start, end, middle]) =>
        [
          [...start, ...end],
          [...start, ...middle, ...end],
        ] as const,
    )
    .chain(pair => fc.constantFrom(pair, [pair[1], pair[0]] as const)),
);

describe('properties', () => {
  it('finds no content difference however the same operations are spaced, spelled, split or compressed', async () => {
    await fc.assert(
      fc.property(respelling, ({ operations, separators, cuts, compressed }) => {
        const spelled = tokens(operations, true).map((token, index) => `${token}${separators[index] ?? ' '}`);
        const bounds = [0, ...cuts.filter(cut => cut < spelled.length).toSorted((left, right) => left - right), spelled.length];
        const parts = bounds.slice(1).map((end, index) => ({ text: spelled.slice(bounds[index], end).join(''), compressed: compressed[index] ?? false }));
        expect(compareDocuments(plainContent(operations), contentStreams(parts), { include: ['content'] }).differences).toStrictEqual([]);
      }),
    );
  });

  it('reports one content difference, placed at the operation, when one operation gains an operand', async () => {
    await fc.assert(
      fc.property(changedOperation, ({ operations, index }) => {
        const extra: Operand = { kind: 'integer', value: 1000 };
        const edited = operations.map((each, position) => (position === index ? { ...each, operands: [extra, ...each.operands] } : each));
        const [a, b] = [plainContent(operations), plainContent(edited)];
        expect(compareDocuments(a, b, { include: ['content'] }).differences).toStrictEqual([
          {
            kind: 'page-content',
            page: 0,
            operationsA: operations.length,
            operationsB: operations.length,
            commonPrefix: index,
            commonSuffix: operations.length - 1 - index,
          },
        ]);
      }),
    );
  });

  it('reports the longest common prefix and the longest suffix that does not overlap it', async () => {
    await fc.assert(
      fc.property(operationLists, ([a, b]) => {
        const { prefix, suffix } = sharedEnds(a, b);
        const expected = sameList(a, b)
          ? []
          : [{ kind: 'page-content', page: 0, operationsA: a.length, operationsB: b.length, commonPrefix: prefix, commonSuffix: suffix }];
        const [first, second] = [joinedContent(a), joinedContent(b)];
        expect(compareDocuments(first, second, { include: ['content'] }).differences).toStrictEqual(expected);
      }),
    );
  });
});

it('limits the operands buffered for one page operation', () => {
  const supported = stream(`${'1 '.repeat(MAX_CONTENT_OPERANDS)}TJ`);
  const over = stream(`${'1 '.repeat(MAX_CONTENT_OPERANDS + 1)}TJ`);
  const other = stream('2 TJ');
  expect(content(compareDocuments(supported, other))).toStrictEqual([
    { kind: 'page-content', page: 0, operationsA: 1, operationsB: 1, commonPrefix: 0, commonSuffix: 0 },
  ]);
  const compare = () => compareDocuments(over, other);
  expect(compare).toThrow(ResourceLimitError);
  expect(compare).toThrow(expect.objectContaining({ reason: 'content-operands' }));
});

it('limits the values buffered for one page operand', () => {
  const operand = (count: number): LoadedDocument => stream(`[${'1 '.repeat(count)}] TJ`);
  const other = stream('[2] TJ');
  expect(content(compareDocuments(operand(MAX_CONTENT_OPERANDS - 1), other))).toStrictEqual([
    { kind: 'page-content', page: 0, operationsA: 1, operationsB: 1, commonPrefix: 0, commonSuffix: 0 },
  ]);
  const compare = () => compareDocuments(operand(MAX_CONTENT_OPERANDS), other);
  expect(compare).toThrow(ResourceLimitError);
  expect(compare).toThrow(expect.objectContaining({ reason: 'object-values' }));
});

it.each([16, 64, 1024])('compares %i references to one split stream with bounded work and no content join', count => {
  const piece = 'q Q '.repeat(2048);
  const a = document(`[${'4 0 R '.repeat(count)}]`, [{ number: 4, body: streamBody('', piece) }]);
  const b = stream(piece.repeat(count));
  const bytes = latin1Bytes(piece);
  a.set(pdfReference(4, 0), {
    kind: 'stream',
    dictionary: new PdfDictionaryEntries(),
    data: { byteLength: bytes.length, spans: [bytes.subarray(0, 4095), bytes.subarray(4095)] },
  });
  let allocated = 0;
  const NativeUint8Array = Uint8Array;
  vi.stubGlobal(
    'Uint8Array',
    new Proxy(NativeUint8Array, {
      construct(target, args: ReadonlyArray<unknown>, newTarget) {
        const [length] = args;
        if (typeof length === 'number' && length >= bytes.length) {
          allocated += length;
        }
        const result: unknown = Reflect.construct(target, args, newTarget);
        if (typeof result !== 'object' || result === null) {
          throw new TypeError('expected a typed array');
        }
        return result;
      },
    }),
  );
  try {
    const limits = { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER };
    const [result, used] = withOperation([a, b], limits, () => [compareDocuments(a, b, { include: ['content'] }), currentMeter().used] as const);
    expect(result).toStrictEqual({ equal: true, differences: [] });
    expect([allocated, used - count * bytes.length <= 4 * bytes.length + 2048 * count]).toStrictEqual([0, true]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('shares inline image end tables between references to the same stream', () => {
  const samples = `BI /W 1 /H 1 /BPC 8 /CS /G ID\na${' '.repeat(80)}EI Q\n`;
  const left = `1 g ${samples}`;
  const right = `1.0 g ${samples}`;
  const refs = `[${'4 0 R '.repeat(64)}]`;
  const a = document(refs, [{ number: 4, body: streamBody('', left) }]);
  const b = document(refs, [{ number: 4, body: streamBody('', right) }]);
  const tables: Array<number> = [];
  vi.stubGlobal(
    'Int32Array',
    new Proxy(Int32Array, {
      construct(target, args: ReadonlyArray<unknown>, newTarget) {
        const [length] = args;
        if (typeof length === 'number') {
          tables.push(length);
        }
        const result: unknown = Reflect.construct(target, args, newTarget);
        if (typeof result !== 'object' || result === null) {
          throw new TypeError('expected a typed array');
        }
        return result;
      },
    }),
  );
  try {
    expect(compareDocuments(a, b, { include: ['content'] })).toStrictEqual({ equal: true, differences: [] });
    expect(tables).toStrictEqual([2, 2]);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('processed bytes of content tokens', () => {
  it('charges 128 per operand value and 1 per byte lexed, and a read that fails up to where it failed', () => {
    const read = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    const content = '1 2 m [3 4] TJ /P <</K 0>> BDC';
    contentOperations(latin1Bytes(content), read);
    // Two numbers, an array and its two items, a name, and a dictionary with its key and value.
    expect(read.used).toBe(9 * 128 + content.length);
    const failed = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    expect(() => contentOperations(latin1Bytes('1 2 (open'), failed)).toThrow(expect.objectContaining({ name: 'ParseError' }));
    // The first number is counted; looking past the second for a reference reads the string, which fails before the second is counted.
    expect(failed.used).toBe(128 + 9);
  });
});
