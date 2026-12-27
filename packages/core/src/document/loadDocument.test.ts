import type { PdfDirectObject, PdfReference, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from '../object/pdfObject.ts';
import type { PdfObject, ReadonlyPdfObject, ReadonlyPdfObjectWithoutData } from '../object/publicObject.ts';
import type { RandomAccessSource } from '../parse/sourcePages.ts';
import type { TestObject, TestSection } from '../testing/pdfBuilder.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { DocumentLimits, LoadOptions, LoadedDocument, SaveOptions } from './loadDocument.ts';

import * as fc from 'fast-check';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { compareDocuments } from '../compare/compareDocuments.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { EncryptedDocumentError } from '../error/encryptedDocumentError.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { pt } from '../length/length.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReference } from '../object/pdfObject.ts';
import { ownedCopy } from '../object/publicObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { Lexer } from '../parse/lexer.ts';
import { placePage } from '../place/placePage.ts';
import { renderPage } from '../render/renderPage.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { allocatedLengths } from '../testing/allocatedLengths.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { searchedBytes } from '../testing/searchedBytes.ts';
import { seededBytes } from '../testing/seededBytes.ts';
import { segmentReads } from '../testing/segmentReads.ts';

import { createBudget } from './budget.ts';
import { gray } from './color.ts';
import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { rect } from './rect.ts';
import { entry, objectText, pageResource, reload } from './testing/inspectSaved.ts';

const catalog = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };
const pages = { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' };
const base = buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' }]);

const limitedObject = (body: string): TestObject => ({ number: 3, body });

const resourceLimit = (read: () => void): ResourceLimitError | undefined => {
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

describe('file object limits', () => {
  const limits = [
    { body: `[${'1 '.repeat(100)}]`, options: { maxObjectValues: 100 }, reason: 'max-object-values' },
    { body: '/ABCDEFGHIJ', options: { maxTokenBytes: 10 }, reason: 'max-token-bytes' },
    // Above the bytes of the names in any one object the fixtures hold, below those of the string.
    { body: `(${'A'.repeat(1001)})`, options: { maxObjectBytes: 1000 }, reason: 'max-object-bytes' },
  ];
  const root = '/Root 1 0 R';

  describe.each(limits)('$reason', ({ body, options, reason }) => {
    it('limits an indirect object read on demand', () => {
      const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages, limitedObject(body)], trailer: root }]);
      const document = loadDocument(pdf.bytes, options);
      expect(resourceLimit(() => document.get(pdfReference(3, 0)))).toMatchObject({ reason });
    });

    it('limits an object-stream member read on demand or reconstructed', () => {
      const pdf = buildPdf([{ xref: 'stream', objects: [catalog, pages], objectStreams: [{ number: 4, members: [limitedObject(body)] }], trailer: root }]);
      const document = loadDocument(pdf.bytes, options);
      expect(resourceLimit(() => document.get(pdfReference(3, 0)))).toMatchObject({ reason });
      expect(resourceLimit(() => loadDocument(pdf.bytes.subarray(0, pdf.sections[0]), options))).toMatchObject({ reason });
    });

    it.each(['classic', 'stream', 'hybrid'] as const)('limits the %s section dictionary', xref => {
      const pdf = buildPdf([{ xref, objects: [catalog, pages], trailer: `${root}/Extra ${body}` }], { nonConforming: ['original-hybrid'] });
      expect(resourceLimit(() => loadDocument(pdf.bytes, options))).toMatchObject({ reason });
    });

    it('limits the dictionary of the stream a hybrid section names in XRefStm', () => {
      const pdf = buildPdf([{ xref: 'hybrid', objects: [catalog, pages], trailer: root }], { nonConforming: ['original-hybrid'] });
      const extra = `/Extra ${body}`;
      const startxref = `startxref\n${String(pdf.sections[0])}`;
      expect([pdf.text.split('/Type/XRef').length, pdf.text.split(startxref).length]).toStrictEqual([2, 2]);
      const text = pdf.text.replace('/Type/XRef', `/Type/XRef${extra}`).replace(startxref, `startxref\n${String((pdf.sections[0] ?? 0) + extra.length)}`);
      expect(loadDocument(latin1Bytes(text)).structure.status).toBe(loadDocument(pdf.bytes).structure.status);
      expect(resourceLimit(() => loadDocument(latin1Bytes(text), options))).toMatchObject({ reason });
    });

    it('limits a recovery scan of an indirect object', () => {
      const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages, limitedObject(body)], trailer: root }]);
      expect(resourceLimit(() => loadDocument(pdf.bytes.subarray(0, pdf.sections[0]), options))).toMatchObject({ reason });
    });

    it('limits a recovery scan of a trailer without a cross-reference table', () => {
      const pdf = `${base.text.slice(0, base.sections[0])}trailer\n<<${root}/Extra ${body}>>`;
      expect(resourceLimit(() => loadDocument(latin1Bytes(pdf), options))).toMatchObject({ reason });
    });

    it('limits the original of a compressed object edited before its first read', () => {
      const pdf = buildPdf([{ xref: 'stream', objects: [catalog, pages], objectStreams: [{ number: 4, members: [limitedObject(body)] }], trailer: root }]);
      const document = loadDocument(pdf.bytes, options);
      document.set(pdfReference(3, 0), pdfInteger(5));
      expect(resourceLimit(() => document.save({ mode: 'incremental' }))).toMatchObject({ reason });
    });
  });

  it.each(limits)('applies $reason to the reparsed trailer during save and comparison', ({ body, options, reason }) => {
    const extra = `/Extra ${body}`;
    const padding = ' '.repeat(extra.length);
    const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: `${root}${padding}` }]);
    const document = loadDocument(pdf.bytes, options);
    const unchanged = loadDocument(pdf.bytes.slice(), options);
    // Change the trailer bytes in place after loading to exercise the readers of the saved source span.
    const at = pdf.text.indexOf(padding, pdf.sections[0]);
    expect(at).toBeGreaterThan(0);
    pdf.bytes.set(latin1Bytes(extra), at);
    expect(resourceLimit(() => compareDocuments(document, unchanged))).toMatchObject({ reason });
    document.object(pdfInteger(7));
    expect(resourceLimit(() => document.save({ mode: 'incremental' }))).toMatchObject({ reason });
  });

  it.each(limits)('applies $reason to the reparsed page after a box edit', ({ body, options, reason }) => {
    const page = { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 50 50]>>' };
    const parent = { ...pages, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' };
    const extra = buildPdf([{ xref: 'classic', objects: [catalog, pages, { number: 3, body }], trailer: root }]);
    const value = loadDocument(extra.bytes).get(pdfReference(3, 0));
    if (value.kind === 'stream') {
      throw new Error('the fixture must hold a direct object');
    }
    const pdf = buildPdf([{ xref: 'classic', objects: [catalog, parent, page], trailer: root }]);
    const document = loadDocument(pdf.bytes, options);
    const reference = pdfReference(3, 0);
    const original = document.get(reference);
    if (original.kind !== 'dictionary') {
      throw new Error('the fixture must hold a page dictionary');
    }
    original.entries.set(pdfName('Extra').bytes, value);
    document.set(reference, original);
    document.page(0).setBox('TrimBox', rect(pt(5), pt(5), pt(45), pt(45)));
    expect(resourceLimit(() => document.save())).toMatchObject({ reason });
  });

  it('limits tokens in classic table entries and reads an over-long startxref offset as damage', () => {
    const startxref = loadDocument(latin1Bytes(base.text.replace(/startxref\n\d+/u, 'startxref\n00000000001')), { maxTokenBytes: 10 });
    expect([startxref.structure.status, startxref.warnings.at(-1)?.code]).toStrictEqual(['reconstructed', 'xref-reconstructed']);
    const table = base.text.replace('0000000000 65535 f', '00000000000 65535 f');
    expect(resourceLimit(() => loadDocument(latin1Bytes(table), { maxTokenBytes: 10 }))).toMatchObject({ reason: 'max-token-bytes' });
  });

  it.each([
    { place: 'cross-reference entry', status: 'reconstructed', warning: 'xref-reconstructed' },
    { place: 'startxref', status: 'tolerated', warning: 'startxref-corrected' },
  ] as const)('reads a $place offset that lands on a token longer than maxTokenBytes as damage', ({ place, status, warning }) => {
    const run = 'a'.repeat(11);
    const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages, limitedObject(streamBody('', run))], trailer: root }]);
    const at = String(pdf.text.indexOf(run)).padStart(10, '0');
    const pagesEntry = `${String(pdf.offsets.get(2)).padStart(10, '0')} 00000 n`;
    const damaged =
      place === 'startxref' ? pdf.text.replace(`startxref\n${String(pdf.sections[0])}`, `startxref\n${at}`) : pdf.text.replace(pagesEntry, `${at} 00000 n`);
    expect(damaged).not.toBe(pdf.text);
    const document = loadDocument(latin1Bytes(damaged), { maxTokenBytes: 10 });
    expect([document.structure.status, document.warnings.at(-1)?.code, document.pageCount]).toStrictEqual([status, warning, 0]);
  });

  it.each([
    { members: 100_000, reason: undefined },
    { members: 100_001, reason: 'max-object-stream-members' },
  ])('checks an object stream declaring $members members against the default member limit before reading its header', ({ members, reason }) => {
    const carrier = limitedObject(streamBody(`/Type/ObjStm/N ${String(members)}/First 0`, ''));
    const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages, carrier], trailer: root }]);
    expect(resourceLimit(() => loadDocument(pdf.bytes.subarray(0, pdf.sections[0])))?.reason).toBe(reason);
  });

  it('bounds parsing of a large Flate object-stream member with the defaults', () => {
    const largeMemberBody = `[${'1 '.repeat(4_194_272)}]`;
    const rootPages = { ...pages, body: '<</Type/Pages/Kids 3 0 R/Count 0>>' };
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [catalog, rootPages],
        objectStreams: [{ number: 4, members: [limitedObject(largeMemberBody)], encoding: 'flate' }],
        trailer: root,
      },
    ]);
    expect(pdf.bytes.length).toBeLessThan(10_000);
    // Count calls through the real lexer of the decoded member, including the first refused value.
    const descriptor = Object.getOwnPropertyDescriptors(Lexer.prototype).next;
    const next = descriptor.value;
    if (next === undefined) {
      throw new Error('Lexer.next must be a method');
    }
    let reads = 0;
    Lexer.prototype.next = function (this: Lexer) {
      if (this.bytes.length >= largeMemberBody.length) {
        reads++;
      }
      return next.call(this);
    };
    try {
      expect(resourceLimit(() => loadDocument(pdf.bytes))).toMatchObject({ reason: 'max-object-values' });
      expect(reads).toBe(100_001);
    } finally {
      Object.defineProperty(Lexer.prototype, 'next', descriptor);
    }
  });
});

const load = (text: string, options?: LoadOptions): LoadedDocument => loadDocument(latin1Bytes(text), options);

const edited = (text: string, pattern: RegExp | string, replacement: string): string => text.replace(pattern, replacement);

const entryLine = (offset: number | undefined): string => `${String(offset ?? 0).padStart(10, '0')} 00000 n`;

const withStartxref = (text: string, offset: number): string => text.replace(/startxref\n\d+/u, `startxref\n${String(offset)}`);

const shiftStartxref = (text: string, delta: number): string =>
  text.replace(/startxref\n(\d+)/u, (_, offset: string) => `startxref\n${String(Number(offset) + delta)}`);

const offsetOf = (objectNumber: number): number => base.offsets.get(objectNumber) ?? 0;

const summary = (document: LoadedDocument): Array<string | Array<string>> => [document.structure.status, document.warnings.map(warning => warning.code)];

// A cross-reference stream entry with fields of 1, 4 and 5 bytes, each written high-order byte first (ISO 32000-1:2008, 7.5.8.3).
const xrefRow = (...fields: readonly [number, number, number]): string =>
  fields
    .map((value, field) => {
      const width = [1, 4, 5][field] ?? 0;
      return String.fromCodePoint(...Array.from({ length: width }, (_, byte) => Math.floor(value / 256 ** (width - 1 - byte)) % 256));
    })
    .join('');

// Object 3 is member `memberIndex` of object stream 4 and object 6 an annotation in the original section; a later stream section gives object 3 a new copy in the file (`replace`) or frees object 6 (`free`).
const compressedMemberFile = (memberIndex: number, update: 'none' | 'replace' | 'free'): Uint8Array => {
  let text = '%PDF-1.7\n';
  const offsets = new Map<number, number>();
  const add = (number: number, body: string): void => {
    offsets.set(number, text.length);
    text += `${String(number)} 0 obj\n${body}\nendobj\n`;
  };
  const at = (number: number): number => offsets.get(number) ?? 0;
  add(1, catalog.body);
  add(2, pages.body);
  add(4, streamBody('/Type/ObjStm/N 1/First 5', '3 0 \n(old)'));
  add(6, '<</Type/Annot/Subtype/Text/Rect[0 0 1 1]>>');
  const original = text.length;
  const rows = [
    xrefRow(0, 0, 65_535),
    xrefRow(1, at(1), 0),
    xrefRow(1, at(2), 0),
    xrefRow(2, 4, memberIndex),
    xrefRow(1, at(4), 0),
    xrefRow(1, original, 0),
    xrefRow(1, at(6), 0),
  ];
  add(5, streamBody('/Type/XRef/Size 7/W[1 4 5]/Root 1 0 R', rows.join('')));
  text += `startxref\n${String(original)}\n%%EOF\n`;
  if (update !== 'none') {
    if (update === 'replace') {
      add(3, '(new)');
    }
    const updated = text.length;
    // ISO 32000-1:2008, 7.5.8.3, Table 18: a type 0 entry gives "the object number of the next free object" and "the generation number to use if this object number is used again".
    const changed =
      update === 'replace' ? { index: '3 1 7 1', rows: xrefRow(1, at(3), 0) } : { index: '0 1 6 1 7 1', rows: xrefRow(0, 6, 65_535) + xrefRow(0, 0, 1) };
    add(7, streamBody(`/Type/XRef/Size 8/W[1 4 5]/Index[${changed.index}]/Prev ${String(original)}/Root 1 0 R`, changed.rows + xrefRow(1, updated, 0)));
    text += `startxref\n${String(updated)}\n%%EOF\n`;
  }
  return latin1Bytes(text);
};

// The class of the error reading object 3 and the index it names, read from the same error.
const refusedIndex = (document: LoadedDocument): { readonly index: string | undefined } | string => {
  try {
    document.get(pdfReference(3, 0));
  } catch (error: unknown) {
    return error instanceof ParseError ? { index: / at index (\d+)$/u.exec(error.message)?.[1] } : String(error);
  }
  return 'no error';
};

const contiguousValue = (value: PdfObject): PdfObject => (value.kind === 'stream' ? { ...value, data: contiguousStreamBytes(value.data) } : value);

// Object 3 and the warnings, as a document loaded from the input reads them.
const streamAndWarnings = (input: Uint8Array | ReadonlyArray<Uint8Array>): Array<unknown> => {
  const document = loadDocument(input);
  return [contiguousValue(document.get(pdfReference(3, 0))), document.warnings];
};

const stringOf = (value: ReadonlyPdfObject): string | undefined => (value.kind === 'string' ? latin1Text(value.bytes) : undefined);

describe('object byte limit', () => {
  const root = '/Root 1 0 R';

  it('allocates a string across pages of a RandomAccessSource at maxObjectBytes and refuses it one byte under', () => {
    const text = 'ab'.repeat(3000);
    const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages, limitedObject(`(${text})`)], trailer: root }]);
    const start = pdf.offsets.get(3) ?? 0;
    expect([start < 4096, start + text.length > 4096]).toStrictEqual([true, true]);
    const source = (maxObjectBytes: number): LoadedDocument =>
      loadDocument(
        {
          byteLength: pdf.bytes.length,
          read(offset, target) {
            target.set(pdf.bytes.subarray(offset, offset + target.length));
            return target.length;
          },
        },
        { sourcePageBytes: 4096, maxObjectBytes },
      );
    expect(stringOf(source(6000).get(pdfReference(3, 0)))).toBe(text);
    const document = source(5999);
    expect(resourceLimit(() => document.get(pdfReference(3, 0)))).toMatchObject({ reason: 'max-object-bytes' });
  });

  it('bounds each parse on its own: two members just under the bound load, and one member holding both strings is refused', () => {
    const [first, second] = ['a'.repeat(999), 'b'.repeat(999)];
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [catalog, pages],
        objectStreams: [
          {
            number: 4,
            members: [
              { number: 3, body: `(${first})` },
              { number: 5, body: `(${second})` },
              { number: 6, body: `[(${first.slice(0, 500)}) (${second.slice(0, 501)})]` },
            ],
          },
        ],
        trailer: root,
      },
    ]);
    const document = loadDocument(pdf.bytes, { maxObjectBytes: 1000 });
    expect([stringOf(document.get(pdfReference(3, 0))), stringOf(document.get(pdfReference(5, 0)))]).toStrictEqual([first, second]);
    expect(resourceLimit(() => document.get(pdfReference(6, 0)))).toMatchObject({ reason: 'max-object-bytes' });
    expect(loadDocument(pdf.bytes).get(pdfReference(6, 0))).toMatchObject({ kind: 'array' });
  });

  it.each(['cross-reference entry', 'startxref'] as const)('reads a string longer than maxObjectBytes where a %s offset should be as damage', place => {
    // Over a bound above the names of every other object.
    const string = `(${'a'.repeat(21)})`;
    const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages, limitedObject(streamBody('', string))], trailer: root }]);
    const at = String(pdf.text.indexOf(string)).padStart(10, '0');
    const pagesEntry = `${String(pdf.offsets.get(2)).padStart(10, '0')} 00000 n`;
    const damaged =
      place === 'startxref' ? pdf.text.replace(`startxref\n${String(pdf.sections[0])}`, `startxref\n${string}`) : pdf.text.replace(pagesEntry, `${at} 00000 n`);
    expect(damaged).not.toBe(pdf.text);
    const document = loadDocument(latin1Bytes(damaged), { maxObjectBytes: 20 });
    expect([document.structure.status, document.warnings.map(warning => warning.code), document.pageCount]).toStrictEqual([
      'reconstructed',
      ['xref-reconstructed'],
      0,
    ]);
  });

  it.each([
    { extra: `(${'a'.repeat(101)})`, options: { maxObjectBytes: 100 }, reason: 'max-object-bytes' },
    { extra: `/${'a'.repeat(100)}`, options: { maxTokenBytes: 100 }, reason: 'max-token-bytes' },
  ])('ends a render whose form XObject dictionary passes the limit with $reason', ({ extra, options, reason }) => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          catalog,
          { ...pages, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</XObject<</F 4 0 R>>>>/Contents 5 0 R>>' },
          { number: 4, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Extra ${extra}`, '0 0 10 10 re f') },
          { number: 5, body: streamBody('', '/F Do') },
        ],
        trailer: root,
      },
    ]);
    const size = { size: { kind: 'fit', width: 10, height: 10 } } as const;
    expect(renderPage(loadDocument(pdf.bytes), 0, size).warnings).toStrictEqual([]);
    const document = loadDocument(pdf.bytes, options);
    expect(resourceLimit(() => renderPage(document, 0, size))).toMatchObject({ reason });
  });

  it('reads an absent, null or Infinity maxObjectBytes as unbounded and names the option when it refuses a value', () => {
    // @ts-expect-error -- a caller without type checking can pass null, which leaves the parse unbounded.
    const nulled = loadDocument(base.bytes, { maxObjectBytes: null }).limits;
    const infinite = loadDocument(base.bytes, { maxObjectBytes: Number.POSITIVE_INFINITY }).limits;
    expect([loadDocument(base.bytes).limits.maxObjectBytes, nulled.maxObjectBytes, infinite.maxObjectBytes]).toStrictEqual([
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    ]);
    for (const maxObjectBytes of [-1, 1.5, Number.NEGATIVE_INFINITY]) {
      const refused = (): void => {
        loadDocument(base.bytes, { maxObjectBytes });
      };
      expect(refused).toThrow(InvalidArgumentError);
      expect(refused).toThrow(/maxObjectBytes/u);
    }
  });
});

// ISO 32000-1:2008, 7.3.4.2: an octal escape, a REVERSE SOLIDUS before a CR LF, a CR LF alone and an escape of Table 3, which decode to A, nothing, one LF and one LF.
const ESCAPES = '\\101\\\r\n\r\n\\n';
const ESCAPES_BYTES = [0x41, 0x0a, 0x0a];

// Object 3 is a literal string whose escapes each straddle one of five page boundaries of 4,096 bytes, within them and at the end of nested parentheses, and object 4 a hexadecimal string over three pages with white space between and inside digit pairs and an odd final digit (7.3.4.3); with the bytes each decodes to.
const pagedStrings = (() => {
  const head = buildPdf([{ xref: 'classic', objects: [catalog, pages, limitedObject('(')], trailer: '/Root 1 0 R' }]);
  // The first byte inside the string.
  const first = head.text.indexOf('(', head.offsets.get(3)) + 1;
  // The escapes cut 3, 5, 6 and 8 bytes into them, and the parentheses 1 byte in.
  const cuts = [3, 5, 6, 8];
  let text = '';
  const literal: Array<number> = [];
  const fill = (to: number): void => {
    const count = to - first - text.length;
    text += 'a'.repeat(count);
    literal.push(...Array.from({ length: count }, () => 0x61));
  };
  cuts.forEach((cut, index) => {
    fill(4096 * (index + 1) - cut);
    text += ESCAPES;
    literal.push(...ESCAPES_BYTES);
  });
  fill(5 * 4096 - 1);
  text += '(b)';
  literal.push(0x28, 0x62, 0x29);
  const digits = '6 1\r\n'.repeat(2500);
  const pdf = buildPdf([
    { xref: 'classic', objects: [catalog, pages, limitedObject(`(${text})`), { number: 4, body: `<${digits}\t7>` }], trailer: '/Root 1 0 R' },
  ]);
  return { bytes: pdf.bytes, literal: Uint8Array.from(literal), hex: Uint8Array.from([...new Uint8Array(2500).fill(0x61), 0x70]) };
})();

// The bytes of the strings that objects 3 and 4 of `document` hold.
const stringsOf = (document: LoadedDocument): Array<Uint8Array | undefined> =>
  [3, 4].map(number => {
    const value = document.get(pdfReference(number, 0));
    return value.kind === 'string' ? value.bytes : undefined;
  });

describe('strings across pages of a RandomAccessSource', () => {
  it('decodes a literal and a hexadecimal string over more than two pages as in memory, reading each page of them past the cache once to count and once to decode', () => {
    const { bytes, literal, hex } = pagedStrings;
    const reads: Array<number> = [];
    const paged = loadDocument(
      {
        byteLength: bytes.length,
        read(offset, target) {
          reads.push(offset);
          target.set(bytes.subarray(offset, offset + target.length));
          return target.length;
        },
      },
      { sourcePageBytes: 4096 },
    );
    const inMemory = loadDocument(bytes);
    reads.length = 0;
    expect([stringsOf(paged), stringsOf(inMemory)]).toStrictEqual([
      [literal, hex],
      [literal, hex],
    ]);
    // The load kept in the cache the pages that hold the header of each object and the end of the file: pages 0, 5 and 8. The pages of each string between them are read as it is counted and again as it is decoded: pages 1 to 4 for object 3, and 6 and 7 for object 4.
    expect(reads).toStrictEqual([4096, 8192, 12_288, 16_384, 4096, 8192, 12_288, 16_384, 24_576, 28_672, 24_576, 28_672]);
  });
});

// A file held in memory whose object 3 is a string of `length` bytes that stand for themselves, with no run of white space before it.
const stringFile = (length: number): Uint8Array =>
  buildPdf([{ xref: 'classic', objects: [catalog, pages, limitedObject(`(${'a'.repeat(length)})`)], trailer: '/Root 1 0 R' }]).bytes;

// The reason `get` of object 3 of `stringFile(length)` is refused under a budget with `options`, the calls it makes to the budget's shouldStop, which turns true once it has been called more than `calls` times, the processed bytes it charges, and whether it allocates an array the length of the string.
const getUnder = (length: number, options: { readonly maxProcessedBytes?: number }, calls = Number.POSITIVE_INFINITY) => {
  const document = loadDocument(stringFile(length));
  let called = 0;
  const budget = createBudget([document], {
    ...options,
    shouldStop: () => {
      called++;
      return called > calls;
    },
  });
  const { result, lengths } = allocatedLengths(() => resourceLimit(() => budget.run(() => document.get(pdfReference(3, 0)))));
  return { reason: result?.reason, called, spent: budget.processedBytes.spent, allocated: lengths.includes(length) };
};

describe('long strings in memory', () => {
  it('asks shouldStop inside a long string, at a poll that the same file with a short string does not reach, and stops there before allocating it', () => {
    const short = getUnder(10, {});
    expect([short.reason, short.allocated]).toStrictEqual([undefined, true]);
    // The poll comes 65,536 bytes from the string's start, so the get is charged the 8 bytes of `3 0 obj\n` and those 65,536, less than the string's 262,144 bytes.
    expect(getUnder(4 * 65_536, {}, short.called)).toStrictEqual({ reason: 'stopped', called: short.called + 1, spent: 65_544, allocated: false });
  });

  it('refuses a string of 64 KiB under a maxProcessedBytes it passes before allocating it, charged the object up to the point where it passed', () => {
    // Charged as the stopped get above, at the same poll.
    expect(getUnder(65_536, { maxProcessedBytes: 32_768 })).toStrictEqual({ reason: 'max-processed-bytes', called: 2, spent: 65_544, allocated: false });
  });
});

// Object stream 5 with the pairs of `header`, padded to 16 bytes, before `data`.
const streamFive = (header: string, data: string): string =>
  `5 0 obj\n${streamBody(`/Type/ObjStm/N ${String(header.split(' ').length / 2)}/First 16`, header.padEnd(16) + data)}\nendobj\n`;

// A stream of three bytes with the given Length.
const streamOfLength = (number: number, length: string): TestObject => ({ number, body: `<</Length ${length}>>\nstream\nabc\nendstream` });

describe('loading documents', () => {
  it('reads an intact file lazily and returns fresh values', () => {
    const document = loadDocument(base.bytes);
    expect(summary(document)).toStrictEqual(['intact', []]);
    expect(document.structure).toMatchObject({
      headerOffset: 0,
      headerVersion: '1.7',
      lastSectionKind: 'classic',
      linearized: false,
      sections: [{ kind: 'classic', offset: base.sections[0] }],
    });
    const first = document.get(pdfReference(2, 0));
    expect([first, first === document.get(pdfReference(2, 0))]).toStrictEqual([document.get(pdfReference(2, 0)), false]);
    expect([document.catalog().get(pdfName('Pages').bytes), document.get(pdfReference(9, 0))]).toStrictEqual([pdfReference(2, 0), { kind: 'null' }]);
  });

  it('parses an object only when it is read, reporting its warnings then', () => {
    const document = loadDocument(
      buildPdf([{ xref: 'classic', objects: [catalog, pages, { number: 3, body: '<</A 1/A 2>>' }], trailer: '/Root 1 0 R' }]).bytes,
    );
    const before = summary(document);
    document.get(pdfReference(3, 0));
    expect([before, summary(document)]).toStrictEqual([
      ['intact', []],
      ['intact', ['duplicate-key']],
    ]);
  });

  it('does not report a readable object as dropped when it has a duplicate key', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [catalog, pages, { number: 3, body: '<</A 1/A 2>>' }],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const value = document.get(pdfReference(3, 0));
    const saved = document.save();
    const expected = { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('A').bytes, pdfInteger(2)]]) };
    expect([value, saved.warnings, loadDocument(saved.toBytes()).get(pdfReference(3, 0))]).toStrictEqual([expected, [], expected]);
  });

  it('reports a generated file cut to 90 percent and names bytes lost by a full save', () => {
    const clean = buildPdf([
      { xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' },
      {
        xref: 'classic',
        objects: [{ number: 3, body: `(${'.'.repeat(1000)})` }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const truncated = clean.bytes.slice(0, Math.floor(clean.bytes.length * 0.9));
    const document = loadDocument(truncated);
    const { warnings } = document.save({ mode: 'full' });
    expect([summary(document), warnings.map(warning => warning.code)]).toStrictEqual([['tolerated', ['trailing-data-after-eof']], ['junk-dropped']]);
    expect(warnings[0]?.detail).toContain('after the located %%EOF');
  });

  it('keeps 19-byte entries intact and tolerates entries of other lengths', () => {
    const short = base.text.replaceAll(' \n', '\n');
    const long = base.text.replaceAll(' f \n', ' f \r\n');
    expect(summary(load(short))).toStrictEqual(['intact', ['xref-entry-length']]);
    expect(summary(load(long))).toStrictEqual(['tolerated', ['xref-entry-length']]);
  });

  it('tolerates a startxref a few bytes off, a small trailer Size and header-relative offsets after junk', () => {
    const shifted = shiftStartxref(base.text, -3);
    const small = edited(base.text, '/Size 3', '/Size 2');
    expect(summary(load(shifted))).toStrictEqual(['tolerated', ['startxref-corrected']]);
    expect(summary(load(small))).toStrictEqual(['tolerated', ['trailer-size-too-small']]);
    const junk = load(`JUNK${base.text}`);
    expect([summary(junk), junk.structure.headerOffset, junk.catalog().size]).toStrictEqual([['tolerated', ['junk-before-header']], 4, 2]);
  });

  it('reads absolute offsets after leading bytes when header-relative ones do not describe the file', () => {
    const absolute = buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' }], { prefix: 'JUNKJUNKJUNKJUN' });
    const document = loadDocument(absolute.bytes);
    expect(summary(document)).toStrictEqual(['tolerated', ['junk-before-header']]);
  });

  it('keeps a generation mismatch on Root an error and ignores a damaged first object', () => {
    expect(() => load(base.text.replace('/Root 1 0 R', '/Root 1 1 R'))).toThrow(GenerationMismatchError);
    const damaged = buildPdf([{ xref: 'classic', objects: [{ number: 9, body: '<</X <zz>>>' }, catalog, pages], trailer: '/Root 1 0 R' }]);
    expect(summary(loadDocument(damaged.bytes))).toStrictEqual(['intact', []]);
  });

  it.each(['/Filter 4 0 R', '/Filter[4 0 R]', '/DecodeParms 4 0 R', '/DecodeParms[4 0 R]'])(
    'rejects an object stream whose %s refers to its own member',
    dictionary => {
      const pdf = buildPdf([
        {
          xref: 'stream',
          objects: [pages],
          objectStreams: [{ number: 3, members: [catalog, { number: 4, body: 'null' }], dictionary }],
          trailer: '/Root 1 0 R',
        },
      ]);
      expect(() => loadDocument(pdf.bytes)).toThrow(ParseError);
    },
  );

  it.each(['Filter', 'DecodeParms'])('rejects object streams whose %s entries refer to each other’s members', entry => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [pages],
        objectStreams: [
          { number: 3, members: [catalog, { number: 4, body: 'null' }], dictionary: `/${entry} 6 0 R` },
          { number: 5, members: [{ number: 6, body: 'null' }], dictionary: `/${entry} 4 0 R` },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    expect(() => loadDocument(pdf.bytes)).toThrow(ParseError);
  });

  // ISO 32000-1:2008, 7.5.6: "the most recent copy of each object shall be the one accessed from the file", so the index an update replaces is never used; an index no member has fails only the read of its object, and one above 2^32 - 1 is held as 2^32 - 1, which no member has, rather than as its low 32 bits, which here would name member 0, object 3 itself.
  it('reads an update that replaces an object stream member indexed at 2^32, and refuses only that member where the index is used', () => {
    const replaced = loadDocument(compressedMemberFile(2 ** 32, 'replace'));
    const used = loadDocument(compressedMemberFile(2 ** 32, 'none'));
    const freed = loadDocument(compressedMemberFile(2 ** 32, 'free'));
    const usable = loadDocument(compressedMemberFile(0, 'none'));
    const annotation = usable.get(pdfReference(6, 0));
    expect([
      [summary(replaced), replaced.get(pdfReference(3, 0))],
      [summary(used), used.get(pdfReference(6, 0))],
      [summary(freed), freed.get(pdfReference(6, 0)), loadDocument(freed.save().chunks).get(pdfReference(6, 0))],
      [summary(usable), usable.get(pdfReference(3, 0))],
    ]).toStrictEqual([
      [['intact', []], { kind: 'string', bytes: latin1Bytes('new'), encoding: 'literal' }],
      [['intact', []], annotation],
      [['intact', []], { kind: 'null' }, { kind: 'null' }],
      [['intact', []], { kind: 'string', bytes: latin1Bytes('old'), encoding: 'literal' }],
    ]);
    expect(annotation.kind).toBe('dictionary');
    expect([refusedIndex(used), refusedIndex(freed)]).toStrictEqual([{ index: '4294967295' }, { index: '4294967295' }]);
  });

  it('frees in-use entries at offset 0 and reports mixed chains', () => {
    const zero = buildPdf([{ xref: 'classic', objects: [catalog, pages, { number: 3, body: '(x)' }], trailer: '/Root 1 0 R' }]);
    const text = edited(zero.text, entryLine(zero.offsets.get(3)), entryLine(0));
    const document = load(text);
    expect([summary(document), document.get(pdfReference(3, 0))]).toStrictEqual([['tolerated', ['xref-entry-offset-zero']], { kind: 'null' }]);
    const mixed = buildPdf([
      { xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' },
      { xref: 'stream', objects: [{ number: 3, body: '1' }], trailer: '/Root 1 0 R' },
    ]);
    expect(summary(loadDocument(mixed.bytes))).toStrictEqual(['tolerated', ['mixed-xref-chain']]);
  });

  it('reconstructs files whose cross-reference data does not describe them', () => {
    const offset = offsetOf(2);
    const damaged = [
      edited(base.text, entryLine(offset), entryLine(offset + 1)),
      withStartxref(base.text, 5),
      edited(base.text, 'xref\n0 3', 'xref\n1 3'),
      base.text.slice(0, base.sections[0]),
      base.text.slice(9),
    ];
    for (const text of damaged) {
      const document = load(text);
      expect([document.structure.status, document.warnings.at(-1)?.code, document.catalog().size]).toStrictEqual(['reconstructed', 'xref-reconstructed', 2]);
    }
    expect(() => load('%PDF-1.4\nnothing here\n')).toThrow(new ParseError('not a PDF file: no objects found', 0));
    expect(() => load('%PDF-1.4\n1 0 obj (x) endobj\n')).toThrow(new ParseError('no document catalog found', 0));
  });

  it('refuses ambiguous reconstructions unless the latest copies are accepted', () => {
    const updated = buildPdf([
      { xref: 'classic', objects: [catalog, pages, { number: 3, body: '(old)' }], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [{ number: 3, body: '(new)' }], trailer: '/Root 1 0 R' },
    ]);
    const broken = edited(updated.text, /startxref\n\d+\n%%EOF\n$/u, 'startxref\n1\n%%EOF\n');
    expect(() => load(broken)).toThrow(ParseError);
    const latest = load(broken, { recovery: 'latest' });
    expect([latest.structure.status, latest.get(pdfReference(3, 0)), latest.warnings.map(warning => warning.code)]).toStrictEqual([
      'reconstructed',
      { kind: 'string', bytes: latin1Bytes('new'), encoding: 'literal' },
      ['recovery-ambiguous-object', 'xref-reconstructed'],
    ]);
  });

  // Object stream 5 is written twice, first holding objects 6 and 7 and then object 8, so no entry can name object 7, and an earlier copy of object 6 is used.
  it('saves a reconstruction whose object stream was replaced by another of the same number, with the unreachable member reported', () => {
    const text = `%PDF-1.5\n1 0 obj${catalog.body}endobj\n2 0 obj${pages.body}endobj\n6 0 obj(earlier)endobj\n${streamFive('6 0 7 9', '(member) (only)')}${streamFive('8 0', '(new)')}trailer<</Root 1 0 R>>\n`;
    const document = load(text, { recovery: 'latest' });
    const saved = document.save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    const values = [document, reloaded].map(from => [6, 7, 8].map(number => from.get(pdfReference(number, 0))));
    const expected = [pdfLiteralString('earlier'), { kind: 'null' }, pdfLiteralString('new')];
    expect([values, reloaded.structure.status, document.warnings.map(({ code, objectNumber }) => [code, objectNumber])]).toStrictEqual([
      [expected, expected],
      'intact',
      [
        ['recovery-ambiguous-object', 5],
        ['recovery-ambiguous-object', 6],
        ['recovery-unreadable-object', 7],
        ['xref-reconstructed', undefined],
        ['dangling-reference', 7],
      ],
    ]);
    expect(saved.warnings.map(({ code, objectNumber }) => [code, objectNumber])).toStrictEqual([['recovery-object-dropped', 7]]);
  });

  it.each([
    [10, '3, 4, 5, 6, 7, 8, 9, 10, 11, 12'],
    [11, '3, 4, 5, 6, 7, 8, 9, 10, 11, 12 and 1 more'],
  ])('refuses %i ambiguous objects, naming at most the first 10', (count, named) => {
    const objects = (body: string): Array<{ number: number; body: string }> => Array.from({ length: count }, (_, index) => ({ number: 3 + index, body }));
    const updated = buildPdf([
      { xref: 'classic', objects: [catalog, pages, ...objects('(old)')], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: objects('(new)'), trailer: '/Root 1 0 R' },
    ]);
    const broken = edited(updated.text, /startxref\n\d+\n%%EOF\n$/u, 'startxref\n1\n%%EOF\n');
    expect(() => load(broken)).toThrow(ParseError);
    expect(() => load(broken)).toThrow(` copies of objects ${named}, so `);
  });

  it('reconstructs a file with as many readable copies as maxRecoveredObjects and refuses one with more', () => {
    // Objects 1 and 2 and two copies of object 3: four readable copies, of three objects.
    const updated = buildPdf([
      { xref: 'classic', objects: [catalog, pages, { number: 3, body: '(old)' }], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [{ number: 3, body: '(new)' }], trailer: '/Root 1 0 R' },
    ]);
    const broken = edited(updated.text, /startxref\n\d+\n%%EOF\n$/u, 'startxref\n1\n%%EOF\n');
    expect(load(broken, { recovery: 'latest', maxRecoveredObjects: 4 }).structure.status).toBe('reconstructed');
    expect(() => load(broken, { recovery: 'latest', maxRecoveredObjects: 3 })).toThrow(ResourceLimitError);
    expect(() => load(broken, { recovery: 'latest', maxRecoveredObjects: 3 })).toThrow(expect.objectContaining({ reason: 'max-recovered-objects' }));
    // A file read through its cross-reference data records no copies.
    expect(load(updated.text, { maxRecoveredObjects: 0 }).structure.status).toBe('intact');
  });

  it.each([
    ['/N 1/First 4/Filter/UnknownDecode', '9 0 null'],
    ['/N 1/First 4/Filter/FlateDecode', 'invalid'],
    ['/First 4', '9 0 null'],
  ])('recovers past an unreadable object stream with dictionary %s', (dictionary, data) => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [catalog, pages, { number: 3, body: streamBody(`/Type/ObjStm${dictionary}`, data) }],
        objectStreams: [{ number: 4, members: [{ number: 10, body: '(readable)' }] }],
      },
    ]);
    const damaged = pdf.text.slice(0, pdf.sections[0]);
    for (const recovery of ['refuse-ambiguous', 'latest'] as const) {
      const document = load(damaged, { recovery });
      expect([document.structure.status, document.pageCount, document.catalog().size]).toStrictEqual(['reconstructed', 0, 2]);
      expect(document.warnings).toContainEqual(expect.objectContaining({ code: 'recovery-unreadable-object', objectNumber: 3 }));
      expect([document.get(pdfReference(3, 0)), document.get(pdfReference(9, 0)), document.get(pdfReference(10, 0))]).toStrictEqual([
        { kind: 'null' },
        { kind: 'null' },
        { kind: 'string', bytes: latin1Bytes('readable'), encoding: 'literal' },
      ]);
    }
  });

  it('refuses encrypted documents found through the chain or by reconstruction', () => {
    const encrypted = buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R/Encrypt<</Filter/Standard>>' }]);
    expect(() => loadDocument(encrypted.bytes)).toThrow(EncryptedDocumentError);
    const broken = withStartxref(encrypted.text, 5);
    expect(() => load(broken)).toThrow(EncryptedDocumentError);
    const packed = buildPdf([
      {
        xref: 'stream',
        objects: [catalog],
        objectStreams: [{ number: 4, members: [pages], dictionary: '/Filter/FlateDecode' }],
        trailer: '/Root 1 0 R/Encrypt<</Filter/Standard>>',
      },
    ]);
    expect(() => load(withStartxref(packed.text, 5))).toThrow(EncryptedDocumentError);
  });

  it('reads segments only from Uint8Arrays, so a Uint16Array holding the same values is not a PDF', () => {
    // @ts-expect-error A Uint16Array is not one of the byte inputs loadDocument accepts.
    expect(() => loadDocument(Uint16Array.from(base.bytes))).toThrow(new ParseError('not a PDF file: no objects found', 0));
  });

  // ISO 32000-1:2008, 7.3.8.2, Table 5: Length counts the stream's data bytes. When it is wrong, the loader finds the data's end at an endstream keyword, here the last one in the file, so the split may fall inside the keyword.
  it('recovers a stream with a wrong Length from input split at any byte as from the contiguous bytes', () => {
    const { bytes } = buildPdf([
      { xref: 'classic', objects: [catalog, pages, { number: 3, body: '<</Length 2>>\nstream\nabcdefgh\nendstream' }], trailer: '/Root 1 0 R' },
    ]);
    const contiguous = streamAndWarnings(bytes);
    const cuts = Array.from({ length: bytes.length - 1 }, (_, index) => index + 1);
    expect([contiguous[0], cuts.map(cut => streamAndWarnings([bytes.subarray(0, cut), bytes.subarray(cut)]))]).toStrictEqual([
      expect.objectContaining({ kind: 'stream', data: latin1Bytes('abcdefgh') }),
      cuts.map(() => contiguous),
    ]);
  });

  // ISO 32000-1:2008, Annex F.2: a linearized file's first object is its linearization dictionary, so the same dictionary later in the file does not make it linearized.
  it('detects linearized files by their first object only', () => {
    const linearization = { number: 3, body: '<</Linearized 1/L 999>>' };
    const first = buildPdf([{ xref: 'classic', objects: [linearization, catalog, pages], trailer: '/Root 1 0 R' }]);
    const later = buildPdf([{ xref: 'classic', objects: [catalog, linearization, pages], trailer: '/Root 1 0 R' }]);
    expect([loadDocument(first.bytes).structure.linearized, loadDocument(later.bytes).structure.linearized]).toStrictEqual([true, false]);
  });

  it.each([
    { reason: 'max-nesting', body: '[[[[1]]]]', limits: { maxNesting: 3 } },
    { reason: 'max-object-values', body: '[1 2 3 4 5 6 7 8]', limits: { maxObjectValues: 8 } },
    { reason: 'max-token-bytes', body: `/${'n'.repeat(40)}`, limits: { maxTokenBytes: 40 } },
    { reason: 'max-object-bytes', body: `(${'s'.repeat(80)})`, limits: { maxObjectBytes: 79 } },
  ])('loads a file whose first object passes $reason, refusing only the read of that object', ({ reason, body, limits }) => {
    const objects = [{ number: 3, body }, catalog, pages];
    const document = loadDocument(buildPdf([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }]).bytes, limits);
    const read = () => document.get(pdfReference(3, 0));
    expect(document.structure.linearized).toBe(false);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason }));
  });

  // The Length of the first object is in the object stream `lengths` gives, or at the end of a chain of streams each of whose Length is the next.
  it.each([
    { reason: 'max-decoded-bytes', limits: { maxDecodedBytes: 1000 }, lengths: { members: [{ number: 20, body: `3${' '.repeat(1000)}` }] } },
    {
      reason: 'max-object-stream-members',
      limits: { maxObjectStreamMembers: 2 },
      lengths: { members: [20, 21, 22].map(number => ({ number, body: '3' })) },
    },
    { reason: 'stream-resolution-depth', limits: {}, chain: 40 },
  ])(
    'loads a file whose first object is a stream whose Length passes $reason, refusing only the read of that object',
    ({ reason, limits, lengths, chain = 0 }) => {
      const { bytes } = buildPdf([
        {
          xref: 'stream',
          objects: [
            streamOfLength(3, '20 0 R'),
            catalog,
            pages,
            ...Array.from({ length: chain }, (_, index) => streamOfLength(20 + index, index === chain - 1 ? '3' : `${String(21 + index)} 0 R`)),
          ],
          objectStreams: lengths === undefined ? [] : [{ number: 10, ...lengths }],
          trailer: '/Root 1 0 R',
        },
      ]);
      const document = loadDocument(bytes, limits);
      const read = () => document.get(pdfReference(3, 0));
      expect(document.structure.linearized).toBe(false);
      expect(read).toThrow(ResourceLimitError);
      expect(read).toThrow(expect.objectContaining({ reason }));
    },
  );

  it('loads a file whose first object is a stream whose Length is in an object stream with a filter the library does not decode', () => {
    const objects = [streamOfLength(3, '20 0 R'), catalog, pages];
    const objectStreams = [{ number: 10, members: [{ number: 20, body: '3' }], dictionary: '/Filter/JBIG2Decode' }];
    const document = loadDocument(buildPdf([{ xref: 'stream', objects, objectStreams, trailer: '/Root 1 0 R' }]).bytes);
    expect(document.structure.linearized).toBe(false);
    expect(() => document.get(pdfReference(3, 0))).toThrow(UnsupportedFeatureError);
  });

  it('refuses a file whose first object the processed bytes do not reach', () => {
    const objects = [{ number: 3, body: `[${'1 '.repeat(5000)}]` }, catalog, pages];
    const load = () => loadDocument(buildPdf([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }]).bytes, { maxProcessedBytes: 20_000 });
    expect(load).toThrow(ResourceLimitError);
    expect(load).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});

// `sections` cross-reference streams, each after a string of 20,000 letters e, with Length 0 and every endstream keyword but the last overwritten at the same length, so that the data of each runs to the end of the file; with `stream`, the first section also holds stream 9, whose data runs there too.
const chain = (sections: number, stream = false): Uint8Array => {
  const pdf = buildPdf(
    Array.from({ length: sections }, (_, index) => ({
      xref: 'stream' as const,
      objects: [
        ...(index === 0 ? [catalog, pages, ...(stream ? [{ number: 9, body: '<</Length 0>>\nstream\nq Q\n' }] : [])] : []),
        { number: 10 + index, body: `(${'e'.repeat(20_000)})` },
      ],
      trailer: '/Root 1 0 R',
    })),
  );
  const last = pdf.text.lastIndexOf('endstream');
  const text = pdf.text
    .replaceAll(/\/Length \d+>>/gu, length => `/Length 0${' '.repeat(length.length - '/Length 0>>'.length)}>>`)
    .replaceAll('endstream', (keyword, offset: number) => (offset === last ? keyword : 'xndstream'));
  return latin1Bytes(text);
};

describe('cross-reference streams whose Length does not hold', () => {
  it('reads the chain with each byte searched for endstream at most once, however many sections it has', () => {
    const bytes = chain(4);
    let document: LoadedDocument | undefined;
    const searched = searchedBytes(0x65, () => {
      document = loadDocument(bytes);
    });
    expect([document?.structure.sections.length, document?.warnings.filter(warning => warning.code === 'stream-length-recovered').length]).toStrictEqual([
      4, 4,
    ]);
    expect(searched).toBeLessThanOrEqual(bytes.length);
  });

  it('shares what the load searched with the reads that follow it, so that each byte is searched at most once across them', () => {
    const bytes = chain(4, true);
    let stream: PdfObject | undefined;
    const searched = searchedBytes(0x65, () => {
      stream = loadDocument(bytes).get(pdfReference(9, 0));
    });
    expect([stream?.kind, searched <= bytes.length]).toStrictEqual(['stream', true]);
  });
});

// A stream whose data starts at its endstream and whose Length, written with ten digits, is `length`.
const blankRunStream = (number: number, length: number): string =>
  `${String(number)} 0 obj\n<</Length ${String(length).padStart(10, '0')}>>\nstream\nendstream\nendobj\n`;

const streamText = (value: PdfObject): string => (value.kind === 'stream' ? latin1Text(contiguousStreamBytes(value.data)) : '');

// `streams` streams whose Lengths point into one run of `run` spaces that a letter ends, so that no endstream follows the run, while each stream's own endstream starts its data; with `damaged`, startxref points nowhere, so that loading reconstructs.
const blankRun = (streams: number, run: number, damaged = false): Uint8Array => {
  let text = '%PDF-1.7\n';
  const offsets = new Map<number, number>();
  for (const [number, body] of [
    [1, catalog.body],
    [2, pages.body],
  ] as const) {
    offsets.set(number, text.length);
    text += `${String(number)} 0 obj\n${body}\nendobj\n`;
  }
  let runStart = text.length;
  for (let number = 3; number < streams + 3; number++) {
    runStart += blankRunStream(number, 0).length;
  }
  for (let number = 3; number < streams + 3; number++) {
    offsets.set(number, text.length);
    const dataStart = text.length + blankRunStream(number, 0).indexOf('stream\n') + 'stream\n'.length;
    text += blankRunStream(number, runStart + number - dataStart);
  }
  text += `${' '.repeat(run)}x\n`;
  const xref = text.length;
  const rows = Array.from({ length: streams + 3 }, (_, number) =>
    number === 0 ? '0000000000 65535 f\r\n' : `${String(offsets.get(number) ?? 0).padStart(10, '0')} 00000 n\r\n`,
  );
  text += `xref\n0 ${String(streams + 3)}\n${rows.join('')}trailer\n<</Size ${String(streams + 3)}/Root 1 0 R>>\nstartxref\n${String(damaged ? 5 : xref)}\n%%EOF\n`;
  return latin1Bytes(text);
};

describe('streams whose wrong Lengths point into one run of white space', () => {
  // 600 streams into 2 MiB of spaces: reading the run once per stream would charge more than the default budget of 1 GiB.
  it.each([false, true])('reads the file at the default limits, reconstructing it: %s', damaged => {
    const bytes = blankRun(600, 2 * 1024 * 1024, damaged);
    const document = loadDocument(bytes);
    readMetadata(document);
    const saved = loadDocument(document.save({ mode: 'full' }).toBytes());
    expect([document.structure.status, streamText(saved.get(pdfReference(3, 0))), streamText(document.get(pdfReference(602, 0)))]).toStrictEqual([
      damaged ? 'reconstructed' : 'intact',
      '',
      '',
    ]);
  });

  it('charges each byte of the run once, so that every read stays within a budget of a few times the file', () => {
    const bytes = blankRun(200, 256 * 1024);
    const document = loadDocument(bytes, { maxProcessedBytes: 4 * bytes.length });
    expect(() => readMetadata(document)).not.toThrow();
    expect(() => document.save({ mode: 'full' }).toBytes()).not.toThrow();
  });
});

// `bytes` cut into segments of 64 bytes, each in a buffer of its own.
const segmentsOf = (bytes: Uint8Array): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / 64) }, (_, index) => bytes.slice(index * 64, (index + 1) * 64));

// How many times loading `bytes` in segments of 64 bytes and getting objects 3 to `last` look at a segment.
const segmentWork = (bytes: Uint8Array, last: number): number => {
  const segments = segmentsOf(bytes);
  const reads = segmentReads(segments, () => {
    const document = loadDocument(segments);
    for (let number = 3; number <= last; number++) {
      document.get(pdfReference(number, 0));
    }
  });
  return reads.reduce((sum, count) => sum + count, 0);
};

// `streams` streams whose Lengths hold, each with 100 spaces between its data and its endstream.
const paddedStreams = (streams: number): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        catalog,
        pages,
        ...Array.from({ length: streams }, (_, index) => ({ number: 3 + index, body: `<</Length 2>>\nstream\nab${' '.repeat(100)}endstream` })),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// Work linear in the input looks at segments about twice as often for twice the input, a little more as object numbers and offsets gain digits; looking at every later segment on each read of white space looks about four times as often.
describe('segmented input with long white space before endstream', () => {
  it('reads a run of white space where a wrong Length points with work linear in the run', () => {
    const single = segmentWork(blankRun(1, 64 * 1024), 3);
    const double = segmentWork(blankRun(1, 128 * 1024), 3);
    expect(single).toBeGreaterThanOrEqual(1024);
    expect(double).toBeLessThan(2.5 * single);
  });

  it('reads streams whose Lengths hold with work linear in their number', () => {
    const single = segmentWork(paddedStreams(200), 202);
    const double = segmentWork(paddedStreams(400), 402);
    expect(single).toBeGreaterThanOrEqual(paddedStreams(200).length / 64);
    expect(double).toBeLessThan(2.5 * single);
  });
});

// Streams 4 and 6, with Length 0, at the start and the end of the file, and between them stream 5, whose Length holds, of `size` seeded random bytes.
const farApart = (size: number): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        catalog,
        pages,
        { number: 4, body: '<</Length 0>>\nstream\nx\nendstream' },
        { number: 5, body: streamBody('', latin1Text(seededBytes(size, 5))) },
        { number: 6, body: '<</Length 0>>\nstream\ny\nendstream' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// A stream whose Length is `length` and whose data, abc, is followed by endstream and then 65,536 spaces before endobj.
const spacesAfterEndstream = (length: number): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [catalog, pages, { number: 3, body: `<</Length ${String(length)}>>\nstream\nabc\nendstream${' '.repeat(65_536)}` }],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// Each try at getting object 3 under a budget of `budget` bytes, until one succeeds or `tries` have been refused: how it ended, what it charged, and how many segments of 64 bytes it looked at.
const triesUnder = (bytes: Uint8Array, budget: number, tries: number): Array<readonly [string, number, number]> => {
  const segments = segmentsOf(bytes);
  const document = loadDocument(segments);
  const results: Array<readonly [string, number, number]> = [];
  while (results.length < tries && results.at(-1)?.[0] !== 'read') {
    const scope = createBudget([document], { maxProcessedBytes: budget });
    let outcome = 'read';
    const looked = segmentReads(segments, () => {
      try {
        scope.run(() => document.get(pdfReference(3, 0)));
      } catch (error: unknown) {
        outcome = error instanceof ResourceLimitError ? error.reason : 'other';
      }
    }).filter(count => count > 0).length;
    results.push([outcome, scope.processedBytes.spent, looked]);
  }
  return results;
};

// A cross-reference row for an object at `offset`.
const row = (offset: number): string => `${String(offset).padStart(10, '0')} 00000 n\r\n`;
// A file whose object 3, after its end-of-file marker, is a stream whose Length is wrong and whose endstream is followed by `spaces` spaces to the end of the file.
const spacesToTheEnd = (spaces: number): Uint8Array => {
  const head = `%PDF-1.7\n1 0 obj\n${catalog.body}\nendobj\n`;
  const second = `2 0 obj\n${pages.body}\nendobj\n`;
  const trailer = (third: number): string =>
    `xref\n0 4\n0000000000 65535 f\r\n${row(head.length)}${row(head.length + second.length)}${row(third)}trailer\n<</Size 4/Root 1 0 R>>\nstartxref\n${String(head.length + second.length)}\n%%EOF\n`;
  const third = head.length + second.length + trailer(0).length;
  return latin1Bytes(`${head}${second}${trailer(third)}3 0 obj <</Length 1>>stream\nabc\nendstream${' '.repeat(spaces)}`);
};

// How many tries at getting object 3 under a budget of `budget` bytes, each on a budget of its own, it takes to read it; undefined when `tries` are all refused.
const triesToRead = (bytes: Uint8Array, budget: number, tries: number): number | undefined => {
  const document = loadDocument(bytes);
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      createBudget([document], { maxProcessedBytes: budget }).run(() => document.get(pdfReference(3, 0)));
      return attempt;
    } catch (error: unknown) {
      if (!(error instanceof ResourceLimitError)) {
        throw error;
      }
    }
  }
  return undefined;
};

describe('streams whose Lengths do not hold, under a budget smaller than the file', () => {
  it('reads on under the same budget past white space after a found endstream that runs to the end of the file', () => {
    // At these sizes a refused read of the spaces ends exactly at the end of the file, in the fourth and the seventh try, after the backward read for the last keyword has read the spaces once for keywords; the next try reads on from there.
    expect([2978, 4979].map(spaces => triesToRead(spacesToTheEnd(spaces), 2000, 60))).toStrictEqual([5, 8]);
  });

  it('reads on under the same budget past white space after a found endstream that one call cannot charge', () => {
    const bytes = spacesAfterEndstream(1);
    const tries = triesUnder(bytes, 8192, 20);
    // Eight tries are refused reading backward from the end of the file for the last keyword, each charged 1,436 bytes for the rest of the read, the parse counted when it ends, and eight blocks, the last of which it is refused at; the first reads the 298 bytes of the last block in place of a full one. Eight more are refused reading the spaces after endstream, each charged the budget and the rest of the parse. Each reads on where the last stopped, and the seventeenth reads the object; each try is charged as the same file in one array charges it, since a parse across segments charges each byte once.
    expect(tries.map(([outcome, charged]) => [outcome, charged])).toStrictEqual([
      ['max-processed-bytes', 1436 + 298 + 7 * 1024],
      ...Array.from({ length: 7 }, () => ['max-processed-bytes', 1436 + 8 * 1024]),
      ...Array.from({ length: 8 }, () => ['max-processed-bytes', 8605]),
      ['read', 1438],
    ]);
    // Each try looks at no more segments than hold the bytes it charges.
    expect(tries.filter(([, charged, looked]) => looked > Math.ceil(charged / 64))).toStrictEqual([]);
  });

  it('reads each at about the cost of its own data, whatever was searched before', () => {
    const document = loadDocument(farApart(1024 * 1024), { maxProcessedBytes: 256 * 1024 });
    expect([streamText(document.get(pdfReference(4, 0))), streamText(document.get(pdfReference(6, 0)))]).toStrictEqual(['x', 'y']);
  });
});

describe('loading large cross-reference stream dictionaries', () => {
  const original = {
    xref: 'stream',
    objects: [catalog, pages, { number: 3, body: '(old)' }, ...Array.from({ length: 2400 }, (_, index) => ({ number: 10 + 3 * index, body: 'null' }))],
    trailer: '/Root 1 0 R',
  } as const;
  const update = { objects: [{ number: 3, body: '(new)' }], trailer: '/Root 1 0 R' };

  it.each([
    { target: 'startxref', sections: [original], expected: ['intact', []], value: 'old' },
    { target: 'Prev in a stream section', sections: [original, { ...update, xref: 'stream' }], expected: ['intact', []], value: 'new' },
    {
      target: 'Prev in a classic section',
      sections: [original, { ...update, xref: 'classic' }],
      expected: ['tolerated', ['mixed-xref-chain']],
      value: 'new',
    },
  ] as const)('reads the dictionary through $target', ({ sections, expected, value }) => {
    const pdf = buildPdf(sections);
    const document = loadDocument(pdf.bytes);
    expect(summary(document)).toStrictEqual(expected);
    expect(document.structure.sections.map(section => section.kind)).toStrictEqual(sections.map(section => section.xref).toReversed());
    expect(document.get(pdfReference(3, 0))).toStrictEqual({ kind: 'string', bytes: latin1Bytes(value), encoding: 'literal' });
  });
});

// The content streams of the first page, and the graphics state its resources name G.
const firstPage = (loaded: LoadedDocument) => {
  const page = loaded.page(0);
  const state = page.resources().get(pdfName('ExtGState').bytes);
  const reference = state?.kind === 'dictionary' ? state.entries.get(pdfName('G').bytes) : undefined;
  return [page.contentStreams().streams.map(({ data }) => latin1Text(data)), reference?.kind === 'reference' ? written(loaded.get(reference)) : undefined];
};

// Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 draw the content of a page of either file.
describe.each([
  ['whose endobj is misspelled', (text: string): string => text.replace('endstream\nendobj', 'endstream\nendxxx')],
  ['whose endobj runs into the next object', (text: string): string => text.replace('endstream\nendobj\n', 'endstream\nendobj')],
])('a content stream %s', (_, damage) => {
  it('is read and kept in a full save', () => {
    const { text } = buildPdf([
      {
        xref: 'classic',
        objects: [
          catalog,
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</ExtGState<</G 5 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '1 0 0 rg 0 0 5 5 re f') },
          { number: 5, body: '<</Type/ExtGState/LW 3>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const document = loadDocument(latin1Bytes(damage(text)));
    const saved = loadDocument(document.save({ mode: 'full' }).toBytes());
    const whole = [['1 0 0 rg 0 0 5 5 re f'], '<</Type/ExtGState/LW 3>>'];
    expect([firstPage(document), firstPage(saved)]).toStrictEqual([whole, whole]);
    expect(document.warnings.map(({ code }) => code)).toContain('missing-endobj');
    expect(saved.warnings).toStrictEqual([]);
  });
});

describe('documents that require a full rewrite', () => {
  it('rewrites in auto mode and refuses an incremental save once an edit requires a full rewrite', () => {
    const document = loadDocument(base.bytes);
    internalsOf(document)?.objects.requireFullRewrite('metadata-history');
    expect([document.save().mode, document.save({ mode: 'full' }).mode]).toStrictEqual(['full', 'full']);
    expect(() => document.save({ mode: 'incremental' })).toThrow(expect.objectContaining({ constructor: InvalidArgumentError, reason: 'metadata-history' }));
  });

  it('saves incrementally in auto mode while no edit requires a full rewrite', () => {
    expect(loadDocument(base.bytes).save().mode).toBe('incremental');
  });
});

const pagesEntries = new PdfDictionaryEntries([
  [pdfName('Type').bytes, pdfName('Pages')],
  [pdfName('Kids').bytes, pdfArray([])],
  [pdfName('Count').bytes, pdfInteger(0)],
]);

describe('objects produced when a document is saved', () => {
  it('writes what the save hook sets in the changes, leaving the document and later saves unchanged', () => {
    const document = loadDocument(base.bytes);
    const reference = pdfReference(2, 0);
    internalsOf(document)?.objects.setSaveHook(changes => {
      const entries = new PdfDictionaryEntries([...pagesEntries.entries(), [pdfName('Changes').bytes, pdfInteger(changes.size)]]);
      changes.set(2, { generation: 0, value: { kind: 'dictionary', entries } });
    });
    const first = document.save({ mode: 'full' }).toBytes();
    const second = document.save({ mode: 'full' }).toBytes();
    expect([loadDocument(first).get(reference), document.get(reference), latin1Text(first) === latin1Text(second)]).toStrictEqual([
      { kind: 'dictionary', entries: new PdfDictionaryEntries([...pagesEntries.entries(), [pdfName('Changes').bytes, pdfInteger(0)]]) },
      { kind: 'dictionary', entries: pagesEntries },
      true,
    ]);
  });
});

// 'accepted', or the class of the error the call throws.
const attempt = (call: () => void): string => {
  try {
    call();
  } catch (error: unknown) {
    return error instanceof Error ? error.constructor.name : String(error);
  }
  return 'accepted';
};

const onePageTree = [
  { number: 2, body: '<</Type/Pages/Kids[20 0 R]/Count 1>>' },
  { number: 20, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
] as const;

const onePage = buildPdf([{ xref: 'classic', objects: [catalog, ...onePageTree], trailer: '/Root 1 0 R' }]);

// 'loaded or documented' when the load succeeds or throws an error loadDocument documents, or the class of any other error.
const loadOutcome = (bytes: Uint8Array): string => {
  try {
    loadDocument(bytes);
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof EncryptedDocumentError || error instanceof ResourceLimitError) {
      return 'loaded or documented';
    }
    return error instanceof Error ? error.constructor.name : String(error);
  }
  return 'loaded or documented';
};

describe('options and arguments', () => {
  it.each([
    'maxDecodedBytes',
    'maxNesting',
    'maxObjectStreamMembers',
    'maxRecoveredObjects',
    'parsedObjectCacheBytes',
    'maxPageTreeDepth',
    'maxLoadProcessedBytes',
    'maxSourceReadBytes',
    'maxObjectBytes',
  ] as const)('refuses a %s that is not a non-negative safe integer', option => {
    expect(
      [-1, 1.5, Number.NaN, 2 ** 53, Number.MAX_SAFE_INTEGER].map(value =>
        attempt(() => {
          loadDocument(base.bytes, { [option]: value });
        }),
      ),
    ).toStrictEqual(['InvalidArgumentError', 'InvalidArgumentError', 'InvalidArgumentError', 'InvalidArgumentError', 'accepted']);
  });

  it.each(['maxTableGapEntries', 'maxGeneratedXrefEntries'] as const)('refuses a negative %s when saving', option => {
    const document = loadDocument(base.bytes);
    const save = (value: number) => (): void => {
      const options: SaveOptions = { mode: 'full', [option]: value };
      document.save(options);
    };
    expect([attempt(save(-1)), attempt(save(0))]).toStrictEqual(['InvalidArgumentError', 'accepted']);
  });

  it('refuses a page index that is not an integer from 0 below the page count', () => {
    const document = loadDocument(onePage.bytes);
    expect(
      [0, 1, 0.5, Number.NaN].map(index =>
        attempt(() => {
          document.page(index);
        }),
      ),
    ).toStrictEqual(['accepted', 'InvalidArgumentError', 'InvalidArgumentError', 'InvalidArgumentError']);
    expect(
      attempt(() => {
        // @ts-expect-error -- a caller without type checking can pass an object with no prototype, which cannot index the pages.
        document.page({ __proto__: null });
      }),
    ).toBe('InvalidArgumentError');
  });
});

// A file of `start` bytes of a header and spaces, then the catalog, an empty page tree and a classic cross-reference table (ISO 32000-1:2008, 7.5.4), read on demand so that its length costs no memory.
const paddedSource = (start: number): RandomAccessSource => {
  const header = latin1Bytes('%PDF-1.7\n');
  let tail = '';
  const offsets: Array<number> = [];
  for (const { number, body } of [catalog, pages]) {
    offsets.push(start + tail.length);
    tail += `${String(number)} 0 obj\n${body}\nendobj\n`;
  }
  const xref = start + tail.length;
  const entries = offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n\r\n`).join('');
  tail += `xref\n0 3\n0000000000 65535 f\r\n${entries}trailer\n<</Size 3/Root 1 0 R>>\nstartxref\n${String(xref)}\n%%EOF\n`;
  const end = latin1Bytes(tail);
  return {
    byteLength: start + end.length,
    read(offset, target) {
      target.fill(0x20);
      if (offset < header.length) {
        target.set(header.subarray(offset, offset + target.length));
      }
      const from = Math.max(offset, start);
      if (from < offset + target.length) {
        target.set(end.subarray(from - start, offset + target.length - start), from - offset);
      }
      return target.length;
    },
  };
};

describe('document limits', () => {
  it('reports every limit option it was loaded with', () => {
    const document = loadDocument(base.bytes, {
      maxDecodedBytes: 1001,
      maxNesting: 1002,
      maxPageTreeDepth: 1004,
      maxObjectValues: 1005,
      maxTokenBytes: 1006,
      maxObjectBytes: 1014,
      maxObjectStreamMembers: 1007,
      maxPinnedObjectStreamBytes: 1013,
      maxProcessedBytes: 100_008,
      maxLoadProcessedBytes: 100_009,
      maxImageBytes: 1010,
      maxSourceReadBytes: 1011,
      maxRecoveredObjects: 1012,
      maxHeldBytes: 1014,
      maxLoadHeldBytes: 100_015,
    });
    expect(document.limits).toStrictEqual({
      maxDecodedBytes: 1001,
      maxNesting: 1002,
      maxPageTreeDepth: 1004,
      maxObjectValues: 1005,
      maxTokenBytes: 1006,
      maxObjectBytes: 1014,
      maxObjectStreamMembers: 1007,
      maxPinnedObjectStreamBytes: 1013,
      maxProcessedBytes: 100_008,
      maxLoadProcessedBytes: 100_009,
      maxImageBytes: 1010,
      maxSourceReadBytes: 1011,
      maxRecoveredObjects: 1012,
      maxHeldBytes: 1014,
      maxLoadHeldBytes: 100_015,
    });
    // A limit option added to LoadOptions without a field here fails type checking.
    expectTypeOf<keyof DocumentLimits>().toEqualTypeOf<Extract<keyof LoadOptions, `max${string}`>>();
  });

  it('reports the default of each limit option left out of a small file', () => {
    expect(loadDocument(base.bytes).limits).toStrictEqual({
      maxDecodedBytes: 16_777_216,
      maxNesting: 256,
      maxPageTreeDepth: 256,
      maxObjectValues: 100_000,
      maxTokenBytes: 65_536,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      maxObjectStreamMembers: 100_000,
      maxPinnedObjectStreamBytes: 92_710_144,
      maxProcessedBytes: 1_073_741_824,
      maxLoadProcessedBytes: 1_073_741_824,
      maxImageBytes: 4_294_967_296,
      maxSourceReadBytes: Number.POSITIVE_INFINITY,
      maxRecoveredObjects: 1_000_000,
      maxHeldBytes: Number.POSITIVE_INFINITY,
      maxLoadHeldBytes: Number.POSITIVE_INFINITY,
    });
  });

  it('reports the defaults that grow with a long file', () => {
    // 100 MiB of padding: 64 times the length passes both 1 GiB and 4 GiB, and one object per 9 bytes passes 1,000,000.
    const source = paddedSource(104_857_600);
    const { limits } = loadDocument(source);
    expect([source.byteLength, limits.maxProcessedBytes, limits.maxLoadProcessedBytes, limits.maxImageBytes, limits.maxRecoveredObjects]).toStrictEqual([
      104_857_817, 6_710_900_288, 6_710_900_288, 6_710_900_288, 11_650_868,
    ]);
  });

  it('defaults maxLoadProcessedBytes to maxProcessedBytes, and reads an absent or null maxSourceReadBytes as unbounded', () => {
    const options: LoadOptions = { maxProcessedBytes: 100_008 };
    const loaded = loadDocument(base.bytes, options).limits;
    // @ts-expect-error -- a caller without type checking can pass null, which leaves the allowance unbounded.
    const nulled = loadDocument(base.bytes, { maxSourceReadBytes: null }).limits;
    expect([loaded.maxProcessedBytes, loaded.maxLoadProcessedBytes, loaded.maxSourceReadBytes, nulled.maxSourceReadBytes]).toStrictEqual([
      100_008,
      100_008,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    ]);
  });

  it('reads an absent, null or Infinity maxHeldBytes as unbounded, takes 0 and the largest safe integer, and refuses any other value, naming the option', () => {
    // @ts-expect-error -- a caller without type checking can pass null, which leaves the cap unbounded, as it leaves every other limit at its default.
    const nulled = loadDocument(base.bytes, { maxHeldBytes: null }).limits;
    expect(
      [
        loadDocument(base.bytes).limits,
        nulled,
        // The load itself is left unbounded, so that a cap of 0 bounds only the calls after it.
        ...[Number.POSITIVE_INFINITY, 0, Number.MAX_SAFE_INTEGER].map(
          maxHeldBytes => loadDocument(base.bytes, { maxHeldBytes, maxLoadHeldBytes: Number.POSITIVE_INFINITY }).limits,
        ),
      ].map(({ maxHeldBytes }) => maxHeldBytes),
    ).toStrictEqual([Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, 0, Number.MAX_SAFE_INTEGER]);
    for (const maxHeldBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(() => loadDocument(base.bytes, { maxHeldBytes })).toThrow(InvalidArgumentError);
      expect(() => loadDocument(base.bytes, { maxHeldBytes })).toThrow(/maxHeldBytes/u);
    }
  });

  it('is frozen, so a caller cannot change what it reports', () => {
    const document = loadDocument(base.bytes, { maxDecodedBytes: 1001 });
    expect(Object.isFrozen(document.limits)).toBe(true);
    expect(() => {
      // @ts-expect-error -- every field is read-only; a caller without type checking can still try to assign one.
      document.limits.maxDecodedBytes = 2002;
    }).toThrow(TypeError);
    expect(document.limits.maxDecodedBytes).toBe(1001);
  });

  it('takes its limits back as options, the Infinity of an unbounded maxSourceReadBytes included, and still refuses a negative Infinity', () => {
    const bounded = loadDocument(base.bytes, { maxDecodedBytes: 1001, maxSourceReadBytes: 1011 }).limits;
    const unbounded = loadDocument(base.bytes).limits;
    expect([loadDocument(base.bytes, { ...bounded }).limits, loadDocument(base.bytes, { ...unbounded }).limits]).toStrictEqual([bounded, unbounded]);
    expect(unbounded.maxSourceReadBytes).toBe(Number.POSITIVE_INFINITY);
    expect(() => loadDocument(base.bytes, { maxSourceReadBytes: Number.NEGATIVE_INFINITY })).toThrow(InvalidArgumentError);
  });
});

describe('what a load spent', () => {
  const pageBytes = 4096;
  const paging = { sourcePageBytes: pageBytes, sourceCacheBytes: 2 * pageBytes } as const satisfies LoadOptions;
  // A page whose indirect Resources holds an array of about 20,000 bytes, after 30 strings of 2,000 bytes: loading parses that one object once over the pages of 4,096 bytes it spans, and reads the file across many such pages.
  const large = buildPdf([
    {
      xref: 'classic',
      objects: [
        catalog,
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        ...Array.from({ length: 30 }, (_, index) => ({ number: 10 + index, body: `(${'f'.repeat(2000)})` })),
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources 4 0 R>>' },
        { number: 4, body: `<</ProcSet[/PDF]/Big[${Array.from({ length: 3334 }, (_, index) => String(10_000 + index)).join(' ')}]>>` },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  // `large` read on demand, adding the length of each read to `asked.bytes`.
  const countedSource = (asked: { bytes: number }): RandomAccessSource => ({
    byteLength: large.length,
    read(offset, target) {
      asked.bytes += target.length;
      target.set(large.subarray(offset, offset + target.length));
      return target.length;
    },
  });
  const pageSegments = Array.from({ length: Math.ceil(large.length / pageBytes) }, (_, index) => large.subarray(index * pageBytes, (index + 1) * pageBytes));
  // The small file with its startxref past the end of the file, so that loading reconstructs it.
  const reconstructed = latin1Bytes(base.text.replace(/startxref\n\d+/u, 'startxref\n999999'));

  it.each([
    { shape: 'an object larger than a parse window, from a RandomAccessSource', input: () => countedSource({ bytes: 0 }), status: 'intact' },
    { shape: 'the same file as one array', input: () => large, status: 'intact' },
    { shape: 'cross-reference streams whose Length does not hold', input: () => chain(2), status: 'tolerated' },
    { shape: 'a startxref past the end of the file', input: () => reconstructed, status: 'reconstructed' },
  ])('reports processed bytes that load $shape under exactly that maxLoadProcessedBytes and not one byte less', ({ input, status }) => {
    const spent = loadDocument(input(), paging).loadSpent.processedBytes;
    const atLimit = loadDocument(input(), { ...paging, maxLoadProcessedBytes: spent });
    expect([atLimit.structure.status, atLimit.loadSpent.processedBytes]).toStrictEqual([status, spent]);
    const below = () => loadDocument(input(), { ...paging, maxLoadProcessedBytes: spent - 1 });
    expect(below).toThrow(ResourceLimitError);
    expect(below).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('charges a RandomAccessSource what the same file costs as segments of sourcePageBytes, and reports the bytes it asked of the source', () => {
    const asked = { bytes: 0 };
    const spent = [countedSource(asked), pageSegments, large].map(input => loadDocument(input, paging).loadSpent);
    // A RandomAccessSource is read and charged as the same file in segments of sourcePageBytes, and a parse across segments is charged each byte once, as in the single array.
    expect([...spent, asked.bytes]).toStrictEqual([
      { processedBytes: 452_826, sourceReadBytes: 110_879 },
      { processedBytes: 452_826, sourceReadBytes: 0 },
      { processedBytes: 452_826, sourceReadBytes: 0 },
      110_879,
    ]);
  });

  it('is frozen', () => {
    const { loadSpent } = loadDocument(large);
    expect(Object.isFrozen(loadSpent)).toBe(true);
    expect(() => {
      // @ts-expect-error -- every field is read-only; a caller without type checking can still try to assign one.
      loadSpent.processedBytes = 0;
    }).toThrow(TypeError);
  });
});

describe('save modes', () => {
  it('refuses an incremental save of a reconstructed document', () => {
    const document = load(withStartxref(base.text, 5));
    expect(document.structure.status).toBe('reconstructed');
    expect(() => document.save({ mode: 'incremental' })).toThrow(InvalidArgumentError);
  });

  // The auto mode appends an update only to an intact file, so a tolerated one is rewritten.
  it('rewrites a tolerated document in auto mode', () => {
    const document = load(edited(base.text, '/Size 3', '/Size 2'));
    expect([document.structure.status, document.save().mode]).toStrictEqual(['tolerated', 'full']);
  });

  // Bytes after %%EOF make the file a tolerated one, and a startxref that names no cross-reference section has it reconstructed.
  it.each([
    { status: 'tolerated', damage: (text: string) => `${text}junk\n` },
    { status: 'reconstructed', damage: (text: string) => text.replace(/startxref\n\d+/u, 'startxref\n5') },
  ])('rewrites a signed document that is $status in auto mode only when told to invalidate its signatures', ({ status, damage }) => {
    const signed = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[7 0 R]/SigFlags 3>>>>' },
          pages,
          { number: 7, body: '<</FT/Sig/V<</Type/Sig/ByteRange[0 70 74 10]/Contents<0000>>>>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const intact = loadDocument(signed.bytes);
    const document = loadDocument(latin1Bytes(damage(signed.text)));
    const save = () => document.save();
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'signed-document' }));
    expect([
      document.structure.status,
      intact.save().mode,
      document.save({ invalidateSignatures: true }).mode,
      document.save({ mode: 'full' }).mode,
    ]).toStrictEqual([status, 'incremental', 'full', 'full']);
  });

  // ISO 32000-1:2008, 7.5.2: the catalog Version, when later than the header's, is the file's version.
  it.each([
    { name: 'direct', version: '/1.5', expected: pdfName('1.5') },
    { name: 'indirect', version: ' 9 0 R', expected: pdfReference(9, 0) },
  ])('keeps a $name catalog Version of 1.5 in a PDF 1.3 file that gains transparency', ({ version, expected }) => {
    const pdf = buildPdf(
      [
        {
          xref: 'classic',
          objects: [{ number: 1, body: `<</Type/Catalog/Pages 2 0 R/Version${version}>>` }, ...onePageTree, { number: 9, body: '/1.5' }],
          trailer: '/Root 1 0 R',
        },
      ],
      { header: '%PDF-1.3' },
    );
    const document = loadDocument(pdf.bytes);
    document.page(0).appendContent(builder => {
      builder.graphicsState({ fillAlpha: 0.5 });
    });
    const saved = document.save();
    expect([saved.warnings, loadDocument(saved.chunks).catalog().get(pdfName('Version').bytes)]).toStrictEqual([[], expected]);
  });
});

describe('an append that fails', () => {
  // The failed append's own nested append has written an image, a group and a transparent state, and its callback a locked layer, before it throws.
  it('forgets the image and group objects, the group being written and the versions that only the append needed', () => {
    const file = buildPdf(
      [
        {
          xref: 'classic',
          objects: [
            catalog,
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ],
      { header: '%PDF-1.3' },
    );
    const document = loadDocument(file.bytes);
    const image = document.image({ width: 1, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(128) });
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(9), pt(9)) }, content => {
      content.fillColor(gray(0.5));
      content.path(path => path.rect(0, 0, 9, 9));
      content.fill('nonzero');
    });
    const draw = (content: ContentBuilder): void => {
      content.image(image, [9, 0, 0, 9, 0, 0]);
      content.group(group, [1, 0, 0, 1, 0, 0]);
    };
    const failure = new RangeError('stop');
    expect(() => {
      document.page(0).appendContent(() => {
        document.page(0).appendContent(content => {
          content.graphicsState({ fillAlpha: 0.5 });
          draw(content);
        });
        document.optionalContentGroup('Undone', { locked: true });
        throw failure;
      });
    }).toThrow(failure);
    const untouched = document.save();
    expect([untouched.warnings, reload(untouched).catalog().get(pdfName('Version').bytes)]).toStrictEqual([[], undefined]);
    group.pieceInfo({
      lastModified: pdfDate({ year: 2026, month: 1, day: 2, hour: 0, minute: 0, second: 0, offset: 'Z' }),
      data: { Example: { private: { kind: 'null' } } },
    });
    document.page(0).appendContent(draw);
    const saved = reload(document.save());
    const drawn = ['Im1', 'Fm1'].map(name => pageResource(saved, 0, 'XObject', name));
    expect([
      drawn.map(object => entry(saved, object, 'Subtype')),
      drawn.map(object => object.kind === 'stream' && object.dictionary.has(pdfName('PieceInfo').bytes)),
    ]).toStrictEqual([
      [pdfName('Image'), pdfName('Form')],
      [false, true],
    ]);
  });
});

describe('catalog edits while drawing a form', () => {
  it('reports a catalog replaced by a non-dictionary before installing the form layers', () => {
    const source = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[5 0 R]/D<<>>>>>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</Properties<</Layer 5 0 R>>>>/Contents 4 0 R>>' },
            { number: 4, body: streamBody('', '/OC /Layer BDC 1 2 3 4 re f EMC') },
            { number: 5, body: '<</Type/OCG/Name(Ink)>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const target = loadDocument(onePage.bytes);
    const form = placePage(target, source, 0);
    const pageReference = target.page(0).reference;
    const before = target.get(pageReference);
    target.set(pdfReference(1, 0), pdfInteger(17));
    const draw = (): void => {
      target.page(0).appendContent(content => {
        content.form(form, [1, 0, 0, 1, 0, 0]);
      });
    };
    expect(draw).toThrow(ParseError);
    expect(draw).toThrow(expect.objectContaining({ offset: 0 }));
    expect([target.get(pdfReference(1, 0)), target.get(pageReference)]).toStrictEqual([pdfInteger(17), before]);
  });
});

describe('copies handed out', () => {
  it('returns a fresh catalog on every call and refuses a catalog replaced by a non-dictionary', () => {
    const document = loadDocument(base.bytes);
    document.catalog().delete(pdfName('Pages').bytes);
    const kept = document.catalog().get(pdfName('Pages').bytes);
    document.set(pdfReference(1, 0), pdfInteger(1));
    expect([kept, attempt(() => document.catalog())]).toStrictEqual([pdfReference(2, 0), 'ParseError']);
  });

  it('returns a copy of the section list', () => {
    const document = loadDocument(base.bytes);
    const [section] = document.structure.sections;
    Reflect.set(section ?? {}, 'offset', 1);
    expect(document.structure.sections).toStrictEqual([{ kind: 'classic', offset: base.sections[0] }]);
  });
});

describe('replacing the data of a stream', () => {
  // ISO 32000-1:2008, 7.3.8.2, Table 5: Filter, DecodeParms, Length and DL describe the data.
  it('keeps the entries of its dictionary that do not describe the data', () => {
    const body = streamBody('/Filter/ASCIIHexDecode/DecodeParms null/DL 3/Kept(value)', '616263>');
    const document = loadDocument(buildPdf([{ xref: 'classic', objects: [catalog, pages, { number: 5, body }], trailer: '/Root 1 0 R' }]).bytes);
    const reference = pdfReference(5, 0);
    document.replaceStreamData(reference, latin1Bytes('new data'), { filter: 'FlateDecode' });
    const reloaded = loadDocument(document.save().toBytes());
    const stream = reloaded.encodedStream(reference);
    expect([latin1Text(reloaded.decodeStream(reference).data), objectText(pdfDictionary(stream.dictionary))]).toStrictEqual([
      'new data',
      `<</Filter/FlateDecode/Kept(value)/Length ${String(stream.data.byteLength)}>>`,
    ]);
  });
});

describe('edits made with borrowed values', () => {
  const values = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        catalog,
        pages,
        { number: 3, body: '2.5' },
        { number: 4, body: '(s)' },
        { number: 5, body: '<</N <</A 1>> /B [1 (t)]>>' },
        { number: 6, body: '[1 2.5 (s) /N <</A 1>>]' },
      ],
    },
  ]);
  const [real, string, nested, array] = [3, 4, 5, 6].map(number => pdfReference(number, 0));
  if (real === undefined || string === undefined || nested === undefined || array === undefined) {
    throw new Error('the fixture names four objects');
  }

  it('saves values from read given to set and object as it saves the same values from get', () => {
    const edited = (take: (document: LoadedDocument, reference: PdfReference) => PdfObject | ReadonlyPdfObject): Uint8Array => {
      const document = loadDocument(values.bytes);
      // Each object takes another's value, so an edit that kept the old value would save different bytes.
      const moves = [
        [real, array],
        [string, nested],
        [nested, string],
        [array, real],
      ] as const;
      document.object(take(document, nested));
      const taken = moves.map(([, from]) => take(document, from));
      moves.forEach(([to], index) => {
        const value = taken[index];
        if (value !== undefined) {
          document.set(to, value);
        }
      });
      return document.save({ mode: 'full' }).toBytes();
    };
    const fromRead = edited((document, reference) => document.read(reference));
    const reloaded = loadDocument(fromRead);
    expect(fromRead).toStrictEqual(edited((document, reference) => document.get(reference)));
    expect([real, string, nested, array, pdfReference(7, 0)].map(reference => written(reloaded.get(reference)))).toStrictEqual([
      '[1 2.5 (s) /N <</A 1>>]',
      '<</N<</A 1>>/B[1 (t)]>>',
      '(s)',
      '2.5',
      '<</N<</A 1>>/B[1 (t)]>>',
    ]);
  });

  it('saves borrowed values placed in a dictionary through ownedCopy as it saves the same values from get', () => {
    const edited = (take: (document: LoadedDocument) => readonly [PdfObject, ReadonlyArray<PdfDirectObject>]): Uint8Array => {
      const document = loadDocument(values.bytes);
      const [dictionary, items] = take(document);
      if (dictionary.kind !== 'dictionary') {
        throw new Error('the fixture must hold a dictionary');
      }
      items.forEach((item, index) => {
        dictionary.entries.set(pdfName(`I${String(index)}`).bytes, item);
      });
      document.set(nested, dictionary);
      return document.save({ mode: 'full' }).toBytes();
    };
    // The items of a borrowed array are typed as direct values, so their owned copies go into a dictionary with no narrowing.
    const fromRead = edited(document => {
      const borrowed = document.read(array);
      return [ownedCopy(document.read(nested)), borrowed.kind === 'array' ? borrowed.items.map(item => ownedCopy(item)) : []];
    });
    const fromGet = edited(document => {
      const owned = document.get(array);
      return [document.get(nested), owned.kind === 'array' ? owned.items : []];
    });
    expect(fromRead).toStrictEqual(fromGet);
    expect(written(loadDocument(fromRead).get(nested))).toBe('<</N<</A 1>>/B[1 (t)]/I0 1/I1 2.5/I2(s)/I3/N/I4<</A 1>>>>');
  });

  it('leaves the borrowed value unchanged when its owned copy is changed', () => {
    const document = loadDocument(values.bytes);
    const copy = ownedCopy(document.read(array));
    if (copy.kind !== 'array') {
      throw new Error('the fixture must hold an array');
    }
    const [first, , text, , inner] = copy.items;
    if (first?.kind !== 'integer' || text?.kind !== 'string' || inner?.kind !== 'dictionary') {
      throw new Error('the fixture must hold an integer, a string and a dictionary');
    }
    first.value = 9;
    text.bytes.fill(0x78);
    inner.entries.set(pdfName('A').bytes, pdfInteger(2));
    copy.items.push(pdfInteger(3));
    expect(written(document.get(array))).toBe('[1 2.5 (s) /N <</A 1>>]');
    expect(written(copy)).toBe('[9 2.5 (x) /N <</A 2>> 3]');
  });
});

// A dictionary over a Map the caller keeps, implementing the public ReadonlyPdfDictionary (object/pdfObject.ts:61-66) so that it holds values from read without copying them.
class MapEntries implements ReadonlyPdfDictionary {
  readonly #map: ReadonlyMap<string, readonly [Uint8Array, ReadonlyPdfDirectObject]>;
  constructor(map: ReadonlyMap<string, readonly [Uint8Array, ReadonlyPdfDirectObject]>) {
    this.#map = map;
  }
  get(nameBytes: Uint8Array): ReadonlyPdfDirectObject | undefined {
    return this.#map.get(latin1Text(nameBytes))?.[1];
  }
  has(nameBytes: Uint8Array): boolean {
    return this.#map.has(latin1Text(nameBytes));
  }
  get size(): number {
    return this.#map.size;
  }
  entries(): IterableIterator<readonly [Uint8Array, ReadonlyPdfDirectObject]> {
    return this.#map.values();
  }
}
const entryMap = (pairs: ReadonlyArray<readonly [string, ReadonlyPdfDirectObject]>): Map<string, readonly [Uint8Array, ReadonlyPdfDirectObject]> =>
  new Map(pairs.map(([key, value]) => [key, [latin1Bytes(key), value] as const]));
// Object 7 is an Indexed colour space (ISO 32000-1:2008, 8.6.6.3) whose lookup string reads differently backwards.
const indexed = buildPdf([
  { xref: 'classic', trailer: '/Root 1 0 R', objects: [catalog, pages, { number: 7, body: '[/Indexed/DeviceRGB 1 <0A1B2C3D4E5F>]' }] },
]);
const space = pdfReference(7, 0);
// An image dictionary `width` samples wide whose ColorSpace is `colorSpace`, so that two images differ in Width.
const imageMap = (width: number, colorSpace: ReadonlyPdfDirectObject): Map<string, readonly [Uint8Array, ReadonlyPdfDirectObject]> =>
  entryMap([
    ['Type', pdfName('XObject')],
    ['Subtype', pdfName('Image')],
    ['Width', pdfInteger(width)],
    ['Height', pdfInteger(1)],
    ['BitsPerComponent', pdfInteger(8)],
    ['ColorSpace', colorSpace],
  ]);
const directValue = (value: PdfObject | ReadonlyPdfObject): ReadonlyPdfDirectObject => {
  if (value.kind === 'stream') {
    throw new Error('the fixture holds a direct value');
  }
  return value;
};

describe('dictionaries of borrowed values that the caller builds', () => {
  it('saves values from read held in such a dictionary and given to object as it saves the same values from get', () => {
    const edited = (
      take: (document: LoadedDocument, reference: PdfReference) => PdfObject | ReadonlyPdfObject,
    ): readonly [Uint8Array, ReadonlyArray<PdfReference>, readonly [string, string]] => {
      const document = loadDocument(indexed.bytes);
      const colorSpace = directValue(take(document, space));
      const before = written(ownedCopy(document.read(space)));
      const images = [1, 2].map(width =>
        document.object({ kind: 'stream', dictionary: new MapEntries(imageMap(width, colorSpace)), data: latin1Bytes('ab'.slice(0, width)) }),
      );
      const bytes = document.save({ mode: 'full' }).toBytes();
      return [bytes, images, [before, written(ownedCopy(document.read(space)))]];
    };
    const [fromRead, images, spaceText] = edited((document, reference) => document.read(reference));
    const [fromGet] = edited((document, reference) => document.get(reference));
    const reloaded = loadDocument(fromRead);
    expect(fromRead).toStrictEqual(fromGet);
    expect([...images, space].map(reference => written(reloaded.get(reference)))).toStrictEqual([
      '<</Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/Indexed /DeviceRGB 1 <0A1B2C3D4E5F>]/Length 1>>\nstream\na\nendstream',
      '<</Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace[/Indexed /DeviceRGB 1 <0A1B2C3D4E5F>]/Length 2>>\nstream\nab\nendstream',
      '[/Indexed /DeviceRGB 1 <0A1B2C3D4E5F>]',
    ]);
    expect(spaceText).toStrictEqual(['[/Indexed /DeviceRGB 1 <0A1B2C3D4E5F>]', '[/Indexed /DeviceRGB 1 <0A1B2C3D4E5F>]']);
  });

  it('keeps the dictionary it was given when the caller replaces an entry of its map afterwards', () => {
    const changed = loadDocument(indexed.bytes);
    const unchanged = loadDocument(indexed.bytes);
    const map = imageMap(1, directValue(changed.read(space)));
    changed.object({ kind: 'stream', dictionary: new MapEntries(map), data: latin1Bytes('a') });
    unchanged.object({ kind: 'stream', dictionary: new MapEntries(imageMap(1, directValue(unchanged.read(space)))), data: latin1Bytes('a') });
    map.set('ColorSpace', [latin1Bytes('ColorSpace'), pdfName('DeviceGray')]);
    expect(changed.save({ mode: 'full' }).toBytes()).toStrictEqual(unchanged.save({ mode: 'full' }).toBytes());
  });

  it('checks the names such a dictionary yields as PdfDictionaryEntries.set checks them', () => {
    const document = loadDocument(indexed.bytes);
    const [atLimit, pastLimit] = [127, 128].map(length => new MapEntries(entryMap([['A'.repeat(length), pdfInteger(1)]])));
    if (atLimit === undefined || pastLimit === undefined) {
      throw new Error('two dictionaries were built');
    }
    const accepted = document.object({ kind: 'dictionary', entries: atLimit });
    expect(() => document.object({ kind: 'dictionary', entries: pastLimit })).toThrow(InvalidArgumentError);
    expect(written(loadDocument(document.save({ mode: 'full' }).toBytes()).get(accepted))).toBe(`<</${'A'.repeat(127)} 1>>`);
  });
});

describe('generation mismatches', () => {
  // A newer revision with a valid Root would let a reconstruction load the file; the mismatch in the revision the chain reads must still be reported as such.
  it('reports a generation mismatch met through the cross-reference chain rather than reconstructing', () => {
    const revisions = buildPdf([
      { xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 1 R' },
      { xref: 'classic', objects: [{ number: 3, body: '(x)' }], trailer: '/Root 1 0 R' },
    ]);
    const older = edited(revisions.text, /startxref\n\d+\n%%EOF\n$/u, `startxref\n${String(revisions.sections[0])}\n%%EOF\n`);
    expect(() => load(older)).toThrow(GenerationMismatchError);
  });

  it('reads a mismatched reference as null with a warning when asked, and throws by default', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R/Extra 3 1 R>>' }, pages, { number: 3, body: '(x)' }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const lenient = loadDocument(pdf.bytes, { generationMismatch: 'null' });
    expect([lenient.get(pdfReference(3, 1)), summary(lenient)]).toStrictEqual([{ kind: 'null' }, ['intact', ['generation-mismatch']]]);
    expect(() => loadDocument(pdf.bytes).get(pdfReference(3, 1))).toThrow(GenerationMismatchError);
  });
});

describe('reading a stream without its data', () => {
  // Object 3 is an image stream, 4 a dictionary, 5 a free entry of generation 1 and 6 a number the file does not use.
  const pdf = buildPdf([
    {
      xref: 'classic',
      objects: [
        catalog,
        pages,
        { number: 3, body: streamBody('/Type/XObject/Subtype/Image/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'abcd') },
        { number: 4, body: '<</A 1>>' },
      ],
      free: [{ number: 5, generation: 1 }],
      trailer: '/Root 1 0 R',
    },
  ]);

  type ReadOutcome =
    | { readonly value: ReadonlyPdfObjectWithoutData; readonly warnings: ReturnType<typeof summary> }
    | { readonly error: readonly [string, string | undefined]; readonly warnings: ReturnType<typeof summary> };

  // What a read of object `number` on a freshly loaded document, after `prepare`, returns or throws, and the warnings it leaves.
  const outcome = (
    options: LoadOptions,
    [number, generation]: readonly [number, number],
    streamData?: 'omit' | 'memory',
    prepare?: (document: LoadedDocument) => void,
  ): ReadOutcome => {
    const document = loadDocument(pdf.bytes, options);
    prepare?.(document);
    const reference = pdfReference(number, generation);
    try {
      return { value: streamData === undefined ? document.read(reference) : document.read(reference, { streamData }), warnings: summary(document) };
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      return { error: [error.name, 'reason' in error && typeof error.reason === 'string' ? error.reason : undefined], warnings: summary(document) };
    }
  };

  it("gives a stream's dictionary alone", () => {
    const document = loadDocument(pdf.bytes);
    const stream = document.read(pdfReference(3, 0));
    if (stream.kind !== 'stream') {
      throw new Error('expected a stream');
    }
    expect(document.read(pdfReference(3, 0), { streamData: 'omit' })).toStrictEqual({ kind: 'stream', dictionary: stream.dictionary });
  });

  it.each<readonly [string, number, ((document: LoadedDocument) => void) | undefined]>([
    ['a dictionary', 4, undefined],
    ['a free object', 5, undefined],
    ['a number the file does not use', 6, undefined],
    [
      'a deleted object',
      4,
      document => {
        document.delete(pdfReference(4, 0));
      },
    ],
  ])('reads %s as read does', (_name, number, prepare) => {
    const read = outcome({}, [number, 0], undefined, prepare);
    expect([outcome({}, [number, 0], 'omit', prepare), outcome({}, [number, 0], 'memory', prepare)]).toStrictEqual([read, read]);
  });

  it.each(['error', 'null'] as const)('reads a mismatched generation under the %s policy as read does', generationMismatch => {
    expect(outcome({ generationMismatch }, [3, 1], 'omit')).toStrictEqual(outcome({ generationMismatch }, [3, 1]));
  });

  it("reads a stream's data with streamData 'memory' as read does by default", () => {
    expect(outcome({}, [3, 0], 'memory')).toStrictEqual(outcome({}, [3, 0]));
  });

  it.each<readonly [string, unknown]>([
    ['options that are not an object', 'omit'],
    ['null options', null],
    ['a streamData the read does not know', { streamData: 'source' }],
  ])('refuses %s', (_name, options) => {
    const document = loadDocument(pdf.bytes);
    const read = (): void => {
      // @ts-expect-error The value is not ReadOptions, which the declared type refuses and the read refuses too.
      document.read(pdfReference(3, 0), options);
    };
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'stream-options' }));
  });
});

// One revision of a generated file: its cross-reference form and the bodies of objects 3 onwards.
interface Revision {
  readonly xref: 'classic' | 'stream';
  readonly bodies: ReadonlyArray<string>;
}

// A file whose catalog refers to objects 3 onwards, so that comparing documents compares them; later revisions replace the first objects.
const generated = (revisions: ReadonlyArray<Revision>): Uint8Array => {
  const count = Math.max(...revisions.map(revision => revision.bodies.length));
  const references = Array.from({ length: count }, (_, index) => `${String(index + 3)} 0 R`).join(' ');
  const sections = revisions.map((revision, position): TestSection => {
    const bodies = position === 0 ? Array.from({ length: count }, (_, index) => revision.bodies[index % revision.bodies.length] ?? 'null') : revision.bodies;
    const objects = bodies.map((body, index) => ({ number: index + 3, body }));
    return {
      xref: revision.xref,
      objects: position === 0 ? [{ number: 1, body: `<</Type/Catalog/Pages 2 0 R/Extra[${references}]>>` }, ...onePageTree, ...objects] : objects,
      trailer: '/Root 1 0 R',
    };
  });
  return buildPdf(sections).bytes;
};

// What a reader sees of a document: its structure, warnings, pages and every object a generated file can number.
const observed = (document: LoadedDocument): Array<unknown> => [
  document.structure,
  document.warnings,
  document.pageCount,
  Array.from({ length: 24 }, (_, index) => contiguousValue(document.get(pdfReference(index + 1, 0)))),
];

const revision = fc.record({
  xref: fc.constantFrom('classic', 'stream'),
  bodies: fc.array(fc.constantFrom('(text)', '42', '[1 2]', '<</A 1>>', '/Name', '3.5', 'true'), { minLength: 1, maxLength: 4 }),
});

const files = fc.array(revision, { minLength: 1, maxLength: 2 }).map(generated);

const written = (value: PdfObject | undefined): string => (value === undefined ? 'absent' : latin1Text(serializeObject(value, { fractionDigits: 6 })));

describe('values nested past the call stack', () => {
  const root = '/Root 1 0 R';
  // Written as serializeObject writes them, so that reading back and writing again gives the same bytes.
  const bodies = {
    array: `${'['.repeat(100_000)}7${']'.repeat(100_000)}`,
    dictionary: `${'<</A'.repeat(100_000)} 7${'>>'.repeat(100_000)}`,
  } as const;
  // Each array is one value and each dictionary one value and its key one more, so the dictionaries need 200,001.
  const options = { maxNesting: 100_000, maxObjectValues: 200_001 };

  describe.each(['array', 'dictionary'] as const)('%s nested 100,000 levels deep', kind => {
    const body = bodies[kind];
    const sections: Record<'classic' | 'object-stream', Array<TestSection>> = {
      classic: [{ xref: 'classic', objects: [catalog, pages, limitedObject(body)], trailer: root }],
      'object-stream': [{ xref: 'stream', objects: [catalog, pages], objectStreams: [{ number: 4, members: [limitedObject(body)] }], trailer: root }],
    };

    it.each([
      { place: 'classic', described: 'an object in a classic file' },
      { place: 'object-stream', described: 'an object-stream member' },
    ] as const)('reads back, saves and reloads it as $described', ({ place }) => {
      const document = loadDocument(buildPdf(sections[place]).bytes, options);
      const full = loadDocument(document.save({ mode: 'full' }).toBytes(), options);
      const incremental = loadDocument(document.save({ mode: 'incremental' }).toBytes(), options);
      expect([document, full, incremental].map(loaded => written(loaded.get(pdfReference(3, 0))))).toStrictEqual([body, body, body]);
    });

    it('refuses it under a maxNesting one level short', () => {
      const document = loadDocument(buildPdf(sections.classic).bytes, { ...options, maxNesting: 99_999 });
      expect(resourceLimit(() => document.get(pdfReference(3, 0)))).toMatchObject({ reason: 'max-nesting' });
    });
  });
});

it.each([
  { depth: 63, status: 'intact', section: 'stream', warnings: [] },
  { depth: 64, status: 'reconstructed', section: undefined, warnings: ['xref-reconstructed'] },
])('reloads a full save with a trailer value nested $depth levels as $status', ({ depth, status, section, warnings }) => {
  const body = `${'['.repeat(depth)}7${']'.repeat(depth)}`;
  const pdf = buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: `/Root 1 0 R/Private${body}` }]);
  const document = loadDocument(pdf.bytes);
  expect([document.structure.status, document.warnings]).toStrictEqual(['intact', []]);

  const reloaded = loadDocument(document.save({ mode: 'full' }).toBytes());
  const structure = reloaded.structure;
  expect([
    structure.status,
    structure.lastSectionKind,
    reloaded.warnings.map(warning => warning.code),
    written(structure.trailer.get(pdfName('Private').bytes)),
  ]).toStrictEqual([status, section, warnings, body]);
});

describe('properties', () => {
  it('saves a document so that it loads back the same in every mode', async () => {
    await fc.assert(
      fc.property(files, fc.constantFrom('auto', 'incremental', 'full'), (bytes, mode) => {
        const document = loadDocument(bytes);
        expect(compareDocuments(document, loadDocument(document.save({ mode }).chunks)).differences).toStrictEqual([]);
      }),
    );
  });

  it('loads input split into segments at any bytes as it loads the contiguous bytes', async () => {
    await fc.assert(
      fc.property(
        files.chain(bytes => fc.tuple(fc.constant(bytes), fc.uniqueArray(fc.integer({ min: 1, max: bytes.length - 1 }), { maxLength: 6 }))),
        ([bytes, cuts]) => {
          const ends = [...cuts.toSorted((left, right) => left - right), bytes.length];
          const segments = ends.map((end, index) => bytes.subarray(index === 0 ? 0 : (ends[index - 1] ?? 0), end));
          expect(observed(loadDocument(segments))).toStrictEqual(observed(loadDocument(bytes)));
        },
      ),
    );
  });

  it('loads a file cut at any byte or throws one of the documented errors', async () => {
    await fc.assert(
      fc.property(
        files.chain(bytes => fc.tuple(fc.constant(bytes), fc.integer({ min: 0, max: bytes.length }))),
        ([bytes, cut]) => {
          // Either loaded or refused with a documented error, never a TypeError or RangeError from inside the parser.
          expect(loadOutcome(bytes.slice(0, cut))).toBe('loaded or documented');
        },
      ),
    );
  });
});

describe('object locations', () => {
  const section: TestSection = {
    xref: 'stream',
    objects: [catalog, pages, { number: 6, generation: 3, body: '(file)' }],
    objectStreams: [
      {
        number: 8,
        members: [
          { number: 4, body: '42' },
          { number: 3, body: '(member)' },
        ],
        encoding: 'flate',
      },
      { number: 9, members: [{ number: 5, body: '/Other' }], encoding: 'flate' },
    ],
    free: [{ number: 7, generation: 2 }],
    trailer: '/Root 1 0 R',
  };

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 1],
    ['a different kind', { ...pdfReference(1, 0), kind: 'integer' }],
    ['a missing object number', { kind: 'reference', generation: 0 }],
    ['a missing generation', { kind: 'reference', objectNumber: 1 }],
    ['a string object number', { kind: 'reference', objectNumber: '1', generation: 0 }],
    ['a string generation', { kind: 'reference', objectNumber: 1, generation: '0' }],
    ['a fractional object number', { kind: 'reference', objectNumber: 1.5, generation: 0 }],
    ['a fractional generation', { kind: 'reference', objectNumber: 1, generation: 0.5 }],
    ['a NaN object number', { kind: 'reference', objectNumber: Number.NaN, generation: 0 }],
    ['an infinite object number', { kind: 'reference', objectNumber: Number.POSITIVE_INFINITY, generation: 0 }],
    ['an infinite generation', { kind: 'reference', objectNumber: 1, generation: Number.NEGATIVE_INFINITY }],
    ['an object number past the safe integers', { kind: 'reference', objectNumber: Number.MAX_SAFE_INTEGER + 1, generation: 0 }],
    ['an object number below the safe integers', { kind: 'reference', objectNumber: Number.MIN_SAFE_INTEGER - 1, generation: 0 }],
    ['a generation past the safe integers', { kind: 'reference', objectNumber: 1, generation: Number.MAX_SAFE_INTEGER + 1 }],
    ['a generation below the safe integers', { kind: 'reference', objectNumber: 1, generation: Number.MIN_SAFE_INTEGER - 1 }],
  ] as const)('refuses %s as an object location reference', (_label, reference) => {
    const document = loadDocument(base.bytes);
    const input = Object.defineProperty({ reference: pdfReference(1, 0) }, 'reference', { value: reference });
    const locate = () => document.objectLocation(input.reference);
    expect(locate).toThrow(InvalidArgumentError);
    expect(locate).toThrow(expect.objectContaining({ code: 'invalid-argument', reason: undefined }));
  });

  it.each(['classic', 'stream'] as const)('reports file offsets, free entries and absent numbers in a %s cross-reference section', xref => {
    const pdf = buildPdf([
      { xref, objects: [catalog, pages, { number: 4, generation: 3, body: '(file)' }], free: [{ number: 3, generation: 2 }], trailer: '/Root 1 0 R' },
    ]);
    const document = loadDocument(pdf.bytes);
    expect([
      document.objectLocation(pdfReference(1, 0)),
      document.objectLocation(pdfReference(4, 3)),
      document.objectLocation(pdfReference(3, 2)),
      document.objectLocation(pdfReference(3, 0)),
      document.objectLocation(pdfReference(xref === 'classic' ? 5 : 6, 0)),
      document.objectLocation(pdfReference(2_147_483_647, 65_535)),
    ]).toStrictEqual([
      { kind: 'file', offset: pdf.offsets.get(1) },
      { kind: 'file', offset: pdf.offsets.get(4) },
      { kind: 'free' },
      { kind: 'free' },
      { kind: 'absent' },
      { kind: 'absent' },
    ]);
  });

  it('reports the containing stream and zero-based index in member order', () => {
    const pdf = buildPdf([section]);
    const document = loadDocument(pdf.bytes);
    expect([3, 4, 5, 8, 9, 10, 11].map(number => document.objectLocation(pdfReference(number, 0)))).toStrictEqual([
      { kind: 'object-stream', stream: 8, index: 1 },
      { kind: 'object-stream', stream: 8, index: 0 },
      { kind: 'object-stream', stream: 9, index: 0 },
      { kind: 'file', offset: pdf.offsets.get(8) },
      { kind: 'file', offset: pdf.offsets.get(9) },
      { kind: 'file', offset: pdf.sections[0] },
      { kind: 'absent' },
    ]);
  });

  it.each(['error', 'null'] as const)('reports the generation in use for mismatched in-use generations under the %s policy', generationMismatch => {
    const pdf = buildPdf([section]);
    const document = loadDocument(pdf.bytes, { generationMismatch });
    expect([
      document.objectLocation(pdfReference(6, 0)),
      document.objectLocation(pdfReference(6, 2)),
      document.objectLocation(pdfReference(6, 3)),
      document.objectLocation(pdfReference(6, 4)),
      document.objectLocation(pdfReference(3, 0)),
      document.objectLocation(pdfReference(3, 1)),
      document.objectLocation({ kind: 'reference', objectNumber: 3, generation: -1 }),
    ]).toStrictEqual([
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'file', offset: pdf.offsets.get(6) },
      { kind: 'other-generation', generation: 3 },
      { kind: 'object-stream', stream: 8, index: 1 },
      { kind: 'other-generation', generation: 0 },
      { kind: 'other-generation', generation: 0 },
    ]);
    expect(document.warnings).toStrictEqual([]);
  });

  it.each(['classic', 'stream'] as const)('answers references outside the bounds of a written reference as a %s cross-reference section reads them', xref => {
    const pdf = buildPdf([
      { xref, objects: [catalog, pages, { number: 4, generation: 3, body: '(file)' }], free: [{ number: 5, generation: 2 }], trailer: '/Root 1 0 R' },
    ]);
    const document = loadDocument(pdf.bytes);
    const at = (objectNumber: number, generation: number) => document.objectLocation({ kind: 'reference', objectNumber, generation });
    expect([
      // Object number 0 heads the free list in either kind of section.
      at(0, 0),
      at(0, 65_535),
      at(1, 0),
      // The limits of the object number: below the written minimum, at and past the written maximum, and the safe integers.
      at(-1, 0),
      at(2_147_483_647, 0),
      at(2_147_483_648, 0),
      at(Number.MAX_SAFE_INTEGER, 0),
      at(Number.MIN_SAFE_INTEGER, 0),
      // The limits of the generation of an object in use: below the written minimum, at and past the written maximum, and the safe integers.
      at(4, -1),
      at(4, 0),
      at(4, 65_535),
      at(4, 65_536),
      at(4, Number.MAX_SAFE_INTEGER),
      at(4, Number.MIN_SAFE_INTEGER),
      // The same limits on a free entry, which answers for every generation.
      at(5, -1),
      at(5, 65_536),
      // A number nothing indexes answers for every generation.
      at(20, 65_536),
      at(20, -1),
    ]).toStrictEqual([
      { kind: 'free' },
      { kind: 'free' },
      { kind: 'file', offset: pdf.offsets.get(1) },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'free' },
      { kind: 'free' },
      { kind: 'absent' },
      { kind: 'absent' },
    ]);
  });

  it('answers a reference the parser reads as the resolver reads it', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [
          catalog,
          pages,
          { number: 4, body: '(file)' },
          { number: 9, body: '[0 0 R 2147483648 0 R -1 0 R 4 70000 R 4 -2 R 4 0 R 3 0 R 3 1 R 7 0 R 5 0 R 6 0 R 12 0 R]' },
        ],
        objectStreams: [
          {
            number: 8,
            members: [
              { number: 3, body: '(member)' },
              { number: 6, body: '/Other' },
            ],
            encoding: 'flate',
          },
        ],
        free: [{ number: 7, generation: 2 }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const document = loadDocument(pdf.bytes);
    const held = document.get(pdfReference(9, 0));
    if (held.kind !== 'array') {
      throw new Error('the fixture holds an array');
    }
    const references = held.items.filter(item => item.kind === 'reference');
    expect(references.map(({ objectNumber, generation }) => [objectNumber, generation])).toStrictEqual([
      [0, 0],
      [2_147_483_648, 0],
      [-1, 0],
      [4, 70_000],
      [4, -2],
      [4, 0],
      [3, 0],
      [3, 1],
      [7, 0],
      [5, 0],
      [6, 0],
      [12, 0],
    ]);
    const outcome = (generationMismatch: 'error' | 'null') => {
      const reading = loadDocument(pdf.bytes, { generationMismatch });
      return references.map(reference => {
        const location = reading.objectLocation(reference);
        try {
          return [location.kind, reading.get(reference).kind];
        } catch (error) {
          return [location.kind, error instanceof GenerationMismatchError ? 'GenerationMismatchError' : 'unexpected'];
        }
      });
    };
    expect(outcome('error')).toStrictEqual([
      ['free', 'null'],
      ['absent', 'null'],
      ['absent', 'null'],
      ['other-generation', 'GenerationMismatchError'],
      ['other-generation', 'GenerationMismatchError'],
      ['file', 'string'],
      ['object-stream', 'string'],
      ['other-generation', 'GenerationMismatchError'],
      ['free', 'null'],
      ['absent', 'null'],
      ['object-stream', 'name'],
      ['absent', 'null'],
    ]);
    expect(outcome('null')).toStrictEqual([
      ['free', 'null'],
      ['absent', 'null'],
      ['absent', 'null'],
      ['other-generation', 'null'],
      ['other-generation', 'null'],
      ['file', 'string'],
      ['object-stream', 'string'],
      ['other-generation', 'null'],
      ['free', 'null'],
      ['absent', 'null'],
      ['object-stream', 'name'],
      ['absent', 'null'],
    ]);
  });

  it('answers references outside the bounds of a written reference in a reconstructed index', () => {
    const pdf = buildPdf([section]);
    const document = loadDocument(pdf.bytes.subarray(0, pdf.sections[0]));
    expect(document.structure.status).toBe('reconstructed');
    const at = (objectNumber: number, generation: number) => document.objectLocation({ kind: 'reference', objectNumber, generation });
    expect([
      at(0, 0),
      at(0, 65_535),
      at(-1, 0),
      at(2_147_483_647, 0),
      at(2_147_483_648, 0),
      at(Number.MAX_SAFE_INTEGER, 0),
      at(Number.MIN_SAFE_INTEGER, 0),
      at(6, -1),
      at(6, 3),
      at(6, 65_535),
      at(6, 65_536),
      at(6, Number.MAX_SAFE_INTEGER),
      at(3, 0),
      at(3, -1),
      at(3, 1),
      at(3, 65_536),
    ]).toStrictEqual([
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'other-generation', generation: 3 },
      { kind: 'file', offset: pdf.offsets.get(6) },
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'other-generation', generation: 3 },
      { kind: 'object-stream', stream: 8, index: 1 },
      { kind: 'other-generation', generation: 0 },
      { kind: 'other-generation', generation: 0 },
      { kind: 'other-generation', generation: 0 },
    ]);
  });

  it('reads no objects and spends no budget inside or outside an operation', () => {
    const document = loadDocument(buildPdf([section]).bytes, { parsedObjectCacheBytes: 0 });
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('a loaded document must have internals');
    }
    const reads: Array<number> = [];
    const expected = [{ kind: 'object-stream', stream: 8, index: 1 }, { kind: 'absent' }, { kind: 'free' }];
    const locations = () => [3, 11, 7].map(number => document.objectLocation(pdfReference(number, 0)));
    parts.objects.store.watch(
      number => reads.push(number),
      () => {
        expect(locations()).toStrictEqual(expected);
        withOperation([document], { maxProcessedBytes: 0, maxImageBytes: 0 }, () => {
          const meter = currentMeter();
          expect([locations(), meter.used, currentMeter() === meter]).toStrictEqual([expected, 0, true]);
        });
      },
    );
    expect([reads, document.warnings]).toStrictEqual([[], []]);
  });

  it.each(['classic', 'stream'] as const)('reports recovered locations after losing the %s cross-reference section', xref => {
    const pdf = buildPdf([
      xref === 'stream' ? section : { xref, objects: [catalog, pages, { number: 6, generation: 3, body: '(file)' }], trailer: '/Root 1 0 R' },
    ]);
    const document = loadDocument(pdf.bytes.subarray(0, pdf.sections[0]));
    expect(document.structure.status).toBe('reconstructed');
    withOperation([document], { maxProcessedBytes: 0, maxImageBytes: 0 }, () => {
      expect([
        document.objectLocation(pdfReference(6, 3)),
        document.objectLocation(pdfReference(3, 0)),
        document.objectLocation(pdfReference(7, 2)),
        currentMeter().used,
      ]).toStrictEqual([
        { kind: 'file', offset: pdf.offsets.get(6) },
        xref === 'stream' ? { kind: 'object-stream', stream: 8, index: 1 } : { kind: 'absent' },
        { kind: 'absent' },
        0,
      ]);
    });
  });

  it('keeps source locations after edits and deletion, and reports new objects absent until reloaded', () => {
    const pdf = buildPdf([section]);
    const document = loadDocument(pdf.bytes);
    document.set(pdfReference(3, 0), pdfInteger(17));
    document.set(pdfReference(6, 3), pdfInteger(29));
    document.delete(pdfReference(4, 0));
    const added = document.object(pdfInteger(31));
    const saved = document.save().toBytes();
    expect([
      document.objectLocation(pdfReference(3, 0)),
      document.objectLocation(pdfReference(6, 3)),
      document.objectLocation(pdfReference(4, 0)),
      document.objectLocation(added),
      loadDocument(saved).objectLocation(added),
    ]).toStrictEqual([
      { kind: 'object-stream', stream: 8, index: 1 },
      { kind: 'file', offset: pdf.offsets.get(6) },
      { kind: 'object-stream', stream: 8, index: 0 },
      { kind: 'absent' },
      { kind: 'file', offset: latin1Text(saved).indexOf(`${String(added.objectNumber)} 0 obj`) },
    ]);
  });

  it('uses the latest cross-reference entries across incremental revisions', () => {
    const pdf = buildPdf([
      section,
      { xref: 'classic', objects: [{ number: 3, body: '(updated)' }], free: [{ number: 4, generation: 1 }], trailer: '/Root 1 0 R' },
    ]);
    const document = loadDocument(pdf.bytes);
    expect([3, 4, 5].map(number => document.objectLocation(pdfReference(number, 0)))).toStrictEqual([
      { kind: 'file', offset: pdf.offsets.get(3) },
      { kind: 'free' },
      { kind: 'object-stream', stream: 9, index: 0 },
    ]);
  });

  it('reports absent holes and exact locations in a sparse cross-reference index', () => {
    const pdf = buildPdf([{ xref: 'stream', objects: [catalog, pages, { number: 50_000_000, body: '42' }], trailer: '/Root 1 0 R' }]);
    const document = loadDocument(pdf.bytes);
    expect(
      [-1, 3, 49_999_999, 50_000_000, 50_000_001, 50_000_002].map(number =>
        document.objectLocation({ kind: 'reference', objectNumber: number, generation: 0 }),
      ),
    ).toStrictEqual([
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'absent' },
      { kind: 'file', offset: pdf.offsets.get(50_000_000) },
      { kind: 'file', offset: pdf.sections[0] },
      { kind: 'absent' },
    ]);
  });

  it.each([
    [4_294_967_294, 4_294_967_294],
    [4_294_967_295, 4_294_967_295],
    [4_294_967_296, 4_294_967_295],
  ])('reports member index %i as %i without reading an invalid member', (written, index) => {
    const document = loadDocument(compressedMemberFile(written, 'none'));
    expect(document.objectLocation(pdfReference(3, 0))).toStrictEqual({ kind: 'object-stream', stream: 4, index });
  });
});

// A page with Resources, so that loading it reports nothing.
const quiet = (): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

// Objects 10 to 1,109, each with the value given.
const copies = (value: number): Array<TestObject> => Array.from({ length: 1100 }, (_, index) => ({ number: 10 + index, body: String(value) }));

describe('the warnings of a loaded document', () => {
  it('keeps one warning for each object number read dangling, whatever its generation, in the order first read', () => {
    const document = quiet();
    for (const [objectNumber, generation] of [
      [9, 2],
      [8, 0],
      [9, 0],
      [8, 5],
    ] as const) {
      document.get({ kind: 'reference', objectNumber, generation });
    }
    expect(document.warnings.map(warning => warning.detail)).toStrictEqual([
      'reference 9 2 R has no in-use object and reads as null',
      'reference 8 0 R has no in-use object and reads as null',
    ]);
  });

  it.each([
    { count: 1024, truncated: [] },
    { count: 1025, truncated: ['1 further warnings were not kept past the first 1024'] },
  ])('keeps the first 1,024 of $count object numbers read dangling, then counts each read past them', ({ count, truncated }) => {
    const document = quiet();
    for (let index = 0; index < count; index++) {
      document.get({ kind: 'reference', objectNumber: 100 + index, generation: 0 });
    }
    const { warnings } = document;
    expect([warnings.slice(0, 1024).map(warning => warning.objectNumber), warnings.slice(1024)]).toStrictEqual([
      Array.from({ length: 1024 }, (_, index) => 100 + index),
      truncated.map(detail => ({ code: 'warnings-truncated', detail })),
    ]);
  });

  it('holds one warning for 400,000 dangling references to one object with distinct generations, and 1,025 for 400,000 distinct object numbers', () => {
    const generations = quiet();
    const numbers = quiet();
    for (let index = 0; index < 400_000; index++) {
      generations.get({ kind: 'reference', objectNumber: 7, generation: index });
      numbers.get({ kind: 'reference', objectNumber: 100 + index, generation: 0 });
    }
    expect([generations.warnings.length, numbers.warnings.length, numbers.warnings.at(-1)]).toStrictEqual([
      1,
      1025,
      { code: 'warnings-truncated', detail: '398976 further warnings were not kept past the first 1024' },
    ]);
  });

  // The 1,100 objects written twice with different values are each reported ambiguous, which fills the warnings before object 5 is reported unreadable; the save still reports it, and writes the bytes it wrote when every warning was kept.
  it('saves a reconstructed document whose warnings were cut short as it did with all of them, reporting every unreadable object', async () => {
    const structure = [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
      { number: 5, body: '<zz>' },
    ];
    const source = buildPdf([
      { xref: 'classic', objects: [...structure, ...copies(1)], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: copies(2), trailer: '/Root 1 0 R' },
    ]);
    const document = loadDocument(latin1Bytes(source.text.replace(/startxref\n\d+\n%%EOF\n$/u, 'startxref\n3\n%%EOF\n')), { recovery: 'latest' });
    const saved = document.save();
    const bytes = saved.toBytes();
    expect([
      document.structure.status,
      document.warnings.length,
      document.warnings.at(-1),
      saved.mode,
      new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex(),
      saved.warnings.map(warning => [warning.code, warning.objectNumber]),
    ]).toStrictEqual([
      'reconstructed',
      1025,
      { code: 'warnings-truncated', detail: '79 further warnings were not kept past the first 1024' },
      'full',
      '73a71e3d708fe3ba670f8adabaef1215eea27d65f68f04790831c7d564f0ae2b',
      [['recovery-object-dropped', 5]],
    ]);
  });

  // A trailer that repeats 1,024 keys gives 1,024 warnings while the chain is read; its 19-byte entries then give a note, the first warning past them.
  it('keeps the warnings of the chain read before a note it gives later, and counts the note', () => {
    const repeats = Array.from({ length: 1024 }, (_, index) => `/K${String(index)} 1/K${String(index)} 2`).join('');
    const source = buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: `/Root 1 0 R${repeats}` }]);
    const document = loadDocument(latin1Bytes(source.text.replaceAll(' \n', '\n')));
    const { warnings } = document;
    expect([document.structure.status, warnings.slice(0, 1024).map(warning => warning.detail), warnings.slice(1024)]).toStrictEqual([
      'tolerated',
      Array.from({ length: 1024 }, (_, index) => `duplicate dictionary key /K${String(index)}`),
      [{ code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' }],
    ]);
  });

  // Offsets written from the start of the file after leading bytes: the reading relative to the header finds the section and its 19-byte entries, then fails, and the reading of absolute offsets succeeds.
  it('keeps no note of a reading of the chain that was abandoned', () => {
    const absolute = buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' }], { prefix: 'JUNKJUNKJUNKJUN' });
    const document = loadDocument(latin1Bytes(absolute.text.replaceAll(' \n', '\n')));
    expect([document.structure.status, document.warnings.map(warning => warning.code)]).toStrictEqual([
      'tolerated',
      ['junk-before-header', 'xref-entry-length'],
    ]);
  });

  // Object 3 repeats a key of 65,000 characters and keeps a token of 65,000 bytes, as long as the default maxTokenBytes allows.
  it('quotes the first 256 characters of a long repeated key or kept token in its warning, and keeps no key that long', () => {
    const long = 'K'.repeat(64_999);
    const source = buildPdf([
      {
        xref: 'classic',
        objects: [catalog, pages, { number: 3, body: `<</A${long} 1/A${long} 2/B k${long}>>` }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const document = loadDocument(source.bytes);
    document.get(pdfReference(3, 0));
    expect(document.warnings.flatMap(warning => (warning.code === 'name-too-long' ? [] : [[warning.code, warning.detail, warning.key?.length]]))).toStrictEqual(
      [
        ['duplicate-key', `duplicate dictionary key /A${'K'.repeat(255)}…`, undefined],
        ['invalid-token', `kept the token k${'K'.repeat(255)}… as raw bytes (unknown-keyword)`, undefined],
      ],
    );
  });
});

// A page and a 65,536-byte unfiltered stream that loading never reads, so that decoding it charges far more than the load.
const allowanceSource = buildPdf([
  {
    xref: 'classic',
    objects: [catalog, ...onePageTree, { number: 4, body: streamBody('', 'A'.repeat(65_536)) }],
    trailer: '/Root 1 0 R',
  },
]);
const allowanceFiles = {
  intact: allowanceSource.bytes,
  // ISO 32000-1:2008, 7.5.5: a startxref that points at no cross-reference section, so that loading rebuilds the index by scanning the file.
  reconstructed: latin1Bytes(withStartxref(allowanceSource.text, 1)),
} as const;
const LARGE_ALLOWANCE = 1024 * 1024 * 1024;

// The smallest allowance, at most 2^20, under which `load` succeeds.
const smallestAllowance = (load: (allowance: number) => void): number => {
  let low = 0;
  let high = 1024 * 1024;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const outcome = attempt(() => {
      load(middle);
    });
    if (outcome === 'accepted') {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
};

describe('the load allowance', () => {
  it.each(['intact', 'reconstructed'] as const)(
    'charges the load of the %s file to maxLoadProcessedBytes and leaves every later call the whole maxProcessedBytes',
    status => {
      const bytes = allowanceFiles[status];
      // What the load charges, measured as the smallest maxProcessedBytes it runs under with no load allowance of its own.
      const charge = smallestAllowance(allowance => loadDocument(bytes, { maxProcessedBytes: allowance }));
      expect(() => loadDocument(bytes, { maxProcessedBytes: LARGE_ALLOWANCE, maxLoadProcessedBytes: charge - 1 })).toThrow(
        expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-processed-bytes' }),
      );
      const document = loadDocument(bytes, { maxProcessedBytes: LARGE_ALLOWANCE, maxLoadProcessedBytes: charge });
      expect(summary(document)).toStrictEqual(status === 'intact' ? ['intact', []] : ['reconstructed', ['xref-reconstructed']]);
      const budget = createBudget([document], { maxProcessedBytes: LARGE_ALLOWANCE });
      const data = budget.run(() => document.decodeStream(pdfReference(4, 0)).data);
      expect([latin1Text(data), budget.processedBytes.limit, budget.processedBytes.spent > charge]).toStrictEqual(['A'.repeat(65_536), LARGE_ALLOWANCE, true]);
    },
  );

  it('reconstructs a file whose cross-reference table startxref points at was replaced by 1 MiB of NUL bytes, charging the run to the skip and the scan once each', () => {
    // ISO 32000-1:2008, 7.5.5: startxref points at the first NUL byte and no section follows the run, so the 64 correction candidates in the run are rejected without lexing it and the load falls through to reconstruction.
    const { text } = buildPdf([{ xref: 'classic', objects: [catalog, ...onePageTree], trailer: '/Root 1 0 R' }]);
    const at = Number(/startxref\n(\d+)\n/u.exec(text)?.[1]);
    const bytes = latin1Bytes(`${text.slice(0, at)}${'\u0000'.repeat(1_048_576)}${text.slice(text.indexOf('trailer', at))}`);
    const document = loadDocument(bytes, { maxLoadProcessedBytes: 3 * 1_048_576 });
    expect([...summary(document), document.pageCount]).toStrictEqual(['reconstructed', ['xref-reconstructed'], 1]);
  });

  it('lets the load spend more than maxProcessedBytes, which still caps every later call', () => {
    const bytes = allowanceFiles.reconstructed;
    const charge = smallestAllowance(allowance => loadDocument(bytes, { maxProcessedBytes: allowance }));
    expect(() => loadDocument(bytes, { maxProcessedBytes: charge - 1 })).toThrow(
      expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-processed-bytes' }),
    );
    const document = loadDocument(bytes, { maxProcessedBytes: charge - 1, maxLoadProcessedBytes: charge });
    expect([document.structure.status, createBudget([document]).processedBytes.limit]).toStrictEqual(['reconstructed', charge - 1]);
    expect(() => document.decodeStream(pdfReference(4, 0))).toThrow(
      expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-processed-bytes' }),
    );
  });
});

// A dictionary whose one entry Off is `value`.
const off = (value: number): PdfObject => ({ kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('Off').bytes, pdfInteger(value)]]) });

// The status and warnings of a document, and its object 5.
const fifth = (document: LoadedDocument): Array<unknown> => [summary(document), document.get(pdfReference(5, 0))];

describe('header validation on read', () => {
  const onRead = { headerValidation: 'on-read' } as const satisfies LoadOptions;
  // Object 7 is written first and is on no path the page tree takes, so that at load only the probe for a linearization dictionary reads it; objects 5 and 6 are read by nothing at load.
  const lazy = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 7, body: '<</First 7>>' },
        catalog,
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources 4 0 R>>' },
        { number: 4, body: '<</ProcSet[/PDF]>>' },
        { number: 5, body: '<</Off 5>>' },
        { number: 6, body: '<</Off 6>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);
  const lazyOffset = (objectNumber: number): number => lazy.offsets.get(objectNumber) ?? 0;
  // The file with the entry of `objectNumber` pointing at `offset`.
  const pointed = (objectNumber: number, offset: number): string => edited(lazy.text, entryLine(lazyOffset(objectNumber)), entryLine(offset));

  it.each([
    { target: "object 6's header", offset: () => lazyOffset(6) },
    { target: 'the byte after its own offset', offset: () => lazyOffset(5) + 1 },
  ])('checks an entry no load path reads, here pointing at $target, only when its object is read, and refuses that read', ({ offset }) => {
    const text = pointed(5, offset());
    const eager = load(text);
    expect([summary(eager), eager.get(pdfReference(5, 0))]).toStrictEqual([['reconstructed', ['xref-reconstructed']], off(5)]);
    const document = load(text, onRead);
    expect([summary(document), document.get(pdfReference(6, 0))]).toStrictEqual([['intact', []], off(6)]);
    expect(() => document.get(pdfReference(5, 0))).toThrow(expect.objectContaining({ constructor: ParseError, reason: 'xref-entry-offset', offset: offset() }));
  });

  it.each([
    { objectNumber: 1, read: 'the catalog' },
    { objectNumber: 2, read: 'the root of the page tree' },
    { objectNumber: 3, read: 'a page' },
    { objectNumber: 4, read: "a page's Resources" },
    { objectNumber: 7, read: 'the first object, probed for a linearization dictionary' },
  ])('reconstructs a file whose entry for $read, which the load reads, points one byte past its object', ({ objectNumber }) => {
    const document = load(pointed(objectNumber, lazyOffset(objectNumber) + 1), onRead);
    expect(summary(document)).toStrictEqual(['reconstructed', ['xref-reconstructed']]);
    expect(document.get(pdfReference(objectNumber, 0))).toStrictEqual(load(lazy.text).get(pdfReference(objectNumber, 0)));
  });

  // The object numbers of the parses loading `lazy` makes, with no cache.
  const parses = (options: LoadOptions): Array<number> => {
    const numbers: Array<number> = [];
    load(lazy.text, {
      ...options,
      parsedObjectCacheBytes: 0,
      beforeRead: read => {
        numbers.push(read.objectNumber);
      },
    });
    return numbers;
  };

  it('parses each object the load reads as often as the full check does, with no cache to keep them', () => {
    expect([parses(onRead), parses({})]).toStrictEqual([
      [1, 7, 1, 2, 3, 4],
      [1, 7, 1, 2, 3, 4],
    ]);
  });

  it('chooses between header-relative and absolute offsets after leading bytes by the objects the load reads', () => {
    const absolute = loadDocument(
      buildPdf([{ xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' }], { prefix: 'JUNKJUNKJUNKJUN' }).bytes,
      onRead,
    );
    const relative = load(`JUNK${base.text}`, onRead);
    expect([summary(absolute), absolute.catalog().size, summary(relative), relative.structure.headerOffset, relative.catalog().size]).toStrictEqual([
      ['tolerated', ['junk-before-header']],
      2,
      ['tolerated', ['junk-before-header']],
      4,
      2,
    ]);
  });

  it('frees an in-use entry with offset 0 at load, as the full check does', () => {
    const text = pointed(5, 0);
    expect(fifth(load(text, onRead))).toStrictEqual([['tolerated', ['xref-entry-offset-zero']], { kind: 'null' }]);
    expect(fifth(load(text, onRead))).toStrictEqual(fifth(load(text)));
  });

  it('reconstructs at load a file with an entry at its length, and checks one at the last byte when its object is read', () => {
    const length = lazy.bytes.length;
    expect(summary(load(pointed(5, length), onRead))).toStrictEqual(['reconstructed', ['xref-reconstructed']]);
    const last = load(pointed(5, length - 1), onRead);
    expect(summary(last)).toStrictEqual(['intact', []]);
    expect(() => last.get(pdfReference(5, 0))).toThrow(expect.objectContaining({ constructor: ParseError, reason: 'xref-entry-offset', offset: length - 1 }));
  });

  it('saves an intact file as the full check does, appending an update', () => {
    const saved = (options?: LoadOptions): Uint8Array => {
      const document = load(lazy.text, options);
      document.set(pdfReference(5, 0), off(8));
      return document.save().toBytes();
    };
    const bytes = saved(onRead);
    expect([bytes, latin1Text(bytes.subarray(0, lazy.bytes.length)) === lazy.text]).toStrictEqual([saved(), true]);
  });

  it('checks every remaining entry before saving, refusing an incremental save and rewriting the file in auto mode, which reads every object it keeps', () => {
    const at = lazyOffset(6);
    const text = pointed(5, at);
    const document = load(text, onRead);
    expect(() => document.save({ mode: 'incremental' })).toThrow(expect.objectContaining({ constructor: InvalidArgumentError, reason: 'xref-entry-offset' }));
    // A full rewrite reads every object, so it refuses the one it cannot read.
    expect(() => document.save()).toThrow(expect.objectContaining({ constructor: ParseError, reason: 'xref-entry-offset', offset: at }));
    document.delete(pdfReference(5, 0));
    const saved = loadDocument(document.save().toBytes());
    expect([saved.structure.status, saved.structure.sections.length, saved.get(pdfReference(5, 0)), saved.get(pdfReference(6, 0))]).toStrictEqual([
      'intact',
      1,
      { kind: 'null' },
      off(6),
    ]);
  });

  // A file of `count` pages, objects 3 onward, none with Resources, so that the load reads the pages and warns once for each.
  const bare = (count: number): Uint8Array => {
    const numbers = Array.from({ length: count }, (_, index) => index + 3);
    const kids = numbers.map(number => `${String(number)} 0 R`).join(' ');
    return buildPdf([
      {
        xref: 'classic',
        objects: [
          catalog,
          { number: 2, body: `<</Type/Pages/Kids[${kids}]/Count ${String(count)}>>` },
          ...numbers.map(number => ({ number, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
  };

  it.each([
    { count: 1024, dropped: 0 },
    { count: 1025, dropped: 1 },
    { count: 1027, dropped: 3 },
  ])('keeps the first 1024 of $count page warnings and counts $dropped more, as the full check does', ({ count, dropped }) => {
    const bytes = bare(count);
    const kept = Array.from({ length: 1024 }, (_, index) => index + 3).map(number => ({
      code: 'resources-missing',
      detail: `page ${String(number)} has no Resources, on itself or on an ancestor`,
      objectNumber: number,
    }));
    const expected =
      dropped === 0 ? kept : [...kept, { code: 'warnings-truncated', detail: `${String(dropped)} further warnings were not kept past the first 1024` }];
    const onReadDocument = loadDocument(bytes, onRead);
    const full = loadDocument(bytes);
    expect([onReadDocument.structure.status, onReadDocument.warnings, full.structure.status, full.warnings]).toStrictEqual([
      'intact',
      expected,
      'intact',
      expected,
    ]);
  });

  it('refuses a value other than all and on-read', () => {
    // @ts-expect-error -- a caller without type checking can pass any value.
    expect(() => load(base.text, { headerValidation: 'lazy' })).toThrow(
      expect.objectContaining({ constructor: InvalidArgumentError, argument: 'options.headerValidation' }),
    );
    expect(summary(load(base.text, { headerValidation: 'all' }))).toStrictEqual(['intact', []]);
  });
});
