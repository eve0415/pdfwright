import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { RandomAccessSource } from '../parse/sourcePages.ts';
import type { TestObject, TestSection } from '../testing/pdfBuilder.ts';

import * as fc from 'fast-check';
import { describe, expect, inject, it } from 'vitest';

import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { rect } from '../document/rect.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { md5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { PdfDictionaryEntries, pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { FullRewriter } from './fullRewrite.ts';

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

const catalog = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };
const pages = { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' };
const page = { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792.0]/Contents 4 0 R/Resources<<>>>>' };
const content = { number: 4, body: streamBody('', '0 0 m 10 10 l S') };

// A PDF 1.4 file with one classic section, which a full rewrite writes with a classic table.
const classic = (objects: ReadonlyArray<TestObject>, trailer = '/Root 1 0 R'): Uint8Array =>
  buildPdf([{ xref: 'classic', objects, trailer }], { header: '%PDF-1.4' }).bytes;

const text = (bytes: Uint8Array): string => latin1Text(bytes);

const streamRowBytes = (xref: PdfObject): number => {
  if (xref.kind !== 'stream') {
    return 0;
  }
  const widths = xref.dictionary.get(pdfName('W').bytes);
  return widths?.kind === 'array' ? widths.items.reduce((sum, item) => sum + (item.kind === 'integer' ? item.value : 0), 0) : 0;
};

// A file with a cross-reference stream whose last object is numbered far above the others.
const highStream = (high: number): Uint8Array =>
  buildPdf([{ xref: 'stream', objects: [catalog, pages, page, content, { number: high, body: '(high)' }], trailer: '/Root 1 0 R' }]).bytes;

// The header a full rewrite writes and the codes of its warnings.
const headerAndWarnings = (sections: ReadonlyArray<TestSection>, header: string): readonly [string, ReadonlyArray<string>] => {
  const saved = loadDocument(buildPdf(sections, { header }).bytes).save({ mode: 'full' });
  return [text(saved.toBytes()).slice(0, 8), saved.warnings.map(warning => warning.code)];
};

const predictor = (trailer: PdfDictionaryEntries): PdfObject | undefined => {
  const parameters = trailer.get(pdfName('DecodeParms').bytes);
  return parameters?.kind === 'dictionary' ? parameters.entries.get(pdfName('Predictor').bytes) : undefined;
};

const sectionFormat = (sections: ReadonlyArray<TestSection>, header: string, edit?: (document: LoadedDocument) => void) => {
  const document = loadDocument(buildPdf(sections, { header }).bytes);
  edit?.(document);
  const { lastSectionKind, trailer } = loadDocument(document.save({ mode: 'full' }).chunks).structure;
  return [lastSectionKind, predictor(trailer)] as const;
};

// The file identifier pair of a saved file as lowercase hex, or undefined when its trailer has none.
const identifierOf = (chunks: ReadonlyArray<Uint8Array>): ReadonlyArray<string> | undefined => {
  const id = loadDocument(chunks).structure.trailer.get(pdfName('ID').bytes);
  return id?.kind === 'array' ? id.items.map(item => (item.kind === 'string' ? hex(item.bytes) : '')) : undefined;
};

const keyNames = (entries: PdfDictionaryEntries): ReadonlyArray<string> => [...entries.entries()].map(([key]) => latin1Text(key));

// Editing member 5 of the hybrid source unpacks object stream 6, so no kept stream forces the cross-reference format.
const editMember = (document: LoadedDocument): void => {
  document.set(pdfReference(5, 0), pdfName('Changed'));
};

// ISO 32000-1:2008, Annex F, Table F.2 requires S of a primary hint stream, by which the rewrite tells one from a live stream.
const hintStream = { number: 10, body: streamBody('/S 0', 'hints') };

// A linearized file whose H entry gives the offset of object 10, its hint stream, in ten digits so that the offsets do not depend on its value.
const linearizedObjects = (hintOffset: number): ReadonlyArray<TestObject> => [
  { number: 9, body: `<</Linearized 1/L 999/H[${String(hintOffset).padStart(10, '0')} 20]>>` },
  catalog,
  pages,
  page,
  content,
  hintStream,
];

// The same file with the hint stream between the content stream and the page, so that a prefix of the right length puts one of them where the other reading of H falls.
const interleavedObjects = (hintOffset: number): ReadonlyArray<TestObject> => [
  { number: 9, body: `<</Linearized 1/L 999/H[${String(hintOffset).padStart(10, '0')} 20]>>` },
  catalog,
  pages,
  content,
  hintStream,
  page,
];

// A classic PDF 1.4 file whose update adds one object far above the others, so that no section lists the numbers between.
const sparse = (high: number): Uint8Array =>
  buildPdf(
    [
      { xref: 'classic', objects: [catalog, pages, page, content], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [{ number: high, body: '(high)' }], trailer: '/Root 1 0 R' },
    ],
    { header: '%PDF-1.4' },
  ).bytes;

// How often a full save of a file whose last object is numbered `high` asks shouldStop.
const stopsAsked = (high: number): number => {
  let asked = 0;
  const document = loadDocument(highStream(high), {
    shouldStop: () => {
      asked++;
      return false;
    },
  });
  asked = 0;
  document.save({ mode: 'full' });
  return asked;
};

describe('full rewrite', () => {
  it('covers every object number up to a high one with a compressed cross-reference stream', () => {
    const source = buildPdf([{ xref: 'stream', objects: [catalog, pages, page, content, { number: 10_000, body: '(high)' }], trailer: '/Root 1 0 R' }]).bytes;
    const saved = loadDocument(source).save({ mode: 'full' });
    const output = text(saved.toBytes());
    const reloaded = loadDocument(saved.chunks);
    const reference = pdfReference(10_001, 0);
    const rows = reloaded.decodeStream(reference).data.length / streamRowBytes(reloaded.get(reference));
    expect([
      output.length < 2000,
      output.includes('/Size 10002'),
      output.includes('/Filter/FlateDecode'),
      output.includes('/Index'),
      rows,
      reloaded.get(pdfReference(10_000, 0)),
    ]).toStrictEqual([true, true, true, false, 10_002, { kind: 'string', bytes: latin1Bytes('high'), encoding: 'literal' }]);
  });

  it('covers every object number with a classic table for a classic PDF 1.4 source', () => {
    const saved = loadDocument(sparse(50)).save({ mode: 'full' });
    const output = text(saved.toBytes());
    const unused = output.split('0000000000 65535 f \n').length - 1;
    expect([output.includes('xref\n0 51\n'), unused, loadDocument(saved.chunks).structure.lastSectionKind]).toStrictEqual([true, 46, 'classic']);
  });

  it('writes a PNG Up cross-reference stream when the source header is 1.5 or later or the source used a stream', () => {
    const objects = [catalog, pages, page, content];
    const classicSource = [{ xref: 'classic', objects, trailer: '/Root 1 0 R' }] as const;
    const streamSource = [{ xref: 'stream', objects, trailer: '/Root 1 0 R' }] as const;
    const hybridSource = [
      ...classicSource,
      { xref: 'hybrid', objects: [], objectStreams: [{ number: 6, members: [{ number: 5, body: '(hidden)' }] }], trailer: '/Root 1 0 R' },
    ] as const;
    // An older stream section under a newer classic one still makes the source a cross-reference stream user.
    const olderStreamSource = [streamSource[0], { xref: 'classic', objects: [{ number: 5, body: '(added)' }], trailer: '/Root 1 0 R' }] as const;
    const predicted = ['stream', pdfInteger(12)];
    expect([
      sectionFormat(classicSource, '%PDF-1.4'),
      sectionFormat(classicSource, '%PDF-1.5'),
      sectionFormat(classicSource, '%PDF-1.7'),
      sectionFormat(streamSource, '%PDF-1.4'),
      sectionFormat(hybridSource, '%PDF-1.4'),
      sectionFormat(hybridSource, '%PDF-1.4', editMember),
      sectionFormat(olderStreamSource, '%PDF-1.4'),
    ]).toStrictEqual([['classic', undefined], predicted, predicted, predicted, predicted, predicted, predicted]);
  });

  it('raises a header below 1.5 when it writes a cross-reference stream, and reports it', () => {
    const objects = [catalog, pages, page, content];
    expect([
      headerAndWarnings([{ xref: 'stream', objects, trailer: '/Root 1 0 R' }], '%PDF-1.4'),
      headerAndWarnings([{ xref: 'stream', objects, trailer: '/Root 1 0 R' }], '%PDF-1.6'),
      headerAndWarnings([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }], '%PDF-1.3'),
    ]).toStrictEqual([
      ['%PDF-1.5', ['version-raised']],
      ['%PDF-1.6', []],
      ['%PDF-1.3', []],
    ]);
  });

  // sparse(high) uses the numbers 0 to 4 and high, so its table holds high - 5 entries for unused numbers.
  it('refuses a classic table that would hold more entries for unused numbers than the limit allows', () => {
    const highString = { kind: 'string', bytes: latin1Bytes('high'), encoding: 'literal' } as const;
    const atLimit = loadDocument(sparse(1000)).save({ mode: 'full', maxTableGapEntries: 995 });
    expect(loadDocument(atLimit.chunks).get(pdfReference(1000, 0))).toStrictEqual(highString);
    const overLimit = (): void => {
      loadDocument(sparse(1000)).save({ mode: 'full', maxTableGapEntries: 994 });
    };
    expect(overLimit).toThrow(ResourceLimitError);
    expect(overLimit).toThrow(expect.objectContaining({ reason: 'max-table-gap-entries' }));
    // The documented default is 100,000.
    const atDefault = loadDocument(sparse(100_005)).save({ mode: 'full' });
    expect(loadDocument(atDefault.chunks).get(pdfReference(100_005, 0))).toStrictEqual(highString);
    const overDefault = (): void => {
      loadDocument(sparse(100_006)).save({ mode: 'full' });
    };
    expect(overDefault).toThrow(ResourceLimitError);
    expect(overDefault).toThrow(expect.objectContaining({ reason: 'max-table-gap-entries' }));
  });

  it('refuses a cross-reference stream that would hold more entries for unused numbers than the limit allows', () => {
    const start = performance.now();
    expect(() => loadDocument(highStream(2_147_483_646)).save({ mode: 'full' })).toThrow(ResourceLimitError);
    expect(() => loadDocument(highStream(2_147_483_646)).save({ mode: 'full' })).toThrow(expect.objectContaining({ reason: 'max-generated-xref-entries' }));
    expect(performance.now() - start).toBeLessThan(1000);
    // highStream(1000) uses the numbers 0 to 4 and 1000, and the rewrite numbers its cross-reference stream 1001, so 995 numbers are unused.
    const overLimit = (): void => {
      loadDocument(highStream(1000)).save({ mode: 'full', maxGeneratedXrefEntries: 994 });
    };
    expect(overLimit).toThrow(ResourceLimitError);
    expect(overLimit).toThrow(expect.objectContaining({ reason: 'max-generated-xref-entries' }));
    const raised = loadDocument(highStream(1000)).save({ mode: 'full', maxGeneratedXrefEntries: 995 });
    expect(loadDocument(raised.chunks).get(pdfReference(1000, 0))).toStrictEqual({ kind: 'string', bytes: latin1Bytes('high'), encoding: 'literal' });
  });

  // The rewrite numbers its cross-reference stream one above the highest number it writes, so a file that uses object 2147483647 would need object 2147483648; the source's own cross-reference streams are left out and take no number.
  it('asks to stop while it writes entries for unused numbers', () => {
    // At the start, after three pieces of 10,922 rows of 6 bytes, and as the charge for the 39,995 unused numbers passes a multiple of 65,536.
    expect([stopsAsked(5), stopsAsked(40_000)]).toStrictEqual([1, 5]);
  });

  it.each([
    ['cross-reference stream', highStream],
    ['classic table', sparse],
  ])('charges 32 for each unused number in a %s and refuses the save one byte under its charge', (_, source) => {
    const charged = (high: number): number => {
      const document = loadDocument(source(high));
      return withDocumentOperation(document, () => {
        document.save({ mode: 'full' });
        return currentMeter().used;
      });
    };
    const charge = charged(2005);
    expect(charge - charged(1005)).toBe(1000 * 32);
    const under = (maxProcessedBytes: number): LoadedDocument =>
      loadDocument(source(2005), { maxProcessedBytes, maxLoadProcessedBytes: Number.MAX_SAFE_INTEGER });
    expect(under(charge).save({ mode: 'full' }).mode).toBe('full');
    expect(() => under(charge - 1).save({ mode: 'full' })).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('refuses a cross-reference stream numbered above 2147483647 and rewrites a file whose own cross-reference stream has that number', () => {
    expect(() => loadDocument(highStream(2_147_483_647)).save({ mode: 'full' })).toThrow(InvalidArgumentError);
    expect(() => loadDocument(highStream(2_147_483_647)).save({ mode: 'full' })).toThrow(expect.objectContaining({ reason: 'object-number-limit' }));
    const own = buildPdf([{ xref: 'stream', objects: [catalog, pages, page, content], trailer: '/Root 1 0 R', xrefStreamNumber: 2_147_483_647 }]);
    const reloaded = loadDocument(loadDocument(own.bytes).save({ mode: 'full' }).toBytes());
    expect([reloaded.structure.status, reloaded.warnings, reloaded.structure.trailer.get(pdfName('Size').bytes)]).toStrictEqual(['intact', [], pdfInteger(6)]);
  });

  it.runIf(inject('runtime') === 'node')(
    'covers eight million object numbers in a small cross-reference stream',
    () => {
      const source = buildPdf([
        { xref: 'stream', objects: [catalog, pages, page, content, { number: 8_000_000, body: '(high)' }], trailer: '/Root 1 0 R' },
      ]).bytes;
      const start = performance.now();
      const saved = loadDocument(source).save({ mode: 'full' });
      const elapsed = performance.now() - start;
      const bytes = saved.toBytes();
      expect([bytes.length < 256 * 1024, elapsed < 20_000, loadDocument(saved.chunks).get(pdfReference(8_000_000, 0)).kind]).toStrictEqual([
        true,
        true,
        'string',
      ]);
    },
    30_000,
  );

  it('sets Size from objects retained after dropping a cross-reference stream', () => {
    const source = buildPdf([{ xref: 'stream', objects: [catalog, pages, page, content], trailer: '/Root 1 0 R', xrefStreamNumber: 10 }]).bytes;
    const output = text(loadDocument(source).save({ mode: 'full' }).toBytes());
    // Objects 1 to 4, and the rewrite's own cross-reference stream as object 5.
    expect(output).toMatch(/\/Size 6[^0-9]/u);
  });

  it('copies unchanged objects as one run, keeping their numbers', () => {
    const source = classic([catalog, pages, page, content, { number: 7, body: '(seven)' }]);
    const saved = loadDocument(source).save({ mode: 'full' });
    const output = text(saved.toBytes());
    const reloaded = loadDocument(saved.chunks);
    expect([saved.mode, saved.chunks.filter(chunk => chunk.buffer === source.buffer).length, reloaded.structure.status]).toStrictEqual(['full', 1, 'intact']);
    expect(output).toContain('1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n');
    expect([reloaded.get(pdfReference(7, 0)), reloaded.structure.lastSectionKind]).toStrictEqual([
      { kind: 'string', bytes: latin1Bytes('seven'), encoding: 'literal' },
      'classic',
    ]);
  });

  it('copies an unchanged object whole when another unchanged object starts inside it, and continues the run after it', () => {
    // Object 7's data holds a header for object 8, which the entry for object 8 names; object 9 follows object 7 and the source's own copy of 8 comes last.
    const data = 'aaa\n8 0 obj\n(inner)\nendobj\nbbb';
    const built = buildPdf([
      {
        xref: 'classic',
        objects: [catalog, pages, page, content, { number: 7, body: streamBody('', data) }, { number: 9, body: '(nine)' }, { number: 8, body: '(outer)' }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const seven = built.offsets.get(7) ?? 0;
    const inner = seven + built.text.slice(seven).indexOf('8 0 obj');
    const entry = `${String(built.offsets.get(8) ?? 0).padStart(10, '0')} 00000 n \n`;
    const source = latin1Bytes(built.text.replace(entry, `${String(inner).padStart(10, '0')} 00000 n \n`));
    const document = loadDocument(source);
    const innerString = { kind: 'string', bytes: latin1Bytes('inner'), encoding: 'literal' } as const;
    const before = [document.structure.status, document.get(pdfReference(8, 0))];
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    const seventh = reloaded.get(pdfReference(7, 0));
    expect([
      before,
      saved.chunks.filter(chunk => chunk.buffer === source.buffer).length,
      reloaded.structure.status,
      reloaded.warnings.map(warning => warning.code),
      seventh.kind === 'stream' ? latin1Text(contiguousStreamBytes(seventh.data)) : seventh.kind,
      reloaded.get(pdfReference(8, 0)),
      reloaded.get(pdfReference(9, 0)),
    ]).toStrictEqual([['intact', innerString], 1, 'intact', [], data, innerString, { kind: 'string', bytes: latin1Bytes('nine'), encoding: 'literal' }]);
  });

  it('copies an unchanged object whole when it starts inside another unchanged object and ends after it', () => {
    // Object 8 starts in object 7's data and its string runs past object 7's endobj.
    const data = 'aaa\n8 0 obj\n(';
    const built = buildPdf([
      {
        xref: 'classic',
        objects: [catalog, pages, page, content, { number: 7, body: `${streamBody('', data)}\nendobj\nx)` }, { number: 8, body: '(outer)' }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const seven = built.offsets.get(7) ?? 0;
    const inner = seven + built.text.slice(seven).indexOf('8 0 obj');
    const entry = `${String(built.offsets.get(8) ?? 0).padStart(10, '0')} 00000 n \n`;
    const source = latin1Bytes(built.text.replace(entry, `${String(inner).padStart(10, '0')} 00000 n \n`));
    const document = loadDocument(source);
    const spanning = { kind: 'string', bytes: latin1Bytes('\nendstream\nendobj\nx'), encoding: 'literal' } as const;
    const before = [document.structure.status, document.get(pdfReference(8, 0))];
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    const seventh = reloaded.get(pdfReference(7, 0));
    expect([
      before,
      reloaded.structure.status,
      reloaded.warnings.map(warning => warning.code),
      seventh.kind === 'stream' ? latin1Text(contiguousStreamBytes(seventh.data)) : seventh.kind,
      reloaded.get(pdfReference(8, 0)),
    ]).toStrictEqual([['intact', spanning], 'intact', [], data, spanning]);
  });

  it('writes integers beyond the range pdfInteger accepts that an edit copies from the file', () => {
    const document = loadDocument(classic([catalog, pages, page, content, { number: 5, body: '<</A 2147483648/B -2147483648/C 9007199254740991>>' }]));
    const copy = document.object(document.get(pdfReference(5, 0)));
    const reloaded = loadDocument(document.save({ mode: 'full' }).toBytes());
    const entries = reloaded.get(copy);
    expect(entries.kind === 'dictionary' ? [...entries.entries.entries()].map(([key, value]) => [text(key), value]) : []).toStrictEqual([
      ['A', { kind: 'integer', value: 2_147_483_648 }],
      ['B', { kind: 'integer', value: -2_147_483_648 }],
      ['C', { kind: 'integer', value: Number.MAX_SAFE_INTEGER }],
    ]);
  });

  it('writes changed and repaired objects after the runs and frees deleted ones', () => {
    const source = classic([catalog, pages, page, { number: 4, body: '<</Length 99>>\nstream\n0 0 m 10 10 l S\nendstream' }, { number: 7, body: '(seven)' }]);
    const document = loadDocument(source);
    document.page(0).setBox('TrimBox', rect(pt(10), pt(10), pt(100), pt(100)));
    document.delete(pdfReference(7, 0));
    const saved = document.save({ mode: 'full' });
    const output = text(saved.toBytes());
    expect(output).toContain(
      '3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792.0]/Contents 4 0 R/Resources<<>>/TrimBox[10 10 100 100]>>\nendobj\n4 0 obj\n<</Length 15>>\nstream\n0 0 m 10 10 l S\nendstream\nendobj\n',
    );
    const reloaded = loadDocument(saved.chunks);
    reloaded.get(pdfReference(4, 0));
    expect([reloaded.warnings, reloaded.get(pdfReference(7, 0)), output]).toStrictEqual([
      [],
      { kind: 'null' },
      expect.stringMatching(/xref\n0 8\n0000000005 65535 f \n(?:.*\n){6}0000000000 00001 f \ntrailer/u),
    ]);
  });

  it('keeps untouched object streams and unpacks touched ones', () => {
    const source = buildPdf([
      {
        xref: 'stream',
        objects: [catalog],
        objectStreams: [
          { number: 5, members: [pages, page] },
          {
            number: 6,
            members: [
              { number: 8, body: '(eight)' },
              { number: 9, body: '(nine)' },
            ],
          },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const document = loadDocument(source);
    document.set(pdfReference(9, 0), pdfName('Changed'));
    const saved = document.save({ mode: 'full' });
    const output = text(saved.toBytes());
    const reloaded = loadDocument(saved.chunks);
    expect([
      /\n5 0 obj\n/u.test(output),
      /\n6 0 obj\n/u.test(output),
      output.includes('8 0 obj\n(eight)\nendobj'),
      reloaded.structure.lastSectionKind,
    ]).toStrictEqual([true, false, true, 'stream']);
    expect([reloaded.pageCount, reloaded.get(pdfReference(9, 0)), reloaded.get(pdfReference(6, 0))]).toStrictEqual([1, pdfName('Changed'), { kind: 'null' }]);
  });

  it('keeps an object that reuses the number of an older cross-reference stream', () => {
    const source = buildPdf([
      { xref: 'stream', objects: [catalog, pages, page, content], trailer: '/Root 1 0 R', xrefStreamNumber: 9 },
      { xref: 'stream', objects: [{ number: 9, body: '(reused)' }], trailer: '/Root 1 0 R', xrefStreamNumber: 10 },
    ]).bytes;
    const reloaded = loadDocument(loadDocument(source).save({ mode: 'full' }).chunks);
    expect(reloaded.get(pdfReference(9, 0))).toStrictEqual({ kind: 'string', bytes: latin1Bytes('reused'), encoding: 'literal' });
  });

  it('unpacks an object stream whose member was replaced by a later copy', () => {
    const source = buildPdf([
      {
        xref: 'stream',
        objects: [catalog],
        objectStreams: [{ number: 5, members: [pages, { ...page, body: page.body.replace('612', '200') }] }],
        trailer: '/Root 1 0 R',
      },
      { xref: 'stream', objects: [page, content], trailer: '/Root 1 0 R' },
    ]).bytes;
    const output = text(loadDocument(source).save({ mode: 'full' }).toBytes());
    expect([output.includes('/Type/ObjStm'), output.includes('MediaBox[0 0 200'), /\n2 0 obj\n/u.test(output)]).toStrictEqual([false, false, true]);
  });

  it('drops the linearization dictionary and the hint stream its H entry names, with a warning', () => {
    // ISO 32000-1:2008, Annex F, Table F.1: the first element of H is the offset of the primary hint stream.
    const draft = buildPdf([{ xref: 'classic', objects: linearizedObjects(0), trailer: '/Root 1 0 R' }]);
    const linearized = buildPdf([{ xref: 'classic', objects: linearizedObjects(draft.offsets.get(10) ?? 0), trailer: '/Root 1 0 R' }]);
    const document = loadDocument(linearized.bytes);
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    expect([
      document.structure.linearized,
      document.get(pdfReference(10, 0)).kind,
      saved.warnings.map(warning => warning.code),
      reloaded.get(pdfReference(9, 0)),
      reloaded.get(pdfReference(10, 0)),
      reloaded.pageCount,
      reloaded.structure.status,
    ]).toStrictEqual([true, 'stream', ['linearization-removed'], { kind: 'null' }, { kind: 'null' }, 1, 'intact']);
  });

  it('keeps the content stream that a wrong H entry names, with the hint stream', () => {
    const draft = buildPdf([{ xref: 'classic', objects: linearizedObjects(0), trailer: '/Root 1 0 R' }]);
    const document = loadDocument(
      buildPdf([{ xref: 'classic', objects: linearizedObjects(draft.offsets.get(content.number) ?? 0), trailer: '/Root 1 0 R' }]).bytes,
    );
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    expect([
      document.structure.linearized,
      saved.warnings.map(warning => warning.code),
      reloaded.get(pdfReference(9, 0)),
      deepEqual(reloaded.get(pdfReference(content.number, 0)), document.get(pdfReference(content.number, 0)), 'strict'),
      reloaded.get(pdfReference(10, 0)).kind,
    ]).toStrictEqual([true, ['linearization-removed'], { kind: 'null' }, true, 'stream']);
  });

  // The loader reads offsets relative to a header that bytes precede, or else as absolute offsets; the hint stream is found under either reading of H.
  it.each([
    ['relative to the header', 'relative', 4],
    ['from the start of the file', 'absolute', 0],
  ] as const)('drops the hint stream of a linearized file with bytes before its header, with offsets %s', (_, offsets, shift) => {
    const prefix = offsets === 'absolute' ? 'JUNK' : '';
    const draft = buildPdf([{ xref: 'classic', objects: linearizedObjects(0), trailer: '/Root 1 0 R' }], { prefix });
    const linearized = buildPdf([{ xref: 'classic', objects: linearizedObjects(draft.offsets.get(10) ?? 0), trailer: '/Root 1 0 R' }], { prefix });
    const document = loadDocument(latin1Bytes(offsets === 'absolute' ? linearized.text : `JUNK${linearized.text}`));
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    expect([
      document.structure.headerOffset,
      internalsOf(document)?.base?.shift,
      document.structure.linearized,
      document.get(pdfReference(10, 0)).kind,
      saved.warnings.map(warning => warning.code),
      reloaded.get(pdfReference(9, 0)),
      reloaded.get(pdfReference(10, 0)),
      reloaded.structure.status,
    ]).toStrictEqual([4, shift, true, 'stream', ['linearization-removed', 'junk-dropped'], { kind: 'null' }, { kind: 'null' }, 'intact']);
  });

  // When bytes precede the header, H may count from the start of the file or, like the sections, from the header; a live object that the other reading names is kept.
  it.each([
    ['from the start of the file, with the page where the header-relative reading falls', 'absolute', 3],
    ['from the header, with the content stream where the absolute reading falls', 'relative', 4],
  ] as const)('keeps a live object at the other reading of H in a linearized file with bytes before its header, with H counted %s', (_, reading, victim) => {
    const draft = buildPdf([{ xref: 'classic', objects: interleavedObjects(0), trailer: '/Root 1 0 R' }]);
    const hint = draft.offsets.get(10) ?? 0;
    const prefixLength = reading === 'absolute' ? (draft.offsets.get(3) ?? 0) - hint : hint - (draft.offsets.get(4) ?? 0);
    const linearized = buildPdf([
      { xref: 'classic', objects: interleavedObjects(reading === 'absolute' ? hint + prefixLength : hint), trailer: '/Root 1 0 R' },
    ]);
    const document = loadDocument(latin1Bytes(`${'J'.repeat(prefixLength)}${linearized.text}`));
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    expect([
      prefixLength > 0,
      document.structure.headerOffset,
      internalsOf(document)?.base?.shift,
      document.structure.linearized,
      document.get(pdfReference(10, 0)).kind,
      saved.warnings.map(warning => warning.code),
      deepEqual(reloaded.get(pdfReference(victim, 0)), document.get(pdfReference(victim, 0)), 'strict'),
      reloaded.get(pdfReference(10, 0)),
      reloaded.pageCount,
      reloaded.structure.status,
    ]).toStrictEqual([true, prefixLength, prefixLength, true, 'stream', ['linearization-removed', 'junk-dropped'], true, { kind: 'null' }, 1, 'intact']);
  });

  it.each([
    ['bytes before the header', 'JUNK', '', ['junk-dropped']],
    ['bytes after the last %%EOF', '', 'garbage', ['junk-dropped']],
    ['white space after the last %%EOF', '', '\n\n  ', []],
    ['nothing around the file', '', '', []],
  ] as const)('reports junk around the file only when it is not white space: %s', (_, prefix, suffix, codes) => {
    const source = buildPdf([{ xref: 'classic', objects: [catalog, pages, page, content], trailer: '/Root 1 0 R' }], { prefix });
    const saved = loadDocument(latin1Bytes(`${source.text}${suffix}`)).save({ mode: 'full' });
    expect([
      saved.warnings.map(warning => warning.code),
      text(saved.toBytes()).startsWith('%PDF-1.7\n'),
      loadDocument(saved.chunks).structure.status,
    ]).toStrictEqual([codes, true, 'intact']);
  });

  it('keeps the first file identifier, derives the second from the contents, and adds none to a file without one', () => {
    const withId = classic([catalog, pages, page, content], `/Root 1 0 R/ID[<${'aa'.repeat(16)}><${'bb'.repeat(16)}>]`);
    const unedited = identifierOf(loadDocument(withId).save({ mode: 'full' }).chunks);
    const again = identifierOf(loadDocument(withId).save({ mode: 'full' }).chunks);
    const editedDocument = loadDocument(withId);
    editedDocument.set(pdfReference(4, 0), pdfInteger(4));
    const edited = identifierOf(editedDocument.save({ mode: 'full' }).chunks);
    const withoutId = loadDocument(classic([catalog, pages, page, content])).save({ mode: 'full' });
    expect([unedited?.[0], edited?.[0], again, identifierOf(withoutId.chunks), text(withoutId.toBytes()).includes('/ID')]).toStrictEqual([
      'aa'.repeat(16),
      'aa'.repeat(16),
      unedited,
      undefined,
      false,
    ]);
    // ISO 32000-1:2008, 14.4: the second identifier changes with the contents, so it is neither the source's nor shared by different contents.
    expect(new Set([unedited?.[1], edited?.[1], 'bb'.repeat(16)]).size).toBe(3);
    expect([unedited?.[1], edited?.[1]]).toStrictEqual([expect.stringMatching(/^[0-9a-f]{32}$/u), expect.stringMatching(/^[0-9a-f]{32}$/u)]);
  });

  it('keeps trailer entries that begin with ID', () => {
    const seeded = text(
      loadDocument(classic([catalog, pages, page, content], '/Root 1 0 R/IDSeed(keep)'))
        .save({ mode: 'full' })
        .toBytes(),
    );
    expect(seeded).toMatch(/\ntrailer\n<<\/Size 5\/Root 1 0 R\/IDSeed\(keep\)>>/u);
  });

  it('writes one cross-reference stream, without the old one or its stream keys, for a reconstruction that adopted its dictionary as the trailer', () => {
    const stream = buildPdf([{ xref: 'stream', objects: [catalog, pages, page, content], trailer: '/Root 1 0 R' }]).text.replace(
      /startxref\n\d+/u,
      'startxref\n3',
    );
    const document = loadDocument(latin1Bytes(stream));
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    // The source's stream describes the source's offsets, so the object startxref names is the only one of Type XRef.
    const written = text(saved.toBytes());
    expect([...written.matchAll(/\d+ 0 obj\n<<\/Type\/XRef/gu)].map(match => match.index)).toStrictEqual([Number(/startxref\n(\d+)/u.exec(written)?.[1])]);
    // ISO 32000-1:2008, 7.5.8.2, Table 17: the new stream has its own stream keys and uses the default Index.
    expect([
      document.structure.status,
      document.structure.lastSectionKind,
      keyNames(reloaded.structure.trailer),
      reloaded.structure.status,
      reloaded.warnings,
    ]).toStrictEqual(['reconstructed', undefined, ['Type', 'Size', 'Root', 'W', 'Filter', 'DecodeParms', 'Length'], 'intact', []]);
  });

  it('rewrites a reconstructed file by default', () => {
    const damaged = text(classic([catalog, pages, page, content])).replace(/startxref\n\d+/u, 'startxref\n3');
    const document = loadDocument(latin1Bytes(damaged));
    const saved = document.save();
    expect([document.structure.status, saved.mode, loadDocument(saved.chunks).structure.status]).toStrictEqual(['reconstructed', 'full', 'intact']);
  });

  it('reports an unreadable object discarded during reconstruction in the save warnings', () => {
    const source = buildPdf([{ xref: 'classic', objects: [catalog, pages, page, content, { number: 5, body: '<zz>' }], trailer: '/Root 1 0 R' }]);
    const damaged = source.text.replace(/startxref\n\d+/u, 'startxref\n3');
    const document = loadDocument(latin1Bytes(damaged));
    expect(document.warnings.map(warning => warning.code)).toContain('recovery-unreadable-object');
    expect(document.save().warnings.map(warning => [warning.code, warning.objectNumber])).toContainEqual(['recovery-object-dropped', 5]);
  });

  it('writes trailer changes into the rewritten trailer', () => {
    const document = loadDocument(classic([catalog, pages, page, content, { number: 5, body: '<</Producer(new)>>' }], '/Root 1 0 R/Info 9 0 R/Private(gone)'));
    const edited = internalsOf(document)?.objects;
    edited?.setTrailerEntry(pdfName('Info').bytes, pdfReference(5, 0));
    edited?.setTrailerEntry(pdfName('Private').bytes, undefined);
    expect(text(document.save({ mode: 'full' }).toBytes())).toMatch(/\ntrailer\n<<\/Size 6\/Root 1 0 R\/Info 5 0 R>>\nstartxref/u);
  });

  // Object 7 is replaced by bytes of its own length and its entry by an unused one, so the gap between objects 4 and 8 is a newline and those bytes.
  // The gap runs from the end of endobj to the next header: one newline, then 16 bytes of header and endobj lines around the filler body.
  it.each([
    ['4,096 bytes of white space', 1, 4096 - 17, (length: number): string => ' '.repeat(length)],
    ['4,097 bytes of white space', 2, 4097 - 17, (length: number): string => ' '.repeat(length)],
    ['a comment line', 1, 10, (length: number): string => `%${'c'.repeat(length - 2)}\n`],
    ['bytes that are not white space or a comment', 2, 10, (length: number): string => `junk${' '.repeat(length - 4)}`],
  ])('counts the runs of source bytes copied for unchanged objects separated by %s: %i', (_, runs, bodyLength, filler) => {
    const source = buildPdf([
      {
        xref: 'classic',
        objects: [catalog, pages, page, content, { number: 7, body: 'x'.repeat(bodyLength) }, { number: 8, body: '(eight)' }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const start = source.offsets.get(7) ?? 0;
    const end = source.offsets.get(8) ?? 0;
    const entry = `${String(start).padStart(10, '0')} 00000 n \n`;
    const bytes = latin1Bytes(`${source.text.slice(0, start)}${filler(end - start)}${source.text.slice(end)}`.replace(entry, '0000000000 65535 f \n'));
    const document = loadDocument(bytes);
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    expect([
      document.structure.status,
      saved.chunks.filter(chunk => chunk.buffer === bytes.buffer).length,
      reloaded.structure.status,
      reloaded.warnings,
      reloaded.get(pdfReference(8, 0)),
      reloaded.pageCount,
    ]).toStrictEqual(['intact', runs, 'intact', [], { kind: 'string', bytes: latin1Bytes('eight'), encoding: 'literal' }, 1]);
  });

  it('unpacks every object stream of a reconstructed file', () => {
    const source = buildPdf([{ xref: 'stream', objects: [catalog, content], objectStreams: [{ number: 5, members: [pages, page] }], trailer: '/Root 1 0 R' }]);
    const document = loadDocument(latin1Bytes(source.text.replace(/startxref\n\d+/u, 'startxref\n3')));
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    expect([
      document.structure.status,
      text(saved.toBytes()).includes('/Type/ObjStm'),
      reloaded.structure.status,
      reloaded.pageCount,
      reloaded.page(0).boxes().MediaBox.rect,
    ]).toStrictEqual(['reconstructed', false, 'intact', 1, [0, 0, 612, 792]]);
  });

  it('streams a produced object through a full rewrite with an indirect Length the reload accepts', async () => {
    const document = loadDocument(classic([catalog, pages, page, content, { number: 5, body: '(placeholder)' }]));
    const edited = internalsOf(document)?.objects;
    if (edited === undefined) {
      throw new Error('missing document internals');
    }
    edited.setProduced(pdfReference(5, 0), new PdfDictionaryEntries([[pdfName('Type').bytes, pdfName('Example')]]), function* () {
      yield latin1Bytes('first');
      yield latin1Bytes('second');
    });
    const parts: Array<Uint8Array> = [];
    for await (const part of document.save({ mode: 'full' }).toStream()) {
      parts.push(part);
    }
    const reloaded = loadDocument(parts);
    const value = reloaded.get(pdfReference(5, 0));
    // A wrong Length would be recovered from endstream with a warning, so a clean reload is what shows the Length object is right.
    expect([
      reloaded.structure.status,
      reloaded.warnings,
      value.kind === 'stream' ? [latin1Text(contiguousStreamBytes(value.data)), value.dictionary.get(pdfName('Length').bytes)?.kind] : value.kind,
    ]).toStrictEqual(['intact', [], ['firstsecond', 'reference']]);
  });

  // ISO 32000-1:2008, 14.4: the derived second identifier hashes the written body, produced stream included, so the digest also pins that hash.
  it.each([
    ['derives its identifier', `/Root 1 0 R/ID[<${'aa'.repeat(16)}><${'bb'.repeat(16)}>]`, 'preserve', '66b3c88b1db57c22acf1f5189cb78e55'],
    ['derives its identifier and packs objects', `/Root 1 0 R/ID[<${'aa'.repeat(16)}><${'bb'.repeat(16)}>]`, 'generate', 'f29098646a605958d70095d2ebfd5437'],
    ['has no identifier', '/Root 1 0 R', 'preserve', '4655259cd8e19540aa532da04118e8eb'],
  ] as const)('generates a produced stream once while saving a source that %s, and once more for each read', (_, trailer, objectStreams, digest) => {
    const document = loadDocument(classic([catalog, pages, page, content, { number: 5, body: '(placeholder)' }], trailer));
    const edited = internalsOf(document)?.objects;
    if (edited === undefined) {
      throw new Error('missing document internals');
    }
    let generated = 0;
    edited.setProduced(pdfReference(5, 0), new PdfDictionaryEntries([[pdfName('Type').bytes, pdfName('Example')]]), function* () {
      generated++;
      yield latin1Bytes('first');
      yield latin1Bytes('second');
    });
    const saved = document.save({ mode: 'full', objectStreams });
    const whileSaving = generated;
    const bytes = saved.toBytes();
    expect([whileSaving, generated, hex(md5(bytes))]).toStrictEqual([1, 2, digest]);
  });

  const ID = `/ID[<${'aa'.repeat(16)}><${'bb'.repeat(16)}>]`;
  // A far object puts the cross-reference stream past the reader cutoff, so the packed layout is discarded and the save writes the preserve layout instead. A stream is generated again in that layout only to hash it for a derived identifier (ISO 32000-1:2008, 14.4).
  it.each([
    ['classic', 'derives its identifier', ID, 'derive', 2, 'a'.repeat(32), '9431ea4a3fafb3b4c85b84503dfbec53'],
    ['classic', 'has no identifier', '', 'derive', 1, undefined, '5f374a81d649c5c507526903fa9132b2'],
    ['classic', 'is given an identifier', ID, 'given', 1, 'c'.repeat(32), '099469dc3a6bb521e6fc62da43b796a1'],
    ['stream', 'derives its identifier', ID, 'derive', 2, 'a'.repeat(32), '278c6be606e180a50b156df97fd1a5e5'],
    ['stream', 'has no identifier', '', 'derive', 1, undefined, 'bda096c2f31a5584432372387c99dc24'],
  ] as const)('writes the preserve layout when packing a %s source that %s falls back', (xref, _, id, fileIdentifier, whileSaving, first, digest) => {
    const trailer = `/Root 1 0 R${id}`;
    const source = buildPdf(
      [
        { xref, objects: [catalog, pages, page, content, { number: 5, body: '(placeholder)' }], trailer },
        { xref, objects: [{ number: 300, body: '(far)' }], trailer },
      ],
      { header: '%PDF-1.5' },
    ).bytes;
    const save = (objectStreams: 'generate' | 'preserve') => {
      const document = loadDocument(source);
      const edited = internalsOf(document)?.objects;
      if (edited === undefined) {
        throw new Error('missing document internals');
      }
      let generated = 0;
      edited.setProduced(pdfReference(5, 0), new PdfDictionaryEntries([[pdfName('Type').bytes, pdfName('Example')]]), function* () {
        generated++;
        yield latin1Bytes('first');
        yield latin1Bytes('second');
      });
      const saved = document.save({
        mode: 'full',
        objectStreams,
        fileIdentifier: fileIdentifier === 'given' ? [new Uint8Array(16).fill(0xcc), new Uint8Array(16).fill(0xdd)] : 'derive',
      });
      const counted = generated;
      return { saved, counted, bytes: saved.toBytes() };
    };
    const fallback = save('generate');
    const preserved = save('preserve');
    expect([
      fallback.saved.warnings.map(warning => warning.code),
      fallback.counted,
      identifierOf([fallback.bytes])?.[0],
      hex(md5(fallback.bytes)),
    ]).toStrictEqual([['object-streams-skipped'], whileSaving, first, digest]);
    expect(fallback.bytes).toStrictEqual(preserved.bytes);
  });

  // ISO 32000-1:2008, 7.5.4: entry 0 heads the free list with generation 65,535, and a generation that reaches 65,535 is not incremented.
  it.each([
    ['nothing is free', [], undefined, /\nxref\n0 5\n0000000000 65535 f \n(?:\d{10} 00000 n \n){4}trailer\n/u],
    [
      'an object with generation 65,535 is deleted',
      [{ number: 5, generation: 65_535, body: '(last use)' }],
      5,
      /\nxref\n0 6\n0000000005 65535 f \n(?:\d{10} 00000 n \n){4}0000000000 65535 f \ntrailer\n/u,
    ],
  ] as const)('writes the free list when %s', (_, extra, deleted, table) => {
    const document = loadDocument(classic([catalog, pages, page, content, ...extra]));
    if (deleted !== undefined) {
      document.delete(pdfReference(deleted, 65_535));
    }
    expect(text(document.save({ mode: 'full' }).toBytes())).toMatch(table);
  });

  // ISO 32000-1:2008, 7.5.4: "The maximum generation number is 65,535", so a free entry read with a higher generation, or an in-use entry at offset 0 freed as it is read, is written with 65,535, at which it is never reused, and its classic entry stays 20 bytes long.
  it.each([
    [65_535, 'f'],
    [65_536, 'f'],
    [4_294_967_295, 'f'],
    [4_294_967_295, 'n'],
  ])('writes an entry read with generation %i and type %s at generation 65,535', (generation, type) => {
    const source = buildPdf([{ xref: 'classic', objects: [catalog, pages, page, content, { number: 5, body: 'null' }], trailer: '/Root 1 0 R' }], {
      header: '%PDF-1.4',
    });
    const row = `${String(source.offsets.get(5) ?? 0).padStart(10, '0')} 00000 n \n`;
    expect(source.text).toContain(row);
    const document = loadDocument(latin1Bytes(source.text.replace(row, `0000000000 ${String(generation).padStart(5, '0')} ${type} \n`)));
    expect(text(document.save({ mode: 'full' }).toBytes())).toMatch(
      /\nxref\n0 6\n0000000005 65535 f \n(?:\d{10} 00000 n \n){4}0000000000 65535 f \ntrailer\n/u,
    );
  });

  // ISO 32000-1:2008, 7.5.4 gives 65,535 as the maximum generation number, so a table cannot hold the entry of an object read with a higher one.
  it.each([
    [65_535, 'kept', 'classic', '%PDF-1.4', []],
    [65_535, 'edited', 'classic', '%PDF-1.4', []],
    [65_536, 'kept', 'stream', '%PDF-1.5', ['version-raised']],
    [65_536, 'edited', 'stream', '%PDF-1.5', ['version-raised']],
  ] as const)('rewrites an object of generation %i, %s, with a %s section', (generation, use, kind, header, codes) => {
    const reference = { kind: 'reference', objectNumber: 5, generation } as const;
    const source = latin1Text(classic([catalog, pages, page, content, { number: 5, generation: 65_535, body: '(value)' }]));
    const document = loadDocument(latin1Bytes(source.replace('5 65535 obj', `5 ${String(generation)} obj`).replace('65535 n', `${String(generation)} n`)));
    if (use === 'edited') {
      document.set(reference, pdfName('Edited'));
    }
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    expect([
      document.structure.status,
      reloaded.structure.lastSectionKind,
      reloaded.structure.status,
      text(saved.toBytes()).slice(0, 8),
      saved.warnings.map(warning => warning.code),
      reloaded.get(reference),
    ]).toStrictEqual(['intact', kind, 'intact', header, codes, document.get(reference)]);
  });

  // ISO 32000-1:2008, 7.5.4 keeps entry 0 for the head of the free list, whatever the source gives it.
  it.each(['preserve', 'generate'] as const)('leaves out an object numbered 0 with objectStreams %s, read through its entry or recovered', objectStreams => {
    // Object 9 renamed to 0, with the two entries exchanged, and padding that keeps the packed layout.
    const built = classic([catalog, pages, page, content, { number: 5, body: `(${'x'.repeat(500)})` }, { number: 9, body: '(zero)' }]);
    const nine = `${String(latin1Text(built).indexOf('9 0 obj')).padStart(10, '0')} 00000 n \n`;
    const zero = '0000000000 65535 f \n';
    const intact = latin1Text(built).replace(zero, '\0').replace(nine, zero).replace('\0', nine).replace('9 0 obj', '0 0 obj');
    const damaged = intact.replace(/startxref\n\d+/u, 'startxref\n1');
    expect(
      [intact, damaged].map(source => {
        const document = loadDocument(latin1Bytes(source));
        const saved = document.save({ mode: 'full', objectStreams });
        const reloaded = loadDocument(saved.chunks);
        return [
          document.structure.status,
          text(saved.toBytes()).includes('\n0 0 obj'),
          reloaded.structure.status,
          reloaded.pageCount,
          saved.warnings.map(warning => [warning.code, warning.objectNumber]),
        ];
      }),
    ).toStrictEqual([
      ['intact', false, 'intact', 1, objectStreams === 'generate' ? [['version-raised', undefined]] : []],
      ['reconstructed', false, 'intact', 1, [['recovery-object-dropped', 0], ...(objectStreams === 'generate' ? [['version-raised', undefined]] : [])]],
    ]);
  });

  it('writes a PDF 1.7 header for a source whose header names no version', () => {
    const saved = loadDocument(
      buildPdf([{ xref: 'classic', objects: [catalog, pages, page, content], trailer: '/Root 1 0 R' }], { header: '%PDF-' }).bytes,
    ).save({ mode: 'full' });
    expect([text(saved.toBytes()).slice(0, 9), loadDocument(saved.chunks).structure.lastSectionKind]).toStrictEqual(['%PDF-1.7\n', 'stream']);
  });

  it.each([
    ['with', `/Root 1 0 R/ID[<${'11'.repeat(16)}><${'22'.repeat(16)}>]`],
    ['without', '/Root 1 0 R'],
  ])('writes a supplied file identifier as given for a source %s one', (_, trailer) => {
    const saved = loadDocument(classic([catalog, pages, page, content], trailer)).save({
      mode: 'full',
      fileIdentifier: [new Uint8Array(16).fill(0xaa), new Uint8Array(16).fill(0xbb)],
    });
    expect(identifierOf(saved.chunks)).toStrictEqual(['aa'.repeat(16), 'bb'.repeat(16)]);
  });
});

// Sources in each cross-reference format, objects 5 to 9 being free to edit: top-level, in an object stream, and behind a hybrid section.
const editable = [5, 6, 7, 8, 9] as const;
const plain = (numbers: ReadonlyArray<number>): Array<TestObject> => numbers.map(number => ({ number, body: `(object ${String(number)})` }));
const roundTripSources: ReadonlyArray<ReadonlyArray<TestSection>> = [
  [{ xref: 'classic', objects: [catalog, pages, page, content, ...plain(editable)], trailer: '/Root 1 0 R' }],
  [{ xref: 'stream', objects: [catalog, pages, page, content, ...plain(editable)], trailer: '/Root 1 0 R', xrefStreamEncoding: 'flate-up' }],
  [
    {
      xref: 'stream',
      objects: [catalog, content, ...plain([8, 9])],
      objectStreams: [{ number: 10, members: [pages, page, ...plain([5, 6, 7])] }],
      trailer: '/Root 1 0 R',
    },
  ],
  [
    { xref: 'classic', objects: [catalog, pages, page, content, ...plain([5, 6, 7])], trailer: '/Root 1 0 R' },
    { xref: 'hybrid', objects: [], objectStreams: [{ number: 11, members: plain([8, 9]) }], trailer: '/Root 1 0 R' },
  ],
];

const values = fc.oneof(
  fc.integer({ min: -9999, max: 9999 }).map(value => pdfInteger(value)),
  fc.constantFrom('A', 'Changed').map(name => pdfName(name)),
  fc
    .array(
      fc.integer({ min: 0, max: 99 }).map(value => pdfInteger(value)),
      { maxLength: 4 },
    )
    .map(items => pdfArray(items)),
);

const objectEdits = fc.array(fc.record({ operation: fc.constantFrom('set', 'delete', 'add'), target: fc.constantFrom(...editable), value: values }), {
  maxLength: 6,
});

describe('properties', () => {
  it('rewrites any set of edits with prediction so that a reload is intact and reads every object', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...roundTripSources), objectEdits, (sections, changes) => {
        const document = loadDocument(buildPdf(sections).bytes);
        const live = new Set<number>(editable);
        // The page objects, the editable ones and the added ones; the source's cross-reference and object streams describe its layout, which a rewrite does not keep (ISO 32000-1:2008, 7.5.7 and 7.5.8).
        const numbers: Array<number> = [1, 2, 3, 4, ...editable];
        for (const change of changes) {
          if (change.operation === 'add') {
            numbers.push(document.object(change.value).objectNumber);
          } else if (live.has(change.target) && change.operation === 'set') {
            document.set(pdfReference(change.target, 0), change.value);
          } else if (live.has(change.target)) {
            document.delete(pdfReference(change.target, 0));
            live.delete(change.target);
          }
        }
        const saved = document.save({ mode: 'full' });
        const reloaded = loadDocument(saved.chunks);
        expect([
          saved.warnings,
          reloaded.structure.status,
          reloaded.warnings,
          predictor(reloaded.structure.trailer),
          numbers.filter(number => !deepEqual(reloaded.get(pdfReference(number, 0)), document.get(pdfReference(number, 0)), 'strict')),
        ]).toStrictEqual([[], 'intact', [], pdfInteger(12), []]);
      }),
    );
  });
});

const retentionDictionaries = Array.from({ length: 24 }, (_, index) => ({ number: index + 4, body: `<</Number ${String(index)}/Array[1 2]/Name/Foo>>` }));
const retentionRoots = [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
  { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 80 60]/Resources<<>>>>' },
];
const retentionSections = [
  { xref: 'classic', objects: [...retentionRoots, ...retentionDictionaries], trailer: '/Root 1 0 R' },
  { xref: 'stream', objects: retentionRoots, objectStreams: [{ number: 28, members: retentionDictionaries, encoding: 'flate' }], trailer: '/Root 1 0 R' },
] as const satisfies ReadonlyArray<TestSection>;

const isMap = (value: unknown): value is ReadonlyMap<unknown, unknown> => Object.prototype.toString.call(value) === '[object Map]';

// Count parsed and annotated roots owned by the layout after it writes, outside the store and the edits it borrowed.
const retainedValues = (writer: FullRewriter): number => {
  const fields: ReadonlyArray<unknown> = Object.values(writer);
  let count = 0;
  for (const field of fields) {
    const items: ReadonlyArray<unknown> = Array.isArray(field) ? field : isMap(field) ? [...field.values()] : [];
    for (const item of items) {
      if (typeof item === 'object' && item !== null && (('value' in item && item.value !== undefined) || ('node' in item && 'bytes' in item))) {
        count++;
      }
    }
  }
  return count;
};

// A writer that rewrites `document` whole, as a save does, reading the source with at most `maxSourceReadBytes` on each read of a streamed result.
const fullRewriter = (document: LoadedDocument, generate: boolean, maxSourceReadBytes?: number): FullRewriter => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the loaded document has no object store');
  }
  const { objects, structure, base, maxProcessedBytes, maxImageBytes } = internals;
  return new FullRewriter(
    {
      store: objects.store,
      changes: objects.changes,
      trailerChanges: objects.trailerChanges,
      size: objects.size,
      produced: new Map(),
      structure,
      base,
      fractionDigits: 5,
      maxTableGapEntries: 100_000,
      maxGeneratedXrefEntries: 10_000_000,
      fileIdentifier: 'derive',
      warnings: [],
      maxProcessedBytes,
      maxImageBytes,
      maxSourceReadBytes: maxSourceReadBytes ?? internals.maxSourceReadBytes,
      owner: document,
    },
    generate,
  );
};

const rewrite = (section: TestSection, generate: boolean) => {
  const document = loadDocument(buildPdf([section]).bytes, { parsedObjectCacheBytes: 0 });
  document.set(pdfReference(4, 0), pdfInteger(713));
  const writer = fullRewriter(document, generate);
  const saved = withDocumentOperation(document, () => writer.write());
  return { retained: retainedValues(writer), digest: hex(md5(saved.toBytes())) };
};

describe('full rewrite retention', () => {
  it.each([
    ['classic objects', retentionSections[0], 1, '56533ac483565b91704d1041d97143f5'],
    ['unpacked members', retentionSections[1], 24, '2b4100430f766c477e36d4c528ddf8c3'],
  ] as const)('releases parsed originals when packing %s', (_, section, preserved, digest) => {
    const generated = rewrite(section, true);
    expect(generated.digest).toBe(digest);
    expect([rewrite(section, false).retained, generated.retained]).toStrictEqual([preserved, 1]);
  });
});

// Content stream data of 9,000 bytes that differ from their neighbours, whose wrong Length makes the rewrite write the stream again rather than copy it, so that its data reaches the emitter as source stream data.
const pagedData = Array.from({ length: 9000 }, (_, index) => String.fromCharCode(0x61 + ((index * 7) % 26))).join('');
const pagedFile = classic([catalog, pages, page, { number: 4, body: `<</Length 5>>\nstream\n${pagedData}\nendstream` }]);
// The unchanged objects 1 to 3 run from byte 15 to byte 206 of the file, within its first page, and the data from byte 236 to byte 9,236, so a read of it touches three pages of 4,096 bytes.
const PIECES = [
  [15, 191],
  [236, 3860],
  [4096, 4096],
  [8192, 1044],
];

// The file read in pages of 4,096 bytes with two of them cached, logging each read of the source.
const pagedSource = (reads: Array<readonly [number, number]>): RandomAccessSource => ({
  byteLength: pagedFile.length,
  read(offset, target) {
    reads.push([offset, target.length]);
    target.set(pagedFile.subarray(offset, offset + target.length));
    return target.length;
  },
});

// The rewrite of the paged file, with the reads it asks of the source after the write.
const pagedRewrite = (maxSourceReadBytes?: number) => {
  const reads: Array<readonly [number, number]> = [];
  const document = loadDocument(pagedSource(reads), { sourcePageBytes: 4096, sourceCacheBytes: 8192 });
  const saved = withDocumentOperation(document, () => fullRewriter(document, false, maxSourceReadBytes).write());
  reads.length = 0;
  return { reads, saved };
};

// A PDF 1.4 file of `length` bytes read in pages, blank but for a header, three objects and the classic table and trailer that index them at its start (ISO 32000-1:2008, 7.5.4), and startxref at its end.
const longClassic = (length: number): RandomAccessSource => {
  let front = '%PDF-1.4\n';
  let table = 'xref\n0 4\n0000000000 65535 f \n';
  for (const { number, body } of [catalog, pages, { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>' }]) {
    table += `${String(front.length).padStart(10, '0')} 00000 n \n`;
    front += `${String(number)} 0 obj\n${body}\nendobj\n`;
  }
  const end = latin1Bytes(`startxref\n${String(front.length)}\n%%EOF\n`);
  const head = latin1Bytes(`${front}${table}trailer\n<</Size 4/Root 1 0 R>>\n`);
  const start = length - end.length;
  return {
    byteLength: length,
    read(offset, target) {
      target.fill(0x20);
      if (offset < head.length) {
        target.set(head.subarray(offset, offset + target.length));
      }
      const from = Math.max(offset, start);
      if (from < offset + target.length) {
        target.set(end.subarray(from - start, offset + target.length - start), from - offset);
      }
      return target.length;
    },
  };
};

describe('full rewrite of a document read from a RandomAccessSource', () => {
  it('leaves the unchanged objects and rewritten stream data in the source, read again a page at a time on each read of the save and not for its length', () => {
    const fromBytes = loadDocument(pagedFile);
    const expected = withDocumentOperation(fromBytes, () => fullRewriter(fromBytes, false).write());
    const { reads, saved } = pagedRewrite();
    const length = saved.byteLength;
    const afterLength = [...reads];
    const bytes = saved.toBytes();
    const afterBytes = [...reads];
    const chunks = saved.chunks;
    expect([expected.kind, saved.kind, length]).toStrictEqual(['buffered', 'streamed', 9418]);
    expect([bytes, Uint8Array.from(chunks.flatMap(chunk => [...chunk]))]).toStrictEqual([expected.toBytes(), expected.toBytes()]);
    expect([afterLength, afterBytes, reads]).toStrictEqual([[], PIECES, [...PIECES, ...PIECES]]);
  });

  it('gives each read of the save the maxSourceReadBytes it was written with: it fits at the bytes the objects and the data read and not at one byte less', () => {
    const { saved: fits } = pagedRewrite(9191);
    expect(fits.toBytes()).toStrictEqual(pagedRewrite().saved.toBytes());
    const { saved: short } = pagedRewrite(9190);
    expect(() => short.toBytes()).toThrow(ResourceLimitError);
    expect(() => short.toBytes()).toThrow(expect.objectContaining({ reason: 'max-source-read-bytes' }));
  });

  // A table entry holds an offset of at most 9,999,999,999 (ISO 32000-1:2008, 7.5.4), so a source longer than that is written with a cross-reference stream (7.5.8), which needs PDF 1.5.
  it.each([
    [9_999_999_999, [], '%PDF-1.4', 'classic'],
    [10_000_000_000, ['version-raised'], '%PDF-1.5', 'stream'],
  ])('rewrites a PDF 1.4 source of %i bytes with the warnings %j, header %s and a %s section', (length, codes, header, kind) => {
    const saved = loadDocument(longClassic(length)).save({ mode: 'full' });
    const bytes = saved.toBytes();
    const reloaded = loadDocument(bytes);
    expect([
      saved.warnings.map(({ code }) => code),
      latin1Text(bytes.subarray(0, 8)),
      reloaded.structure.status,
      reloaded.structure.sections.map(section => section.kind),
      reloaded.page(0).boxes().MediaBox.rect,
    ]).toStrictEqual([codes, header, 'intact', [kind], [0, 0, 612, 792]]);
  });
});
