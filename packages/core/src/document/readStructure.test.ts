import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { PdfDictionaryEntries } from '../object/pdfObject.ts';
import { operationBudgets, withBudgets } from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { EndstreamIndex } from '../parse/endstreamIndex.ts';
import { renderPage } from '../render/renderPage.ts';
import { buildPdf, latin1Bytes } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { LoadLog } from './loadLog.ts';
import { readFromChain, versionNumber } from './readStructure.ts';

const pdf = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]);

describe('cross-reference structure', () => {
  it('preserves a catalog error and charges one reading of absolute offsets', () => {
    const invalid = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '42' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const read = (maxProcessedBytes: number) => {
      const log = new LoadLog();
      const budgets = operationBudgets({ maxProcessedBytes, maxImageBytes: 0 });
      const source = new ByteSource(invalid.bytes);
      const session = {
        source,
        log,
        names: new Map<string, Uint8Array>(),
        options: {
          endstreams: new EndstreamIndex(source),
          maxDecodedBytes: 1_048_576,
          maxNesting: 256,
          maxTokenBytes: 65_536,
          maxObjectBytes: Number.POSITIVE_INFINITY,
          maxObjectValues: 100_000,
          maxObjectStreamMembers: 100_000,
          parsedObjectCacheBytes: 1_048_576,
          maxPinnedObjectStreamBytes: Number.MAX_SAFE_INTEGER,
          generationMismatch: 'error',
          recovery: 'refuse-ambiguous',
          maxRecoveredObjects: 1000,
          headerValidation: 'all',
        } as const,
      };
      let caught: unknown;
      try {
        withBudgets(budgets, () => readFromChain(session, { offset: 0, version: '1.7' }));
      } catch (error: unknown) {
        caught = error;
      }
      return { error: caught, used: budgets.meter.used, warnings: log.warnings };
    };
    const atLimit = read(910);
    expect(atLimit.error).toBeInstanceOf(ParseError);
    expect(atLimit.error).toMatchObject({ offset: 0 });
    expect([atLimit.used, atLimit.warnings]).toStrictEqual([910, []]);
    const pastLimit = read(909);
    expect(pastLimit.error).toBeInstanceOf(ResourceLimitError);
    expect(pastLimit.error).toMatchObject({ reason: 'max-processed-bytes' });
  });

  it.each([
    { file: 'ends with %%EOF', bytes: pdf.bytes, status: 'intact', warnings: [] },
    { file: 'has no %%EOF after startxref', bytes: latin1Bytes(pdf.text.replace(/%%EOF\n$/u, '')), status: 'tolerated', warnings: ['missing-eof'] },
  ])('reads a file that $file', ({ bytes, status, warnings }) => {
    // ISO 32000-1:2008, 7.5.5: the last line of the file shall contain only the end-of-file marker, %%EOF.
    const document = loadDocument(bytes);
    expect([document.structure.status, document.warnings.map(warning => warning.code)]).toStrictEqual([status, warnings]);
  });

  it.each([
    { text: '1.7', number: 17 },
    { text: '2.0', number: 20 },
    { text: 'abc', number: 0 },
    { text: '1.', number: 0 },
    { text: '1.7.1', number: 0 },
  ])('reads version $text as $number', ({ text, number }) => {
    expect(versionNumber(text)).toBe(number);
  });
});

// The document's name table, read through the parse limits its store keeps; every read of a document object shares names through it.
const isNameTable = (value: unknown): value is ReadonlyMap<unknown, unknown> =>
  typeof value === 'object' && value !== null && 'size' in value && typeof value.size === 'number' && 'has' in value && typeof value.has === 'function';

const documentNames = (document: LoadedDocument): ReadonlyMap<unknown, unknown> => {
  const limits = internalsOf(document)?.objects.store.parseLimits;
  if (limits === undefined || !('names' in limits) || !isNameTable(limits.names)) {
    throw new Error('the document keeps no name table');
  }
  return limits.names;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

const OBJECT = { kind: 'reference', objectNumber: 100, generation: 0 } as const;

// Distinct keys of `length` bytes, numbered in file order.
const keyOf = (index: number, length = 8): string => `K${String(index).padStart(length - 1, '0')}`;

const dictionaryOf = (keys: ReadonlyArray<string>): string => `<<${keys.map((key, index) => `/${key} ${String(index)}`).join('')}>>`;

describe('the document name table', () => {
  it('shares the first 4,096 distinct names and gives the 4,097th and later an array of its own, read and compared by its bytes', () => {
    const keys = Array.from({ length: 5000 }, (_, index) => keyOf(index));
    // The last key repeats one past the table, so its repeat is found by its bytes.
    const body = `${dictionaryOf(keys).slice(0, -2)}/${keyOf(4999)} 7>>`;
    const document = loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: [{ number: 100, body }] }));
    const names = documentNames(document);
    const before = names.size;
    const value = document.get(OBJECT);
    // The names the load read come first, so the dictionary's keys fill the table from the one after them.
    const fourThousandNinetySixth = 4096 - before - 1;
    expect([
      names.size,
      names.has(keyOf(fourThousandNinetySixth)),
      names.has(keyOf(fourThousandNinetySixth + 1)),
      names.has(keyOf(4999)),
      value.kind === 'dictionary' ? [value.entries.size, value.entries.get(latin1Bytes(keyOf(4998))), value.entries.get(latin1Bytes(keyOf(4999)))] : value,
      document.warnings.filter(warning => warning.code === 'duplicate-key').map(warning => warning.objectNumber),
    ]).toStrictEqual([4096, true, false, false, [5000, { kind: 'integer', value: 4998 }, { kind: 'integer', value: 7 }], [100]]);
  });

  it('shares a name of 127 bytes and gives a name of 128 bytes an array of its own', () => {
    const body = dictionaryOf([keyOf(1, 127), keyOf(2, 128)]);
    const document = loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: [{ number: 100, body }] }));
    const names = documentNames(document);
    const before = names.size;
    const value = document.get(OBJECT);
    expect([
      names.size - before,
      names.has(keyOf(1, 127)),
      names.has(keyOf(2, 128)),
      value.kind === 'dictionary' ? value.entries.get(latin1Bytes(keyOf(2, 128))) : value,
    ]).toStrictEqual([1, true, false, { kind: 'integer', value: 1 }]);
  });

  // The page dictionary, which the load reads, repeats its last key past the table, so the load finds the repeat by its bytes and the structure is tolerated; the hash is of the bytes this document saved before the table had a bound.
  it('loads and saves a document whose page spells 5,000 distinct keys, the last repeated past the table, with an object changed, as it did before the bound', async () => {
    const keys = Array.from({ length: 5000 }, (_, index) => keyOf(index));
    const entries = `${dictionaryOf(keys).slice(2, -2)}/${keyOf(4999)} 7`;
    const document = loadDocument(textPdfBytes({ pages: [{ content: '', entries }], objects: [{ number: 100, body: '<</Other 1>>' }] }));
    document.set(OBJECT, { kind: 'dictionary', entries: new PdfDictionaryEntries([[latin1Bytes('Other'), { kind: 'integer', value: 2 }]]) });
    const saved = document.save();
    expect([
      document.structure.status,
      document.warnings.map(warning => [warning.code, warning.objectNumber]),
      await sha256(saved.toBytes()),
      saved.warnings.map(warning => warning.code),
    ]).toStrictEqual([
      'tolerated',
      [
        ['duplicate-key', 3],
        ['resources-missing', 3],
        ['duplicate-key', 3],
      ],
      '2de18be61f00d14a2d23ea211380ab284b9dc46ad497f20deb5d8187f5882549',
      [],
    ]);
  });

  it('holds at most 4,096 names after a page whose graphics states spell 6,000 distinct keys of 100 bytes is drawn', () => {
    const states = [0, 1].map(state => dictionaryOf(Array.from({ length: 3000 }, (_, index) => keyOf(state * 3000 + index, 100))));
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '/G0 gs /G1 gs', resources: '/ExtGState<</G0 100 0 R/G1 101 0 R>>', mediaBox: '0 0 4 4' }],
        objects: states.map((body, index) => ({ number: 100 + index, body: body.replace('<<', '<</Type/ExtGState') })),
      }),
    );
    const before = documentNames(document).size;
    renderPage(document, 0);
    expect([before < 4096, documentNames(document).size]).toStrictEqual([true, 4096]);
  });
});
