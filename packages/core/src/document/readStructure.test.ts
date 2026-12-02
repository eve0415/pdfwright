import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { buildPdf, latin1Bytes } from '../testing/pdfBuilder.ts';

import { loadDocument } from './loadDocument.ts';
import { LoadLog } from './loadLog.ts';
import { operationBudgets, withBudgets } from './operation.ts';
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
      const session = {
        source: new ByteSource(invalid.bytes),
        log,
        names: new Map<string, Uint8Array>(),
        options: {
          maxDecodedBytes: 1_048_576,
          maxNesting: 256,
          maxTokenBytes: 65_536,
          maxObjectValues: 100_000,
          maxObjectStreamMembers: 100_000,
          parsedObjectCacheBytes: 1_048_576,
          generationMismatch: 'error',
          recovery: 'refuse-ambiguous',
          maxRecoveredObjects: 1000,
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
