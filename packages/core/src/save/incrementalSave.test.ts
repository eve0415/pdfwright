import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { RandomAccessSource } from '../parse/sourcePages.ts';
import type { TestPdf, TestSection } from '../testing/pdfBuilder.ts';
import type { SavedPdf } from '../write/savedPdf.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { pdfDate } from '../date/pdfDate.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { rect } from '../document/rect.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { md5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';
import { setMetadata } from '../metadata/setMetadata.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { buildPdf, latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

const illustratorPage =
  "<</Type/Page/Parent 2 0 R/ArtBox[0.242187 2.38184 611.611 792.0]/PieceInfo<</Illustrator 9 0 R>>/LastModified(D:20070624192720-05'00')/MediaBox[0 0 612 792]/Resources<<>>>>";

const basePdfObjects = [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
  { number: 3, body: illustratorPage },
  { number: 4, body: '(delete me)' },
  { number: 5, body: '<</Producer(test)>>' },
] as const;

const basePdf = (extra: Partial<TestSection> = {}): TestPdf =>
  buildPdf([
    {
      xref: 'classic',
      objects: basePdfObjects,
      trailer: `/Root 1 0 R/Info 5 0 R/ID[<${'11'.repeat(16)}><${'22'.repeat(16)}>]/Private(kept)`,
      ...extra,
    },
  ]);

const base = (extra: Partial<TestSection> = {}): Uint8Array => basePdf(extra).bytes;

// A file whose first object is a linearization dictionary (ISO 32000-1:2008, Annex F).
const linearized = (): Uint8Array =>
  base({
    objects: [{ number: 9, body: '<</Linearized 1/L 999/H[0 20]>>' }, ...basePdfObjects.slice(0, 3)],
    trailer: '/Root 1 0 R',
  });

const trimBox = (document: LoadedDocument): void => {
  document.page(0).setBox('TrimBox', rect(pt(10), pt(10), pt(600), pt(780)));
};

// A file whose newest section adds object `highest`, with any cross-reference stream numbered low so that the source itself stays readable.
const highestAt = (xref: 'classic' | 'stream', highest: number): Uint8Array => {
  const sections: Array<TestSection> = [
    { xref, objects: basePdfObjects, trailer: '/Root 1 0 R' },
    { xref, objects: [{ number: highest, body: '(highest)' }], trailer: '/Root 1 0 R' },
  ];
  return buildPdf(xref === 'stream' ? sections.map((section, index) => ({ ...section, xrefStreamNumber: 6 + index })) : sections).bytes;
};

const edited = pdfString(latin1Bytes('edited'));

const MODIFIED = pdfDate({ year: 2024, month: 3, day: 1, hour: 12, minute: 0, second: 0, offset: { sign: '+', hours: 9, minutes: 0 } });

// One save, so that the class and the reason are read from the same error.
const refusalOf = (document: LoadedDocument, mode: 'incremental' | 'full' | undefined): string => {
  try {
    document.save(mode === undefined ? {} : { mode });
  } catch (error: unknown) {
    return error instanceof InvalidArgumentError ? `InvalidArgumentError ${String(error.reason)}` : String(error);
  }
  return 'no error';
};

const keyNames = (entries: PdfDictionaryEntries): ReadonlyArray<string> => [...entries.entries()].map(([key]) => latin1Text(key));

const editedBytes = (): Uint8Array => {
  const document = loadDocument(base());
  document.set(pdfReference(5, 0), { kind: 'dictionary', entries: document.catalog() });
  return document.save().toBytes();
};

const lastTrailer = (bytes: Uint8Array): string => latin1Text(bytes).split('trailer').at(-1) ?? '';

// The file identifier pair of a saved file as lowercase hex, or undefined when its trailer has none.
const identifierOf = (bytes: Uint8Array): ReadonlyArray<string> | undefined => {
  const id = loadDocument(bytes).structure.trailer.get(pdfName('ID').bytes);
  return id?.kind === 'array' ? id.items.map(item => (item.kind === 'string' ? hex(item.bytes) : '')) : undefined;
};

const producedObject = (value: PdfObject): Extract<PdfObject, { kind: 'stream' }> => {
  if (value.kind !== 'stream') {
    throw new Error('missing produced stream');
  }
  return value;
};

const addProduced = (document: LoadedDocument): void => {
  const edited = internalsOf(document)?.objects;
  if (edited === undefined) {
    throw new Error('missing document internals');
  }
  edited.setProduced(pdfReference(5, 0), new PdfDictionaryEntries([[pdfName('Type').bytes, pdfName('Example')]]), function* () {
    yield latin1Bytes('first');
    yield latin1Bytes('second');
  });
};

// A PDF 1.4 file of `length` bytes read in pages, blank but for a header, three objects and the classic table and trailer that index them at its start (ISO 32000-1:2008, 7.5.4), and startxref at its end; it ends in LF, so an update's first object starts at `length`.
const longClassic = (length: number): RandomAccessSource => {
  let front = '%PDF-1.4\n';
  let table = 'xref\n0 4\n0000000000 65535 f \n';
  for (const { number, body } of basePdfObjects.slice(0, 3)) {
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

// The incremental save of longClassic after a change to its page, object 3.
const editedLong = (length: number): SavedPdf => {
  const document = loadDocument(longClassic(length));
  document.page(0).setBox('TrimBox', rect(pt(10), pt(10), pt(600), pt(780)));
  return document.save({ mode: 'incremental' });
};

// A file loaded with object 6 of the given generation set to a name.
const namedSixth = (bytes: Uint8Array, generation: number, name: string): LoadedDocument => {
  const document = loadDocument(bytes);
  document.set({ kind: 'reference', objectNumber: 6, generation }, pdfName(name));
  return document;
};

describe('incremental save', () => {
  it('returns the source unchanged when nothing changed', () => {
    const source = base();
    const saved = loadDocument(source).save({ mode: 'incremental' });
    expect([saved.mode, saved.chunks.length, saved.chunks[0] === source]).toStrictEqual(['incremental', 1, true]);
  });

  it('writes an update carrying a supplied file identifier even without changes', () => {
    const source = base();
    const pair: [Uint8Array, Uint8Array] = [new Uint8Array(16).fill(0xaa), new Uint8Array(16).fill(0xbb)];
    const saved = loadDocument(source).save({ mode: 'incremental', fileIdentifier: pair });
    const appended = latin1Text(saved.toBytes().subarray(source.length));
    expect(appended).toMatch(/^xref\n0 0\ntrailer\n<<.*\/ID\[<A{32}><B{32}>\]>>/u);
    expect(loadDocument(saved.chunks).structure.sections).toHaveLength(2);
  });

  it('appends changed objects, a classic section and a trailer that copies the previous one', () => {
    const source = base();
    const document = loadDocument(source);
    document.page(0).setBox('TrimBox', rect(pt(10), pt(10), pt(600), pt(780)));
    const saved = document.save();
    const text = latin1Text(saved.toBytes());
    const appended = text.slice(source.length);
    expect([saved.mode, saved.chunks[0] === source, text.startsWith(latin1Text(source))]).toStrictEqual(['incremental', true, true]);
    expect(appended).toContain(
      "3 0 obj\n<</Type/Page/Parent 2 0 R/ArtBox[0.242187 2.38184 611.611 792.0]/PieceInfo<</Illustrator 9 0 R>>/LastModified(D:20070624192720-05'00')",
    );
    expect(appended).toMatch(
      /\nxref\n3 1\n\d{10} 00000 n \ntrailer\n<<\/Size 6\/Root 1 0 R\/Info 5 0 R\/Private\(kept\)\/Prev \d+\/ID\[<1{32}><[0-9A-F]{32}>\]>>\nstartxref\n\d+\n%%EOF\n$/u,
    );
    const reloaded = loadDocument(saved.chunks);
    expect([reloaded.structure.status, reloaded.structure.sections.length, reloaded.page(0).boxes().TrimBox.rect]).toStrictEqual([
      'intact',
      2,
      [10, 10, 600, 780],
    ]);
  });

  // ISO 32000-1:2008, 7.5.4: entry 0 heads the linked list of free entries, and the source's list is 0, 6, back to 0.
  it('links deleted objects into the free list ahead of its previous head and numbers new objects above the old Size', () => {
    const source = base({ free: [{ number: 6, generation: 1 }] });
    const document = loadDocument(source);
    document.delete(pdfReference(4, 0));
    document.delete(pdfReference(5, 0));
    const added = document.object(pdfInteger(7));
    const saved = document.save();
    const appended = latin1Text(saved.toBytes().subarray(source.length));
    expect(appended).toMatch(/\nxref\n0 1\n0000000004 65535 f \n4 2\n0000000005 00001 f \n0000000006 00001 f \n7 1\n\d{10} 00000 n \ntrailer\n/u);
    const reloaded = loadDocument(saved.chunks);
    expect([added, reloaded.get(pdfReference(4, 0)), reloaded.get(pdfReference(5, 0)), reloaded.get(added), reloaded.structure.status]).toStrictEqual([
      pdfReference(7, 0),
      { kind: 'null' },
      { kind: 'null' },
      pdfInteger(7),
      'intact',
    ]);
  });

  it('writes identical bytes for identical edits, keeps the first file identifier and derives the second from the update', () => {
    expect(editedBytes()).toStrictEqual(editedBytes());
    const edited = identifierOf(editedBytes());
    const otherDocument = loadDocument(base());
    otherDocument.set(pdfReference(4, 0), pdfInteger(4));
    const other = identifierOf(otherDocument.save().toBytes());
    // ISO 32000-1:2008, 14.4: the first identifier does not change in an incremental update, and the second changes with the contents.
    expect([edited?.[0], other?.[0]]).toStrictEqual(['11'.repeat(16), '11'.repeat(16)]);
    expect(new Set([edited?.[1], other?.[1], '22'.repeat(16)]).size).toBe(3);
    expect([edited?.[1], other?.[1]]).toStrictEqual([expect.stringMatching(/^[0-9a-f]{32}$/u), expect.stringMatching(/^[0-9a-f]{32}$/u)]);
  });

  it('keeps XRefStm out of an update to a hybrid file and refuses to update a reconstructed file', () => {
    const hybrid = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        ],
        trailer: '/Root 1 0 R',
      },
      { xref: 'hybrid', objects: [], objectStreams: [{ number: 4, members: [{ number: 3, body: '(hidden)' }] }], trailer: '/Root 1 0 R' },
    ]);
    const document = loadDocument(hybrid.bytes);
    document.set(pdfReference(3, 0), pdfName('Changed'));
    const saved = document.save();
    const trailer = lastTrailer(saved.toBytes());
    expect([trailer.includes('XRefStm'), loadDocument(saved.chunks).get(pdfReference(3, 0))]).toStrictEqual([false, pdfName('Changed')]);
    const damaged = latin1Text(base()).replace(/startxref\n\d+/u, 'startxref\n3');
    const broken = loadDocument(latin1Bytes(damaged));
    expect(() => broken.save({ mode: 'incremental' })).toThrow(InvalidArgumentError);
  });

  it('appends a cross-reference stream after a cross-reference stream, keeping the PieceInfo bytes of a compressed page', () => {
    const source = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 9, body: '(private data)' },
        ],
        objectStreams: [
          {
            number: 6,
            members: [
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: illustratorPage },
              { number: 4, body: '(gone)' },
            ],
          },
        ],
        trailer: `/Root 1 0 R/ID[<${'33'.repeat(16)}><${'44'.repeat(16)}>]/Private(kept)`,
      },
    ]).bytes;
    const document = loadDocument(source);
    document.page(0).setBox('TrimBox', rect(pt(10), pt(10), pt(600), pt(780)));
    document.delete(pdfReference(4, 0));
    const saved = document.save();
    const appended = latin1Text(saved.toBytes().subarray(source.length));
    expect(appended).toContain(
      "3 0 obj\n<</Type/Page/Parent 2 0 R/ArtBox[0.242187 2.38184 611.611 792.0]/PieceInfo<</Illustrator 9 0 R>>/LastModified(D:20070624192720-05'00')",
    );
    expect(appended).toMatch(
      /\n11 0 obj\n<<\/Type\/XRef\/Size 12\/Root 1 0 R\/Private\(kept\)\/Prev \d+\/Index\[0 1 3 2 11 1\]\/W\[1 2 2\]\/ID\[<3{32}><[0-9A-F]{32}>\]\/Length 20>>\nstream\n/u,
    );
    const reloaded = loadDocument(saved.chunks);
    expect([reloaded.structure.sections.map(section => section.kind), reloaded.page(0).boxes().TrimBox.rect, reloaded.get(pdfReference(4, 0))]).toStrictEqual([
      ['stream', 'stream'],
      [10, 10, 600, 780],
      { kind: 'null' },
    ]);
  });

  it.each(['classic', 'stream'] as const)('streams a produced object through a %s update', async xref => {
    const source = base({ xref });
    const document = loadDocument(source);
    addProduced(document);
    const saved = document.save({ mode: 'incremental' });
    const parts: Array<Uint8Array> = [];
    for await (const part of saved.toStream()) {
      parts.push(part);
    }
    const updated = loadDocument(parts);
    const value = producedObject(updated.get(pdfReference(5, 0)));
    // A wrong Length would be recovered from endstream with a warning, so a clean reload is what shows the Length object is right.
    expect([updated.warnings, updated.structure.status]).toStrictEqual([[], 'intact']);
    expect(latin1Text(contiguousStreamBytes(value.data))).toBe('firstsecond');
    expect(value.dictionary.get(pdfName('Length').bytes)?.kind).toBe('reference');
    expect(updated.structure.sections.map(section => section.kind)).toStrictEqual([xref, xref]);
    expect(updated.structure.trailer.get(pdfName('Prev').bytes)?.kind).toBe('integer');
    expect(updated.structure.trailer.get(pdfName('Private').bytes)?.kind).toBe('string');
  });

  // ISO 32000-1:2008, 14.4: the derived second identifier hashes the update, produced stream included, so the digest also pins that hash.
  it.each([
    ['classic', '9788dcdc889faa479986f6d8ed7d9df3'],
    ['stream', '513b429e63bc48303e5c3e3a393cec7c'],
  ] as const)('generates a produced stream once while saving a %s update, and once more for each read', (xref, digest) => {
    const document = loadDocument(base({ xref }));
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
    const saved = document.save({ mode: 'incremental' });
    const whileSaving = generated;
    const bytes = saved.toBytes();
    expect([whileSaving, generated, hex(md5(bytes))]).toStrictEqual([1, 2, digest]);
  });

  it('writes trailer changes into the added trailer, even with no object changed', () => {
    const document = loadDocument(base());
    const edited = internalsOf(document)?.objects;
    edited?.setTrailerEntry(pdfName('Info').bytes, pdfReference(4, 0));
    edited?.setTrailerEntry(pdfName('Private').bytes, undefined);
    const saved = document.save({ mode: 'incremental' });
    expect(lastTrailer(saved.toBytes())).toMatch(/^\n<<\/Size 6\/Root 1 0 R\/Info 4 0 R\/Prev \d+\/ID\[<1{32}><[0-9A-F]{32}>\]>>/u);
  });

  // ISO 32000-1:2008, 7.5.8.2, Table 17: Filter and DecodeParms describe the stream they belong to; the appended stream is written unfiltered.
  it('leaves the filter of a filtered base cross-reference stream out of the appended one', () => {
    const document = loadDocument(base({ xref: 'stream', xrefStreamEncoding: 'flate-up' }));
    trimBox(document);
    const reloaded = loadDocument(document.save({ mode: 'incremental' }).chunks);
    expect([
      keyNames(reloaded.structure.trailer),
      reloaded.structure.status,
      reloaded.warnings,
      reloaded.structure.sections.map(section => section.kind),
      reloaded.page(0).boxes().TrimBox.rect,
    ]).toStrictEqual([
      ['Type', 'Size', 'Root', 'Info', 'Private', 'Prev', 'Index', 'W', 'ID', 'Length'],
      'intact',
      [],
      ['stream', 'stream'],
      [10, 10, 600, 780],
    ]);
  });

  // Offsets of a file with bytes before its header are read relative to the header, so the update writes its own offsets the same way.
  // The update's cross-reference stream is numbered 7, one above the base's own stream 6. A reload that kept the base's reading shows every new offset is header-relative too.
  it.each([
    ['classic', '\nxref\n'],
    ['stream', '\n7 0 obj\n'],
  ] as const)('writes header-relative offsets in a %s update to a file with bytes before its header', (xref, sectionStart) => {
    const pdf = basePdf({ xref });
    const document = loadDocument(latin1Bytes(`JUNK${pdf.text}`));
    trimBox(document);
    const output = latin1Text(document.save({ mode: 'incremental' }).toBytes());
    const sectionOffset = output.lastIndexOf(sectionStart) + 1 - 4;
    const reloaded = loadDocument(latin1Bytes(output));
    expect([
      output.endsWith(`\nstartxref\n${String(sectionOffset)}\n%%EOF\n`),
      reloaded.structure.trailer.get(pdfName('Prev').bytes),
      reloaded.structure.status,
      reloaded.warnings,
      reloaded.page(0).boxes().TrimBox.rect,
    ]).toStrictEqual([true, pdfInteger(pdf.sections[0] ?? 0), document.structure.status, document.warnings, [10, 10, 600, 780]]);
  });

  // ISO 32000-1:2008, 7.5.8.3: the cross-reference stream's entry for itself is read like any other.
  it('writes the header-relative offset of a cross-reference stream update into its own entry', () => {
    const document = loadDocument(latin1Bytes(`JUNK${basePdf({ xref: 'stream' }).text}`));
    trimBox(document);
    const reloaded = loadDocument(document.save({ mode: 'incremental' }).chunks);
    const updateStream = reloaded.get(pdfReference(7, 0));
    expect([updateStream.kind === 'stream' ? keyNames(updateStream.dictionary) : updateStream.kind, reloaded.warnings]).toStrictEqual([
      ['Type', 'Size', 'Root', 'Info', 'Private', 'Prev', 'Index', 'W', 'ID', 'Length'],
      document.warnings,
    ]);
  });

  // The Length object of a produced stream is written after the stream, and its entry is header-relative like every other.
  it.each(['classic', 'stream'] as const)('writes the header-relative offset of a produced Length object into a %s update', async xref => {
    const document = loadDocument(latin1Bytes(`JUNK${basePdf({ xref }).text}`));
    addProduced(document);
    const parts: Array<Uint8Array> = [];
    for await (const part of document.save({ mode: 'incremental' }).toStream()) {
      parts.push(part);
    }
    const reloaded = loadDocument(parts);
    const value = producedObject(reloaded.get(pdfReference(5, 0)));
    const length = value.dictionary.get(pdfName('Length').bytes);
    expect([length?.kind === 'reference' ? reloaded.get(length) : length, latin1Text(contiguousStreamBytes(value.data)), reloaded.warnings]).toStrictEqual([
      pdfInteger(11),
      'firstsecond',
      document.warnings,
    ]);
  });

  it('writes the header-relative offset of a changed object into a classic update', () => {
    const document = loadDocument(latin1Bytes(`JUNK${basePdf().text}`));
    trimBox(document);
    const output = latin1Text(document.save({ mode: 'incremental' }).toBytes());
    const objectOffset = output.lastIndexOf('\n3 0 obj\n') + 1 - 4;
    expect([document.structure.headerOffset, output]).toStrictEqual([
      4,
      expect.stringContaining(`\nxref\n3 1\n${String(objectOffset).padStart(10, '0')} 00000 n \ntrailer\n`),
    ]);
  });

  it.each([
    ['%%EOF without an end-of-line', '', '\n'],
    ['%%EOF and a carriage return', '\r', ''],
    ['%%EOF and a line feed', '\n', ''],
  ])('appends after %s with an end-of-line only where one is missing, and derives the identifier from the update after it', (_, ending, inserted) => {
    const source = latin1Bytes(`${basePdf().text.slice(0, -1)}${ending}`);
    const document = loadDocument(source);
    trimBox(document);
    const output = latin1Text(document.save({ mode: 'incremental' }).toBytes());
    const reloaded = loadDocument(latin1Bytes(output));
    // ISO 32000-1:2008, 14.4: the second identifier hashes the previous pair, the update from its first object up to its trailer, and that trailer without ID.
    const trailerAt = output.lastIndexOf('trailer\n');
    const trailer = output.slice(trailerAt + 'trailer\n'.length, output.lastIndexOf('\nstartxref'));
    const hashed = `${output.slice(source.length + inserted.length, trailerAt)}${trailer.replace(/\/ID\[<[0-9A-F]{32}><[0-9A-F]{32}>\]/u, '')}`;
    expect([
      output.slice(source.length).startsWith(`${inserted}3 0 obj\n`),
      reloaded.structure.status,
      reloaded.warnings,
      reloaded.page(0).boxes().TrimBox.rect,
      identifierOf(latin1Bytes(output)),
    ]).toStrictEqual([
      true,
      'intact',
      [],
      [10, 10, 600, 780],
      ['11'.repeat(16), hex(md5(Uint8Array.of(...new Uint8Array(16).fill(0x11), ...new Uint8Array(16).fill(0x22), ...latin1Bytes(hashed))))],
    ]);
  });

  // ISO 32000-1:2008, Annex F, Table F.1: an update makes a linearized file an ordinary one.
  it('warns that an edit invalidates linearization, and returns an unedited linearized file as it is', () => {
    const source = linearized();
    const unedited = loadDocument(source).save({ mode: 'incremental' });
    const document = loadDocument(linearized());
    trimBox(document);
    expect([
      document.structure.linearized,
      unedited.chunks[0] === source,
      unedited.warnings,
      document.save({ mode: 'incremental' }).warnings.map(warning => warning.code),
    ]).toStrictEqual([true, true, [], ['linearization-invalidated']]);
  });

  // ISO 32000-1:2008, 7.5.4: a generation that reaches 65,535 is not incremented, and the number is never reused.
  it('keeps generation 65,535 when deleting an object that has it', () => {
    const document = loadDocument(base({ objects: [...basePdfObjects, { number: 6, generation: 65_535, body: '(last use)' }] }));
    document.delete(pdfReference(6, 65_535));
    const output = latin1Text(document.save({ mode: 'incremental' }).toBytes());
    expect(output).toMatch(/\nxref\n0 1\n0000000006 65535 f \n6 1\n0000000000 65535 f \ntrailer\n/u);
  });

  // ISO 32000-1:2008, 7.5.6: the added trailer carries the previous one's entries, so a Size above what the update needs stays.
  it('keeps a previous Size above the highest object number', () => {
    const text = basePdf().text.replace('<</Size 6/Root', '<</Size 60/Root');
    const document = loadDocument(latin1Bytes(text));
    trimBox(document);
    expect(lastTrailer(document.save({ mode: 'incremental' }).toBytes())).toMatch(/^\n<<\/Size 60\/Root/u);
  });

  it.each(['classic', 'stream'] as const)('keeps a previous Size beyond the range pdfInteger accepts in a %s update that reloads intact', xref => {
    const text = buildPdf([{ xref, objects: basePdfObjects, trailer: '/Root 1 0 R' }]).text.replace(/\/Size \d+/u, '/Size 3000000000');
    const document = loadDocument(latin1Bytes(text));
    trimBox(document);
    const saved = latin1Text(document.save({ mode: 'incremental' }).toBytes());
    const reloaded = loadDocument(latin1Bytes(saved));
    expect([saved.slice(text.length).match(/\/Size \d+/gu), reloaded.structure.status, reloaded.warnings]).toStrictEqual([['/Size 3000000000'], 'intact', []]);
  });

  // The largest object number a reference holds is 2,147,483,647; an update numbers its new objects, and its cross-reference stream, above every number the source uses.
  it.each([
    ['classic', 'adds an object', 2_147_483_646],
    ['classic', 'only edits', 2_147_483_647],
    ['stream', 'only edits', 2_147_483_646],
  ] as const)('saves a %s update that %s to a file whose highest object number is %d and reloads it intact', (xref, change, highest) => {
    const document = loadDocument(highestAt(xref, highest));
    document.set(pdfReference(highest, 0), edited);
    const added = change === 'adds an object' ? document.object(edited) : undefined;
    const reloaded = loadDocument(document.save({ mode: 'incremental' }).toBytes());
    expect([
      reloaded.structure.status,
      reloaded.warnings,
      reloaded.get(pdfReference(highest, 0)),
      added === undefined ? edited : reloaded.get(added),
    ]).toStrictEqual(['intact', [], edited, edited]);
  });

  it.each([
    ['classic', 'adds an object'],
    ['stream', 'only edits'],
  ] as const)('refuses a %s update that %s to a file that uses object number 2147483647, which would write object 2147483648', (xref, change) => {
    const document = loadDocument(highestAt(xref, 2_147_483_647));
    document.set(pdfReference(2_147_483_647, 0), edited);
    if (change === 'adds an object') {
      document.object(edited);
    }
    expect(refusalOf(document, 'incremental')).toBe('InvalidArgumentError object-number-limit');
  });

  // A new object is normally referenced from an edit, and a produced stream's Length object is numbered after every new object, so the refusal has to come before any reference is written, including the ones the metadata save hook and the page box check serialize before the writer runs.
  const referencing: Record<'set' | 'appendContent' | 'produced' | 'metadata' | 'pageBox', (document: LoadedDocument, highest: number) => void> = {
    set: (document, highest) => {
      document.set(pdfReference(highest, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('X').bytes, document.object(edited)]])));
    },
    appendContent: document => {
      document.page(0).appendContent(latin1Bytes('q Q'));
    },
    produced: (document, highest) => {
      const added = internalsOf(document)?.objects.addProduced(new PdfDictionaryEntries(), function* () {
        yield latin1Bytes('produced');
      });
      if (added === undefined) {
        throw new Error('missing document internals');
      }
      document.set(pdfReference(highest, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('X').bytes, added]])));
    },
    metadata: (document, highest) => {
      setMetadata(document, { title: 'edited', modificationDate: MODIFIED }, { revisions: 'keep', documentId: { value: 'uuid:edited' } });
      document.set(pdfReference(highest, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('X').bytes, document.object(edited)]])));
    },
    pageBox: document => {
      trimBox(document);
      document.page(0).appendContent(latin1Bytes('q Q'));
    },
  };

  it.each([
    ['classic', 'set', 2_147_483_647],
    ['stream', 'set', 2_147_483_647],
    ['classic', 'appendContent', 2_147_483_647],
    ['stream', 'appendContent', 2_147_483_647],
    ['classic', 'produced', 2_147_483_646],
    ['stream', 'produced', 2_147_483_646],
    ['stream', 'produced', 2_147_483_645],
    ['classic', 'metadata', 2_147_483_645],
    ['stream', 'metadata', 2_147_483_645],
    ['classic', 'pageBox', 2_147_483_647],
    ['stream', 'pageBox', 2_147_483_647],
  ] as const)('refuses a %s save that references an object it numbers above the limit through %s from highest object %d', (xref, edit, highest) => {
    for (const mode of ['incremental', undefined, 'full'] as const) {
      const document = loadDocument(highestAt(xref, highest));
      referencing[edit](document, highest);
      expect([mode, refusalOf(document, mode)]).toStrictEqual([mode, 'InvalidArgumentError object-number-limit']);
    }
  });

  it.each([
    ['classic', 'set', 2_147_483_646],
    ['stream', 'set', 2_147_483_645],
    ['classic', 'produced', 2_147_483_645],
    ['stream', 'produced', 2_147_483_644],
  ] as const)('saves a %s update that references a new object through %s from highest object %d and reloads it intact', (xref, edit, highest) => {
    const document = loadDocument(highestAt(xref, highest));
    referencing[edit](document, highest);
    const reloaded = loadDocument(document.save({ mode: 'incremental' }).toBytes());
    const value = reloaded.get(pdfReference(highest, 0));
    const added = value.kind === 'dictionary' ? value.entries.get(pdfName('X').bytes) : undefined;
    const object = added?.kind === 'reference' ? reloaded.get(added) : undefined;
    expect([
      reloaded.structure.status,
      reloaded.warnings,
      added,
      object?.kind === 'stream' ? latin1Text(contiguousStreamBytes(object.data)) : object,
    ]).toStrictEqual(['intact', [], pdfReference(highest + 1, 0), edit === 'set' ? edited : 'produced']);
  });

  it('writes integers beyond the range pdfInteger accepts that an edit copies from the file', () => {
    const document = loadDocument(base({ objects: [...basePdfObjects, { number: 6, body: '<</A 2147483648/B -2147483648/C 9007199254740991>>' }] }));
    const copy = document.object(document.get(pdfReference(6, 0)));
    const reloaded = loadDocument(document.save({ mode: 'incremental' }).toBytes());
    const entries = reloaded.get(copy);
    expect(entries.kind === 'dictionary' ? [...entries.entries.entries()].map(([key, value]) => [latin1Text(key), value]) : []).toStrictEqual([
      ['A', { kind: 'integer', value: 2_147_483_648 }],
      ['B', { kind: 'integer', value: -2_147_483_648 }],
      ['C', { kind: 'integer', value: Number.MAX_SAFE_INTEGER }],
    ]);
  });

  // ISO 32000-1:2008, 14.4: a source without ID gets none unless the caller supplies one, and a supplied pair is written as given.
  it.each([
    ['derived for a source without ID', 'derive', undefined],
    ['supplied for a source without ID', [new Uint8Array(16).fill(0xaa), new Uint8Array(16).fill(0xbb)], ['aa'.repeat(16), 'bb'.repeat(16)]],
  ] as const)('writes the file identifier %s with an edit', (_, fileIdentifier, expected) => {
    const document = loadDocument(base({ trailer: '/Root 1 0 R' }));
    trimBox(document);
    const saved = document.save({ mode: 'incremental', fileIdentifier: fileIdentifier === 'derive' ? 'derive' : [...fileIdentifier] });
    expect([identifierOf(saved.toBytes()), lastTrailer(saved.toBytes()).includes('/ID')]).toStrictEqual([expected, expected !== undefined]);
  });

  // ISO 32000-1:2008, 7.5.4 gives 65,535 as the maximum generation number, so an update that is a table cannot hold the entry of an object read with a higher one; one that is a cross-reference stream can.
  it('updates an edited object of generation 65,535 in a table, and rewrites one of 65,536 with a cross-reference stream, which a further edit updates', () => {
    const source = basePdf({ objects: [...basePdfObjects, { number: 6, generation: 65_535, body: '(old)' }] }).text;
    const higher = latin1Bytes(source.replace('6 65535 obj', '6 65536 obj').replace('65535 n', '65536 n'));
    const updated = namedSixth(latin1Bytes(source), 65_535, 'First').save();
    const rewritten = namedSixth(higher, 65_536, 'First').save();
    const again = namedSixth(rewritten.toBytes(), 65_536, 'Second').save();
    expect(
      [updated, rewritten, again].map((saved, index) => {
        const reloaded = loadDocument(saved.chunks);
        const reference = { kind: 'reference', objectNumber: 6, generation: index === 0 ? 65_535 : 65_536 } as const;
        return [saved.mode, reloaded.structure.lastSectionKind, reloaded.structure.status, reloaded.get(reference)];
      }),
    ).toStrictEqual([
      ['incremental', 'classic', 'intact', pdfName('First')],
      ['full', 'stream', 'intact', pdfName('First')],
      ['incremental', 'stream', 'intact', pdfName('Second')],
    ]);
    expect(() => namedSixth(higher, 65_536, 'First').save({ mode: 'incremental' })).toThrow(InvalidArgumentError);
    expect(() => namedSixth(higher, 65_536, 'First').save({ mode: 'incremental' })).toThrow(expect.objectContaining({ reason: 'table-generation-limit' }));
  });

  // ISO 32000-1:2008, 7.5.4: a table entry holds an offset of at most 9,999,999,999, so an update after a table cannot write an object past it.
  it('appends a changed object at offset 9,999,999,999 after a classic table and refuses one at 10,000,000,000', () => {
    // The update at 9,999,999,990 also writes a ten-digit entry and an eleven-digit startxref, so the two are equally long; byteLength reads nothing of the source.
    const fits = editedLong(9_999_999_999);
    expect([fits.mode, fits.byteLength - 9_999_999_999]).toStrictEqual(['incremental', editedLong(9_999_999_990).byteLength - 9_999_999_990]);
    expect(() => editedLong(10_000_000_000)).toThrow(InvalidArgumentError);
    expect(() => editedLong(10_000_000_000)).toThrow(expect.objectContaining({ reason: 'table-offset-limit' }));
  });
});

// Sources in each cross-reference format, objects 4 to 8 being free to edit: top-level, in an object stream, and behind a hybrid section.
const editable = [4, 5, 6, 7, 8] as const;
const plain = (numbers: ReadonlyArray<number>): Array<{ number: number; body: string }> =>
  numbers.map(number => ({ number, body: `(object ${String(number)})` }));
const structure = [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
  { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
];
const roundTripSources: ReadonlyArray<ReadonlyArray<TestSection>> = [
  [{ xref: 'classic', objects: [...structure, ...plain(editable)], trailer: '/Root 1 0 R' }],
  [{ xref: 'stream', objects: [...structure, ...plain(editable)], trailer: '/Root 1 0 R', xrefStreamEncoding: 'flate' }],
  [{ xref: 'stream', objects: [...structure, ...plain([7, 8])], objectStreams: [{ number: 9, members: plain([4, 5, 6]) }], trailer: '/Root 1 0 R' }],
  [
    { xref: 'classic', objects: [...structure, ...plain([4, 5, 6])], trailer: '/Root 1 0 R' },
    { xref: 'hybrid', objects: [], objectStreams: [{ number: 10, members: plain([7, 8]) }], trailer: '/Root 1 0 R' },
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
  it('appends any set of edits so that the source bytes stay and a reload reads every edited value', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...roundTripSources), objectEdits, (sections, changes) => {
        const pdf = buildPdf(sections);
        const source = pdf.bytes;
        const document = loadDocument(source);
        const live = new Set<number>(editable);
        let highest = pdf.size;
        for (const change of changes) {
          if (change.operation === 'add') {
            highest = Math.max(highest, document.object(change.value).objectNumber + 1);
          } else if (live.has(change.target) && change.operation === 'set') {
            document.set(pdfReference(change.target, 0), change.value);
          } else if (live.has(change.target)) {
            document.delete(pdfReference(change.target, 0));
            live.delete(change.target);
          }
        }
        const saved = document.save({ mode: 'incremental' });
        const reloaded = loadDocument(saved.chunks);
        const numbers = Array.from({ length: highest - 1 }, (_, index) => index + 1);
        expect([
          saved.toBytes().subarray(0, source.length),
          reloaded.structure.status,
          reloaded.warnings,
          numbers.filter(number => !deepEqual(reloaded.get(pdfReference(number, 0)), document.get(pdfReference(number, 0)), 'strict')),
        ]).toStrictEqual([source, 'intact', [], []]);
      }),
    );
  });
});
