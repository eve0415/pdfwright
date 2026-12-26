import type { PieceData, PieceDataEntries } from './pieceInfo.ts';

import { describe, expect, it } from 'vitest';

import { compareDocuments } from '../compare/compareDocuments.ts';
import { pdfDate, pdfDateObject } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';

import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const ascii = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);
const lastModified = pdfDate({ year: 2024, month: 3, day: 2, hour: 1, minute: 4, second: 5, offset: 'Z' });
const date = 'LastModified(D:20240302010405Z)';
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const piece = (value: number): PieceData => ({ private: { kind: 'integer', value } });

// Replaces a page's piece data with `data`: whether InvalidArgumentError refused it, and the PieceInfo the save writes.
const replacePieceInfo = (data: PieceDataEntries): [boolean, string] => {
  const document = createDocument();
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
  page.pieceInfo({ lastModified, data: { Kept: piece(0) } });
  let refused = false;
  try {
    page.pieceInfo({ lastModified, data });
  } catch (error: unknown) {
    if (!(error instanceof InvalidArgumentError)) {
      throw error;
    }
    refused = true;
  }
  return [refused, /\/PieceInfo<<.*?>>>>/u.exec(ascii(document.save().toBytes()))?.[0] ?? 'missing'];
};

describe('page-piece data and indirect objects', () => {
  it('preserves form PieceInfo and its private stream through a page edit', () => {
    const document = createDocument();
    const privateData = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: new TextEncoder().encode('form private bytes') });
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(20), pt(20)) }, content => {
      content.path(draw => draw.rect(0, 0, 20, 20));
      content.fill('nonzero');
    });
    group.pieceInfo({ lastModified, data: { Illustrator: { private: privateData } } });
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(30), pt(30)) });
    page.draw(content => {
      content.group(group, [1, 0, 0, 1, 0, 0]);
    });
    const original = document.save().toBytes();
    for (const mode of ['incremental', 'full'] as const) {
      const loaded = loadDocument(original);
      loaded.page(0).setBox('TrimBox', rect(pt(1), pt(1), pt(29), pt(29)));
      const saved = loaded.save({ mode }).toBytes();
      expect(compareDocuments(loadDocument(original), loadDocument(saved)).differences.map(difference => difference.kind)).toStrictEqual(['page-box']);
      expect(ascii(saved)).toContain('form private bytes');
    }
  });

  it('keeps caller stream bytes unchanged and repeats the date in the page data dictionary', () => {
    const document = createDocument();
    const data = new TextEncoder().encode('private raw bytes (unchanged)');
    const privateRef = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    page.pieceInfo({ lastModified, data: { Illustrator: { private: privateRef } } });
    const pdf = ascii(document.save().toBytes());
    expect(pdf).toContain(`/LastModified(D:20240302010405Z)/PieceInfo<</Illustrator<</LastModified(D:20240302010405Z)`);
    expect(pdf).toContain('stream\nprivate raw bytes (unchanged)\nendstream');
    expect(pdf).toContain('/Private 3 0 R');
  });

  // ISO 32000-1:2008, 14.5, Table 318: the value of an application's entry is a data dictionary, which can be indirect (7.3.10), so two pages can name one; the entry beside it is still written on the page.
  it('names one indirect data dictionary from two pages', () => {
    const document = createDocument();
    const shared = document.object(
      pdfDictionary(
        new PdfDictionaryEntries([
          [pdfName('LastModified').bytes, pdfDateObject(lastModified)],
          [pdfName('Private').bytes, pdfInteger(7)],
        ]),
      ),
    );
    for (const value of [1, 2]) {
      document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) }).pieceInfo({ lastModified, data: { App: shared, Own: piece(value) } });
    }
    const pdf = ascii(document.save().toBytes());
    const named = `/App ${String(shared.objectNumber)} 0 R`;
    expect(pdf.match(/\/PieceInfo<<.*?>>>>/gu)).toStrictEqual([
      `/PieceInfo<<${named}/Own<</${date}/Private 1>>>>`,
      `/PieceInfo<<${named}/Own<</${date}/Private 2>>>>`,
    ]);
    expect(pdf).toContain(`${String(shared.objectNumber)} 0 obj\n<</${date}/Private 7>>\nendobj`);
  });

  it('writes data that carries a kind other than reference as the data it is', () => {
    const tagged = { kind: 'dictionary', private: pdfInteger(7) } as const;
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) }).pieceInfo({ lastModified, data: { App: tagged } });
    expect(ascii(document.save().toBytes())).toContain(`/PieceInfo<</App<</${date}/Private 7>>>>`);
  });

  it('writes form and document data, with the document date in Info ModDate', () => {
    const document = createDocument({ info: { modificationDate: lastModified } });
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(20), pt(20)) }, content => {
      content.path(path => path.rect(0, 0, 20, 20));
      content.fill('nonzero');
    });
    group.pieceInfo({ lastModified, data: new Map([[new Uint8Array([0x82, 0x62]), { private: { kind: 'integer', value: 7 } }]]) });
    document.pieceInfo({ data: { App: { private: { kind: 'boolean', value: true } } } });
    const pdf = ascii(document.save().toBytes());
    expect(pdf).toContain('/#82b<</LastModified(D:20240302010405Z)/Private 7>>');
    expect(pdf).toContain('/ModDate(D:20240302010405Z)');
    expect(pdf).toContain('/PieceInfo<</App<</LastModified(D:20240302010405Z)');
  });

  it('reads the entries of a Map subclass that overrides its Symbol.toStringTag', () => {
    class RetaggedMap extends Map<string, PieceData> {}
    Object.defineProperty(RetaggedMap.prototype, Symbol.toStringTag, { get: () => 'Other' });
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    page.pieceInfo({ lastModified, data: new RetaggedMap([['App', { private: { kind: 'integer', value: 7 } }]]) });
    expect(ascii(document.save().toBytes())).toContain('/PieceInfo<</App<</LastModified(D:20240302010405Z)/Private 7>>>>');
  });

  it('reads the entries of a proxy over a Map', () => {
    const target = new Map<string, PieceData>([['App', { private: { kind: 'integer', value: 7 } }]]);
    const proxied = new Proxy(target, {
      get: (map, key) => (key === 'entries' ? () => map.entries() : undefined),
    });
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    page.pieceInfo({ lastModified, data: proxied });
    expect(ascii(document.save().toBytes())).toContain('/PieceInfo<</App<</LastModified(D:20240302010405Z)/Private 7>>>>');
  });

  it('reads a record whose application named entries is callable as a record', () => {
    const callable = Object.assign((): undefined => undefined, { private: { kind: 'integer', value: 7 } as const });
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    page.pieceInfo({ lastModified, data: { entries: callable } });
    expect(ascii(document.save().toBytes())).toContain('/PieceInfo<</entries<</LastModified(D:20240302010405Z)/Private 7>>>>');
  });

  it('reads a record whose application is named entries as a record', () => {
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    page.pieceInfo({ lastModified, data: { entries: { private: { kind: 'integer', value: 7 } } } });
    expect(ascii(document.save().toBytes())).toContain('/PieceInfo<</entries<</LastModified(D:20240302010405Z)/Private 7>>>>');
  });

  it('requires an explicit Info modification date for document data and rejects direct private streams', () => {
    const document = createDocument();
    expect(() => {
      document.pieceInfo({ data: { App: {} } });
    }).toThrow(ValidationError);
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    const stream = { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: new Uint8Array([1]) } as const;
    // @ts-expect-error ISO 32000-1:2008, 7.3.8.1 requires streams to be indirect, so Private takes direct objects only.
    page.pieceInfo({ lastModified, data: { App: { private: stream } } });
    expect(() => document.save()).toThrow(InvalidArgumentError);
  });

  it('writes each application with its own LastModified and no Private key when no private value is given', () => {
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    page.pieceInfo({ lastModified, data: { First: {}, Second: { private: { kind: 'integer', value: 2 } } } });
    // ISO 32000-1:2008, 14.5, Table 319: each data dictionary requires LastModified, and Private is optional.
    expect(ascii(document.save().toBytes())).toContain(
      '/PieceInfo<</First<</LastModified(D:20240302010405Z)>>/Second<</LastModified(D:20240302010405Z)/Private 2>>>>',
    );
  });

  it.each([
    { name: '127 bytes', bytes: new Uint8Array(127).fill(0x41), accepted: true },
    { name: '128 bytes', bytes: new Uint8Array(128).fill(0x41), accepted: false },
    { name: 'a null byte', bytes: new Uint8Array([0x41, 0x00, 0x42]), accepted: false },
  ])('bounds an application name of $name', ({ bytes, accepted }) => {
    const document = createDocument();
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) });
    const add = (): string => {
      try {
        page.pieceInfo({ lastModified, data: new Map([[bytes, {}]]) });
      } catch (error: unknown) {
        if (error instanceof InvalidArgumentError) {
          return 'refused';
        }
        throw error;
      }
      return ascii(document.save().toBytes()).includes(`/PieceInfo<</${'A'.repeat(127)}<<`) ? 'written' : 'missing';
    };
    // ISO 32000-1:2008, 7.3.5: a name has no null byte; Annex C, Table C.1 limits it to 127 bytes.
    expect(add()).toBe(accepted ? 'written' : 'refused');
  });

  // ISO 32000-1:2008, 7.3.5: names made of "the same sequence of characters" are the same name, and 7.3.7: "Multiple entries in the same dictionary shall not have the same key".
  it.each([
    {
      names: 'a string and its UTF-8 bytes',
      data: new Map<string | Uint8Array, PieceData>([
        ['App', piece(1)],
        [utf8('App'), piece(2)],
      ]),
      expected: [true, `/PieceInfo<</Kept<</${date}/Private 0>>>>`],
    },
    {
      names: 'two arrays with the same bytes',
      data: new Map([
        [Uint8Array.of(0x82, 0xa0), piece(1)],
        [Uint8Array.of(0x82, 0xa0), piece(2)],
      ]),
      expected: [true, `/PieceInfo<</Kept<</${date}/Private 0>>>>`],
    },
    {
      names: 'two lone surrogates that both encode as U+FFFD',
      data: { '\uD800': piece(1), '\uDC00': piece(2) },
      expected: [true, `/PieceInfo<</Kept<</${date}/Private 0>>>>`],
    },
    {
      names: 'names that differ in case',
      data: { App: piece(1), app: piece(2) },
      expected: [false, `/PieceInfo<</App<</${date}/Private 1>>/app<</${date}/Private 2>>>>`],
    },
    {
      names: 'two different byte names that are not UTF-8',
      data: new Map([
        [Uint8Array.of(0x82, 0xa0), piece(1)],
        [Uint8Array.of(0x82, 0xa1), piece(2)],
      ]),
      expected: [false, `/PieceInfo<</#82#A0<</${date}/Private 1>>/#82#A1<</${date}/Private 2>>>>`],
    },
    {
      names: 'a name and its prefix',
      data: new Map<string | Uint8Array, PieceData>([
        ['App', piece(1)],
        [utf8('Ap'), piece(2)],
      ]),
      expected: [false, `/PieceInfo<</App<</${date}/Private 1>>/Ap<</${date}/Private 2>>>>`],
    },
    {
      names: 'a number sign byte and the text #23',
      data: new Map<string | Uint8Array, PieceData>([
        [Uint8Array.of(0x23), piece(1)],
        ['#23', piece(2)],
      ]),
      expected: [false, `/PieceInfo<</#23<</${date}/Private 1>>/#2323<</${date}/Private 2>>>>`],
    },
  ])('compares application names by their bytes: $names', ({ data, expected }) => {
    expect(replacePieceInfo(data)).toStrictEqual(expected);
  });

  it('refuses colliding application names in form and document data', () => {
    const document = createDocument({ info: { modificationDate: lastModified } });
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(20), pt(20)) }, content => {
      content.path(path => path.rect(0, 0, 20, 20));
      content.fill('nonzero');
    });
    const data = new Map<string | Uint8Array, PieceData>([
      ['App', piece(1)],
      [utf8('App'), piece(2)],
    ]);
    expect(() => {
      group.pieceInfo({ lastModified, data });
    }).toThrow(InvalidArgumentError);
    expect(() => {
      document.pieceInfo({ data });
    }).toThrow(InvalidArgumentError);
  });
});
