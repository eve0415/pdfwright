import type { LoadOptions } from '../document/loadDocument.ts';

import { describe, expect, it } from 'vitest';

import profile from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { writeGtsPdfxOutputIntent } from '../pdfx/writeOutputIntent.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { readTextString } from './readTextString.ts';

// A one-page file with this header and these catalog entries.
const file = (header: string, catalog = '', options: LoadOptions = {}) =>
  loadDocument(
    buildPdf(
      [
        {
          xref: 'classic',
          objects: [
            { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
            { number: 9, body: '/2.0' },
          ],
          trailer: '/Root 1 0 R',
        },
      ],
      { header: `%PDF-${header}` },
    ).bytes,
    options,
  );

// A file whose catalog Version 2.0 is the second member of an object stream, so that reading it needs maxObjectStreamMembers of 2.
const versionInObjectStream = (options: LoadOptions) =>
  loadDocument(
    buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Version 8 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
        ],
        objectStreams: [
          {
            number: 20,
            members: [
              { number: 7, body: 'null' },
              { number: 8, body: '/2.0' },
            ],
          },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

const MARKED = Uint8Array.of(0xef, 0xbb, 0xbf, 0x41);
// UTF-16BE 山 after a language escape for ja (ISO 32000-1:2008, 7.9.2.2).
const UTF16 = Uint8Array.of(0xfe, 0xff, 0x00, 0x1b, 0x6a, 0x61, 0x00, 0x1b, 0x5c, 0x71);

describe('readTextString', () => {
  // ISO 32000-1:2008, 7.9.2.2 allows PDFDocEncoding and UTF-16BE only; ISO 32000-2:2020, 7.9.2.2 adds UTF-8 after EF BB BF. The version is the later of the header and the catalog Version (ISO 32000-1:2008, 7.5.2, Table 28).
  it.each([
    ['a 1.7 header', '1.7', '', { text: 'ï»¿A', encoding: 'pdfdoc', languages: [], replaced: 0 }],
    ['a 2.0 header', '2.0', '', { text: 'A', encoding: 'utf8', languages: [], replaced: 0 }],
    ['a 1.7 header and catalog Version 2.0', '1.7', '/Version/2.0', { text: 'A', encoding: 'utf8', languages: [], replaced: 0 }],
    ['a 1.7 header and an indirect catalog Version 2.0', '1.7', '/Version 9 0 R', { text: 'A', encoding: 'utf8', languages: [], replaced: 0 }],
    ['a 2.0 header and catalog Version 1.7', '2.0', '/Version/1.7', { text: 'A', encoding: 'utf8', languages: [], replaced: 0 }],
  ])('decodes a string marked as UTF-8 by the version of a file with %s', (_name, header, catalog, expected) => {
    expect(readTextString(file(header, catalog), MARKED)).toStrictEqual(expected);
  });

  // A file PDF/X version lowering will save as 1.6 reads text strings as a PDF 1.6 file from the moment the intent is written.
  it.each([
    ['writes as 1.6', true, { text: 'ï»¿A', encoding: 'pdfdoc', languages: [], replaced: 0 }],
    ['leaves at 2.0', false, { text: 'A', encoding: 'utf8', languages: [], replaced: 0 }],
  ])('decodes a string marked as UTF-8 in a 2.0 file that PDF/X version lowering %s', (_name, pdfx, expected) => {
    const document = file('2.0');
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx });
    expect(readTextString(document, MARKED)).toStrictEqual(expected);
  });

  it.each([
    ['1.7', '1.7'],
    ['2.0', '2.0'],
  ])('decodes UTF-16BE with its language escape in a %s file', (_name, header) => {
    expect(readTextString(file(header), UTF16)).toStrictEqual({ text: '山', encoding: 'utf-16be', languages: ['ja'], replaced: 0 });
  });

  it.each([
    ['an array', [0xef, 0xbb, 0xbf, 0x41]],
    ['a string', 'A'],
    ['a Uint16Array', Uint16Array.of(0x41)],
    ['undefined', undefined],
  ])('refuses %s as the bytes', (_name, bytes: unknown) => {
    const document = file('2.0');
    // @ts-expect-error A caller without type checking can pass any value.
    const read = () => readTextString(document, bytes);
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'invalid-stream-data', argument: 'bytes' }));
  });

  it.each([
    ['an empty object', {}],
    ['an object made from a loaded document', Object.create(file('2.0'))],
    ['undefined', undefined],
  ])('refuses %s as the document', (_name, document: unknown) => {
    // @ts-expect-error A caller without type checking can pass any value.
    const read = () => readTextString(document, Uint8Array.of(0x41));
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ argument: 'document' }));
  });

  // Only a string marked as UTF-8 reads differently by version, so only such a string reads the catalog Version, and a second read finds the parsed object kept.
  it('charges a budget for the catalog Version only for the first string marked as UTF-8', () => {
    const document = file('1.7', '/Version 9 0 R');
    const budget = createBudget([document]);
    const spent: Array<number> = [];
    for (const bytes of [Uint8Array.of(0x41), UTF16, MARKED, MARKED]) {
      const before = budget.processedBytes.spent;
      budget.run(() => readTextString(document, bytes));
      spent.push(budget.processedBytes.spent - before);
    }
    expect([spent[0], spent[1], spent[2] === 0, spent[3]]).toStrictEqual([0, 0, false, 0]);
  });

  // A catalog Version that the limits refuse to read throws, rather than counting as absent, since that would decode the string as an earlier version.
  it('reads the catalog Version at maxObjectStreamMembers and refuses one past it for a string marked as UTF-8', () => {
    expect(readTextString(versionInObjectStream({ maxObjectStreamMembers: 2 }), MARKED).encoding).toBe('utf8');
    const past = versionInObjectStream({ maxObjectStreamMembers: 1 });
    expect(readTextString(past, UTF16).text).toBe('山');
    const read = () => readTextString(past, MARKED);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
  });
});
