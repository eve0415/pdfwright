import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { OutputIntentOptions } from './writeOutputIntent.ts';

import { describe, expect, it, vi } from 'vitest';

import profile from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgb from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import other from '../../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';
import { pdfDate } from '../date/pdfDate.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { pdfTextString, readTextString } from '../metadata/documentInfo.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';
import { iccProfileBytes } from '../testing/iccProfileBytes.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { checkPdfX4 } from './checkPdfX4.ts';
import { registeredPrintingConditions } from './printingConditions.ts';
import { setCatalogEntry, setPageEntry } from './testing/pdfxDocument.ts';
import { writePdfX4Metadata } from './writeMetadata.ts';
import { writeGtsPdfxOutputIntent } from './writeOutputIntent.ts';

const base = (header = '1.7') =>
  buildPdf(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ],
    { header: `%PDF-${header}` },
  );

const intentOf = (document: LoadedDocument) => {
  const intents = document.catalog().get(pdfName('OutputIntents').bytes);
  if (intents?.kind !== 'array' || intents.items[0]?.kind !== 'reference') {
    throw new Error('missing output intent');
  }
  const intent = document.get(intents.items[0]);
  if (intent.kind !== 'dictionary') {
    throw new Error('output intent is not a dictionary');
  }
  return intent.entries;
};

const textOf = (value: ReturnType<typeof intentOf>, key: string): string | undefined => {
  const entry = value.get(pdfName(key).bytes);
  return entry?.kind === 'string' ? readTextString(entry.bytes).text : undefined;
};

const profileStream = (document: LoadedDocument) => {
  const reference = intentOf(document).get(pdfName('DestOutputProfile').bytes);
  if (reference?.kind !== 'reference') {
    throw new Error('missing profile');
  }
  const stream = document.get(reference);
  if (stream.kind !== 'stream') {
    throw new Error('profile is not a stream');
  }
  return stream;
};

const outputIntent = (document: LoadedDocument, subtype: string, bytes: Uint8Array) => {
  const profileReference = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: bytes });
  const entries = new PdfDictionaryEntries([
    [pdfName('S').bytes, pdfName(subtype)],
    [pdfName('DestOutputProfile').bytes, profileReference],
  ]);
  return { intentReference: document.object(pdfDictionary(entries)), profileReference };
};

const withIntent = (bytes: Uint8Array) => {
  const document = loadDocument(base().bytes);
  const { intentReference, profileReference } = outputIntent(document, 'GTS_PDFA1', bytes);
  setCatalogEntry(document, 'OutputIntents', pdfArray([intentReference]));
  return { document, intentReference, profileReference };
};

const subtypesOf = (document: LoadedDocument): Array<string | undefined> => {
  const intents = document.catalog().get(pdfName('OutputIntents').bytes);
  if (intents?.kind !== 'array') {
    throw new Error('missing output intents');
  }
  return intents.items.map(item => {
    const intent = item.kind === 'reference' ? document.get(item) : item;
    const stored = intent.kind === 'dictionary' ? intent.entries.get(pdfName('S').bytes) : undefined;
    const subtype = stored?.kind === 'reference' ? document.get(stored) : stored;
    return subtype?.kind === 'name' ? new TextDecoder().decode(subtype.bytes) : undefined;
  });
};

// A UTF-8 text string from its parts, numbers as bytes, after the bytes 239, 187 and 191 that mark it in PDF 2.0.
const utf8 = (...parts: ReadonlyArray<string | number>): Uint8Array =>
  Uint8Array.from([0xef, 0xbb, 0xbf, ...parts.flatMap(part => (typeof part === 'number' ? [part] : [...new TextEncoder().encode(part)]))]);

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

// UTF-8 text strings with no UTF-16BE form that reads the same: ill-formed UTF-8, read as U+FFFD, and a byte 27 outside a language escape, which UTF-16BE would read as the start of one.
const unlowerable = [
  ['ill-formed UTF-8', utf8('a', 0xff, 'b')],
  ['a byte 27 outside a language escape', utf8('a', 0x1b, 'b')],
] as const;

// Two files compared as a length and a flag, since a diff of two files holding a profile takes minutes to print.
const same = (left: Uint8Array, right: Uint8Array): readonly [number, boolean] => [left.length, left.every((byte, index) => byte === right[index])];

const nameKey = (text: string): Uint8Array => pdfName(text).bytes;

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

// The Title, Custom and CreationDate strings of the saved file's Info dictionary.
const savedInfo = (document: LoadedDocument): ReadonlyArray<Uint8Array | undefined> => {
  const saved = loadDocument(document.save().toBytes());
  const reference = saved.structure.trailer.get(pdfName('Info').bytes);
  const info = reference?.kind === 'reference' ? saved.get(reference) : reference;
  return ['Title', 'Custom', 'CreationDate'].map(key => {
    const value = info?.kind === 'dictionary' ? info.entries.get(pdfName(key).bytes) : undefined;
    const resolved = value?.kind === 'reference' ? saved.get(value) : value;
    return resolved?.kind === 'string' ? resolved.bytes : undefined;
  });
};

const writeIntent =
  (pdfx: boolean) =>
  (document: LoadedDocument): void => {
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx });
  };

const writeMetadata = (document: LoadedDocument): void => {
  writePdfX4Metadata(document, {
    metadataDate: pdfDate({ year: 2024, month: 3, day: 1, hour: 12, minute: 0, second: 0, offset: { sign: '+', hours: 9, minutes: 0 } }),
    trapped: 'False',
    documentId: 'uuid:00000000-0000-0000-0000-000000000001',
  });
};

const versionLowered = (document: LoadedDocument): boolean => document.save().warnings.some(warning => warning.code === 'version-lowered');

const compressedIntent = (maxDecodedBytes: number) => {
  const document = loadDocument(base().bytes, { maxDecodedBytes });
  const profileReference = document.object({
    kind: 'stream',
    dictionary: new PdfDictionaryEntries([[pdfName('Filter').bytes, pdfName('FlateDecode')]]),
    data: deflateZlib(profile),
  });
  const intentReference = document.object(
    pdfDictionary(
      new PdfDictionaryEntries([
        [pdfName('S').bytes, pdfName('GTS_PDFA1')],
        [pdfName('DestOutputProfile').bytes, profileReference],
      ]),
    ),
  );
  setCatalogEntry(document, 'OutputIntents', pdfArray([intentReference]));
  return { document, intentReference, profileReference };
};

const withIntents = (intents: string, objects: ReadonlyArray<TestObject>) =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R/OutputIntents${intents}>>` },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

const unreadable = { number: 5, body: streamBody('', 'x'.repeat(200)) };

const objectStreamProfile = () =>
  loadDocument(
    buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OutputIntents[4 0 R]>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources 21 0 R>>' },
          { number: 4, body: '<</S/GTS_PDFA1/DestOutputProfile 20 0 R>>' },
        ],
        objectStreams: [{ number: 20, members: [{ number: 21, body: '<</ProcSet[/PDF]>>' }] }],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

/** An intent, object 4, whose S is object 21, the name GTS_PDFA1 in object stream 20 beside a 300 000-byte string, and whose profile holds the given bytes. */
const objectStreamSubtype = (bytes: Uint8Array, options: LoadOptions) => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OutputIntents[4 0 R]>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
          { number: 4, body: '<</S 21 0 R>>' },
        ],
        objectStreams: [
          {
            number: 20,
            members: [
              { number: 21, body: '/GTS_PDFA1' },
              { number: 22, body: `(${'x'.repeat(300_000)})` },
            ],
          },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );
  const profileReference = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: bytes });
  const entries = new PdfDictionaryEntries([
    [pdfName('S').bytes, pdfReference(21, 0)],
    [pdfName('DestOutputProfile').bytes, profileReference],
  ]);
  document.set(pdfReference(4, 0), pdfDictionary(entries));
  return document;
};

describe('gts pdfx output intent', () => {
  it('writes registry defaults', () => {
    const document = loadDocument(base().bytes);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(result.action).toBe('added');
    expect(textOf(intentOf(document), 'RegistryName')).toBe('http://www.color.org');
    expect(textOf(intentOf(document), 'Info')).toBe('FOGRA39');
    expect(textOf(intentOf(document), 'OutputCondition')).toContain('Gloss or matt coated, 115 g/m2');
  });

  it('writes explicit descriptions in place of the registry defaults', () => {
    // ISO 32000-1:2008, 14.11.5, Table 365 defines Info, OutputCondition and RegistryName; the registry defaults apply only where the caller gives none.
    const document = loadDocument(base().bytes);
    writeGtsPdfxOutputIntent(document, {
      outputProfile: profile,
      outputConditionIdentifier: 'FOGRA39',
      info: 'Coated press',
      outputCondition: 'Sheet-fed',
      registryName: 'urn:x',
    });
    const intent = intentOf(document);
    expect(['Info', 'OutputCondition', 'RegistryName'].map(name => textOf(intent, name))).toStrictEqual(['Coated press', 'Sheet-fed', 'urn:x']);
  });

  it('describes a changed identifier with its own registry defaults', () => {
    const document = loadDocument(base().bytes);
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA28' });
    expect(result.action).toBe('updated');
    const intent = intentOf(document);
    expect(['OutputConditionIdentifier', 'Info', 'OutputCondition', 'RegistryName'].map(name => textOf(intent, name))).toStrictEqual([
      'FOGRA28',
      'FOGRA28',
      'OFCOM 3 Altona — Gloss coated web, (LWC) 60 g/m2',
      'http://www.color.org',
    ]);
  });

  it('drops registry entries when the identifier changes to an unregistered condition', () => {
    const document = loadDocument(base().bytes);
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'Custom', info: 'Custom press' });
    const intent = intentOf(document);
    expect(['OutputConditionIdentifier', 'Info', 'OutputCondition', 'RegistryName'].map(name => textOf(intent, name))).toStrictEqual([
      'Custom',
      'Custom press',
      undefined,
      undefined,
    ]);
  });

  it('keeps entries written for the same identifier', () => {
    const document = loadDocument(base().bytes);
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', outputCondition: 'Sheet-fed coated' });
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(textOf(intentOf(document), 'OutputCondition')).toBe('Sheet-fed coated');
  });

  // PDF 2.0 adds UTF-8 text strings, and ISO 32000-1:2008, 7.9.2.2 has only PDFDocEncoding and UTF-16BE, so the kept descriptions of a PDF 2.0 intent are re-encoded for the PDF 1.6 file PDF/X-4 writes.
  describe('kept descriptions stored in UTF-8', () => {
    // Info opens with a language escape, U+001B "ja" U+001B, and OutputCondition is an indirect object that is also the lookup of an Indexed colour space: three RGB colours whose first bytes happen to be the ones that mark UTF-8.
    const info = utf8(0x1b, 'ja', 0x1b, '日本 😀');
    const condition = utf8('Coated');
    interface Written {
      readonly pdfx: boolean;
      readonly header?: string;
      readonly version?: string | undefined;
      readonly infoBytes?: Uint8Array;
      readonly identifier?: Uint8Array;
    }
    const written = ({
      pdfx,
      header = '2.0',
      version,
      infoBytes = info,
      identifier,
    }: Written): readonly [Uint8Array | undefined, Uint8Array | undefined, Uint8Array | undefined] => {
      const document = loadDocument(base(header).bytes);
      if (version !== undefined) {
        setCatalogEntry(document, 'Version', pdfName(version));
      }
      writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx: false });
      const intent = intentOf(document);
      const reference = document.object(pdfString(condition));
      const indexed = pdfArray([pdfName('Indexed'), pdfName('DeviceRGB'), pdfInteger(2), reference]);
      setPageEntry(
        document,
        0,
        'Resources',
        pdfDictionary(new PdfDictionaryEntries([[nameKey('ColorSpace'), pdfDictionary(new PdfDictionaryEntries([[nameKey('CS0'), indexed]]))]])),
      );
      if (identifier !== undefined) {
        intent.set(nameKey('OutputConditionIdentifier'), pdfString(identifier));
      }
      intent.set(nameKey('Info'), pdfString(infoBytes));
      intent.set(nameKey('OutputCondition'), reference);
      const intents = document.catalog().get(nameKey('OutputIntents'));
      if (intents?.kind !== 'array' || intents.items[0]?.kind !== 'reference') {
        throw new Error('missing output intent');
      }
      document.set(intents.items[0], pdfDictionary(intent));
      writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx });
      const saved = loadDocument(document.save().toBytes());
      const bytesOf = (value: PdfDirectObject | undefined): Uint8Array | undefined => {
        const resolved = value?.kind === 'reference' ? saved.get(value) : value;
        return resolved?.kind === 'string' ? resolved.bytes : undefined;
      };
      const spaces = saved.page(0).resources().get(nameKey('ColorSpace'));
      const space = spaces?.kind === 'dictionary' ? spaces.entries.get(nameKey('CS0')) : undefined;
      const savedIntent = intentOf(saved);
      return [
        bytesOf(savedIntent.get(nameKey('Info'))),
        bytesOf(savedIntent.get(nameKey('OutputCondition'))),
        bytesOf(space?.kind === 'array' ? space.items[3] : undefined),
      ];
    };

    const lowered = [
      Uint8Array.of(0xfe, 0xff, 0x00, 0x1b, 0x6a, 0x61, 0x00, 0x1b, 0x65, 0xe5, 0x67, 0x2c, 0x00, 0x20, 0xd8, 0x3d, 0xde, 0x00),
      Uint8Array.of(0xfe, 0xff, 0x00, 0x43, 0x00, 0x6f, 0x00, 0x61, 0x00, 0x74, 0x00, 0x65, 0x00, 0x64),
      condition,
    ];

    it('are written in UTF-16BE, language escapes included, for PDF/X, leaving the object they share as it is', () => {
      const [stored, kept, lookup] = written({ pdfx: true });
      expect([stored, kept, lookup]).toStrictEqual(lowered);
      const read = [stored, kept].map(bytes => readTextString(bytes ?? new Uint8Array()));
      expect(read.map(({ text, languages }) => [text, languages])).toStrictEqual([
        ['日本 😀', ['ja']],
        ['Coated', []],
      ]);
    });

    it('are kept as stored with pdfx false', () => {
      expect(written({ pdfx: false })).toStrictEqual([info, condition, condition]);
    });

    it.each(unlowerable)('leave a description holding %s as stored while the other is re-encoded', (_name, bytes) => {
      expect(written({ pdfx: true, infoBytes: bytes })).toStrictEqual([bytes, lowered[1], condition]);
    });

    // Before PDF 2.0 the same bytes are PDFDocEncoding text that starts with ï»¿, and the catalog Version counts where it is later than the header (ISO 32000-1:2008, 7.7.2, Table 28).
    it.each([
      ['a 1.6 header', '1.6', undefined, [info, condition, condition]],
      ['a 1.7 header', '1.7', undefined, [info, condition, condition]],
      ['a 1.7 header and catalog Version 2.0', '1.7', '2.0', lowered],
    ])('are re-encoded for PDF/X only in a PDF 2.0 file, as for %s', (_name, header, version, expected) => {
      expect(written({ pdfx: true, header, version })).toStrictEqual(expected);
    });

    // ISO 32000-1:2008, 7.9.2.2 has text strings in PDFDocEncoding or UTF-16BE only, so before PDF 2.0 an identifier stored as the bytes 239, 187, 191 and FOGRA39 reads ï»¿FOGRA39, another condition, whose descriptions the registered FOGRA39 ones replace.
    // The same identifier in UTF-16BE names FOGRA39 in every version.
    const utf16Identifier = Uint8Array.of(0xfe, 0xff, 0x00, 0x46, 0x00, 0x4f, 0x00, 0x47, 0x00, 0x52, 0x00, 0x41, 0x00, 0x33, 0x00, 0x39);
    it.each([
      ['a 1.7 header', '1.7', undefined, utf8('FOGRA39'), false],
      ['a 2.0 header', '2.0', undefined, utf8('FOGRA39'), true],
      ['a 1.7 header and catalog Version 2.0', '1.7', '2.0', utf8('FOGRA39'), true],
      ['a 1.7 header and an identifier in UTF-16BE', '1.7', undefined, utf16Identifier, true],
    ])('are kept for an identifier stored in UTF-8 only in a PDF 2.0 file, as for %s', (_name, header, version, identifier, kept) => {
      const fogra39 = registeredPrintingConditions.find(entry => entry.identifier === 'FOGRA39');
      const registered = ['FOGRA39', `${fogra39?.designation ?? ''} — ${fogra39?.media ?? ''}`];
      const [stored, description, lookup] = written({ pdfx: false, header, version, identifier });
      expect([[stored, description].map(bytes => readTextString(bytes ?? new Uint8Array()).text), lookup]).toStrictEqual([
        kept ? ['日本 😀', 'Coated'] : registered,
        condition,
      ]);
    });

    // RegistryName is an indirect object nothing else uses, which the re-encoded string in the intent leaves unused.
    it.each([
      [true, [Uint8Array.of(0xfe, 0xff, 0x00, 0x75, 0x00, 0x72, 0x00, 0x6e), { kind: 'null' }]],
      [false, [utf8('urn'), pdfString(utf8('urn'))]],
    ])('removes a description object nothing else uses once it is re-encoded, with pdfx %s', (pdfx, expected) => {
      const document = loadDocument(base('2.0').bytes);
      writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx: false });
      const intent = intentOf(document);
      const reference = document.object(pdfString(utf8('urn')));
      intent.set(nameKey('RegistryName'), reference);
      const intents = document.catalog().get(nameKey('OutputIntents'));
      if (intents?.kind !== 'array' || intents.items[0]?.kind !== 'reference') {
        throw new Error('missing output intent');
      }
      document.set(intents.items[0], pdfDictionary(intent));
      writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx });
      const entry = intentOf(document).get(nameKey('RegistryName'));
      const stored = entry?.kind === 'reference' ? document.get(entry) : entry;
      expect([stored?.kind === 'string' ? stored.bytes : undefined, document.get(reference)]).toStrictEqual(expected);
    });

    // Table 365 types OutputConditionIdentifier, Info, OutputCondition and RegistryName as text strings, and an intent kept beside the GTS_PDFX one, as a GTS_PDFA1 intent with the same profile, goes into the PDF 1.6 file too.
    describe('of another kept intent', () => {
      // The Info and OutputConditionIdentifier strings of each saved intent, in the order OutputIntents lists them.
      // The GTS_PDFA1 intent is listed after the GTS_PDFX one as an indirect object or directly, or the GTS_PDFX intent is listed twice in its place.
      const writtenIntents = (
        pdfx: boolean,
        header: string,
        layout: 'indirect' | 'direct' | 'gts-pdfx-twice',
      ): ReadonlyArray<ReadonlyArray<Uint8Array | undefined>> => {
        const document = loadDocument(base(header).bytes);
        const profileReference = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: profile });
        const intent = (subtype: string, identifier: Uint8Array, text: Uint8Array) =>
          pdfDictionary(
            new PdfDictionaryEntries([
              [nameKey('Type'), pdfName('OutputIntent')],
              [nameKey('S'), pdfName(subtype)],
              [nameKey('DestOutputProfile'), profileReference],
              [nameKey('OutputConditionIdentifier'), pdfString(identifier)],
              [nameKey('Info'), pdfString(text)],
            ]),
          );
        const pdfxIntent = document.object(
          layout === 'gts-pdfx-twice' ? intent('GTS_PDFX', utf8('Custom'), utf8('日本')) : intent('GTS_PDFX', ascii('FOGRA39'), utf8('日本')),
        );
        const pdfaIntent = intent('GTS_PDFA1', utf8('Custom'), utf8('sRGB 😀'));
        const second = { indirect: () => document.object(pdfaIntent), direct: () => pdfaIntent, 'gts-pdfx-twice': () => pdfxIntent }[layout]();
        setCatalogEntry(document, 'OutputIntents', pdfArray([pdfxIntent, second]));
        writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx });
        const saved = loadDocument(document.save().toBytes());
        const intents = saved.catalog().get(nameKey('OutputIntents'));
        return (intents?.kind === 'array' ? intents.items : []).map(item => {
          const value = item.kind === 'reference' ? saved.get(item) : item;
          return ['Info', 'OutputConditionIdentifier'].map(name => {
            const entry = value.kind === 'dictionary' ? value.entries.get(nameKey(name)) : undefined;
            return entry?.kind === 'string' ? entry.bytes : undefined;
          });
        });
      };
      const stored = [
        [utf8('日本'), ascii('FOGRA39')],
        [utf8('sRGB 😀'), utf8('Custom')],
      ];

      it.each(['indirect', 'direct'] as const)('has its text strings re-encoded for PDF/X when it is %s', layout => {
        expect(writtenIntents(true, '2.0', layout)).toStrictEqual([
          [Uint8Array.of(0xfe, 0xff, 0x65, 0xe5, 0x67, 0x2c), ascii('FOGRA39')],
          [
            Uint8Array.of(0xfe, 0xff, 0x00, 0x73, 0x00, 0x52, 0x00, 0x47, 0x00, 0x42, 0x00, 0x20, 0xd8, 0x3d, 0xde, 0x00),
            Uint8Array.of(0xfe, 0xff, 0x00, 0x43, 0x00, 0x75, 0x00, 0x73, 0x00, 0x74, 0x00, 0x6f, 0x00, 0x6d),
          ],
        ]);
      });

      it.each([
        ['with pdfx false', false, '2.0'],
        ['in a PDF 1.7 file', true, '1.7'],
      ])('keeps its text strings as stored %s', (_name, pdfx, header) => {
        expect(writtenIntents(pdfx, header, 'indirect')).toStrictEqual(stored);
      });

      // The new identifier replaces the descriptions, which the intent's earlier entries, re-encoded, would bring back.
      it('leaves the GTS_PDFX intent as written when OutputIntents lists it twice', () => {
        const written = [ascii('FOGRA39'), ascii('FOGRA39')];
        expect(writtenIntents(true, '2.0', 'gts-pdfx-twice')).toStrictEqual([written, written]);
      });
    });
  });

  // ISO 32000-1:2008, 14.3.3: every Info value but the dates and Trapped is a text string, so the ones a PDF 2.0 file stores in UTF-8 are re-encoded for PDF/X too, whichever of the intent and the metadata is written first.
  describe('Info text stored in UTF-8', () => {
    const title = utf8('Proof');
    // Custom is an indirect string, which Table 317 does not name.
    const custom = utf8('日本');
    const date = new TextEncoder().encode('D:20200101000000Z');
    // A direct Info dictionary, which Table 15 does not allow, is re-encoded too.
    const withInfo = (header: string, direct = false, titleBytes = title): LoadedDocument => {
      const infoBody = `<</Title <${hex(titleBytes)}>/Custom 5 0 R/CreationDate (D:20200101000000Z)>>`;
      return loadDocument(
        buildPdf(
          [
            {
              xref: 'classic',
              objects: [
                { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
                { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
                { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
                ...(direct ? [] : [{ number: 4, body: infoBody }]),
                { number: 5, body: `<${hex(custom)}>` },
              ],
              trailer: `/Root 1 0 R/Info ${direct ? infoBody : '4 0 R'}`,
            },
          ],
          { header: `%PDF-${header}` },
        ).bytes,
      );
    };
    const lowered = [
      Uint8Array.of(0xfe, 0xff, 0x00, 0x50, 0x00, 0x72, 0x00, 0x6f, 0x00, 0x6f, 0x00, 0x66),
      Uint8Array.of(0xfe, 0xff, 0x65, 0xe5, 0x67, 0x2c),
      date,
    ];
    const stored = [title, custom, date];

    it.each([
      ['the intent alone', '2.0', false, [writeIntent(true)], lowered],
      ['the intent, then the metadata', '2.0', false, [writeIntent(true), writeMetadata], lowered],
      ['the metadata, then the intent', '2.0', false, [writeMetadata, writeIntent(true)], lowered],
      ['the intent with pdfx false', '2.0', false, [writeIntent(false)], stored],
      ['the intent in a PDF 1.7 file', '1.7', false, [writeIntent(true)], stored],
      ['the metadata, then the intent, in a PDF 1.7 file', '1.7', false, [writeMetadata, writeIntent(true)], stored],
      ['the intent with a direct Info dictionary', '2.0', true, [writeIntent(true)], lowered],
    ])('are written for %s', (_name, header, direct, steps, expected) => {
      const document = withInfo(header, direct);
      for (const step of steps) {
        step(document);
      }
      expect(savedInfo(document)).toStrictEqual(expected);
    });

    it.each(unlowerable)('leave a value holding %s as stored while the others are re-encoded', (_name, bytes) => {
      const document = withInfo('2.0', false, bytes);
      writeIntent(true)(document);
      expect(savedInfo(document)).toStrictEqual([bytes, lowered[1], date]);
    });
  });

  it('embeds unchanged profile bytes and lowers a 1.7 header', () => {
    const document = loadDocument(base().bytes);
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const stream = profileStream(document);
    expect(stream.dictionary.get(pdfName('N').bytes)).toStrictEqual({ kind: 'integer', value: 4 });
    expect(inflateZlib(stream.data).data).toStrictEqual(profile);
    const saved = document.save();
    expect(saved.mode).toBe('full');
    expect(saved.warnings).toStrictEqual(expect.arrayContaining([expect.objectContaining({ code: 'version-lowered' })]));
    expect(new TextDecoder().decode(saved.toBytes().subarray(0, 8))).toBe('%PDF-1.6');
  });

  it.each<[string, string, Pick<OutputIntentOptions, 'pdfx'>, string, string, boolean]>([
    ['lowers a 1.7 header and catalog Version', '1.7', {}, '%PDF-1.6', '1.6', true],
    ['keeps a 1.7 header and catalog Version with pdfx false', '1.7', { pdfx: false }, '%PDF-1.7', '1.7', false],
    ['keeps a 1.6 header and catalog Version', '1.6', {}, '%PDF-1.6', '1.6', false],
  ])('%s', (_, version, options, header, catalogVersion, lowered) => {
    // ISO 15930-7:2010 preview, Introduction, Table 1: PDF/X-4 is based on PDF 1.6, so only a later version is lowered.
    const document = loadDocument(base(version).bytes);
    setCatalogEntry(document, 'Version', pdfName(version));
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', ...options });
    expect(document.catalog().get(pdfName('Version').bytes)).toStrictEqual(pdfName(catalogVersion));
    expect([new TextDecoder().decode(document.save().toBytes().subarray(0, 8)), versionLowered(document)]).toStrictEqual([header, lowered]);
  });

  it('requires Info for an unregistered identifier', () => {
    const document = loadDocument(base().bytes);
    expect(() => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'Custom' })).toThrow(
      expect.objectContaining({ constructor: ValidationError }),
    );
    expect(document.save().mode).toBe('incremental');
  });

  it('refuses an empty identifier even with Info', () => {
    const document = loadDocument(base().bytes);
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: '', info: 'x' });
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ reason: 'output-intent-conflict' }));
  });

  it.each<[string, Uint8Array]>([
    ['a display RGB profile', srgb],
    ['an output-class RGB profile', iccProfileBytes({ profileClass: 'prtr', colorSpace: 'RGB ', pcs: 'Lab ', tags: [] })],
    ['a display-class CMYK profile', iccProfileBytes({ profileClass: 'mntr', colorSpace: 'CMYK', pcs: 'Lab ', tags: [] })],
  ])('refuses %s before editing', (_, bytes) => {
    // ICC.1:2022, 7.2.5 and 7.2.6 define the profile class and colour space fields; OutputIntentOptions takes only an output-class CMYK profile.
    const document = loadDocument(base().bytes);
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: bytes, outputConditionIdentifier: 'FOGRA39' });
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ reason: 'color-space' }));
    expect(document.save().mode).toBe('incremental');
  });

  it.each<[string, Partial<OutputIntentOptions>]>([
    ['the identifier', { outputConditionIdentifier: 'FOGRA\u001B39' }],
    ['Info', { info: 'a\u001Bb' }],
    ['OutputCondition', { outputCondition: 'a\u001Bb' }],
    ['RegistryName', { registryName: 'a\u001Bb' }],
  ])('refuses U+001B in %s before editing', (_, text) => {
    const untouched = loadDocument(base().bytes).save().toBytes();
    const added = loadDocument(base().bytes);
    const reused = withIntent(profile);
    const reusedBefore = withIntent(profile).document.save().toBytes();
    for (const document of [added, reused.document]) {
      const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', info: 'x', ...text });
      expect(write).toThrow(InvalidArgumentError);
      expect(write).toThrow(/U\+001B/u);
    }
    expect([same(added.save().toBytes(), untouched), same(reused.document.save().toBytes(), reusedBefore)]).toStrictEqual([
      [untouched.length, true],
      [reusedBefore.length, true],
    ]);
  });

  it.each<[string, (document: LoadedDocument) => PdfDirectObject]>([
    ['a dictionary', () => pdfDictionary()],
    ['an array holding an integer', () => pdfArray([pdfInteger(1)])],
  ])('refuses OutputIntents written as %s', (_, value) => {
    // ISO 32000-1:2008, Table 28: OutputIntents is an array of output intent dictionaries.
    const document = loadDocument(base().bytes);
    setCatalogEntry(document, 'OutputIntents', value(document));
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ reason: 'output-intent-conflict' }));
  });

  it('refuses an existing intent whose profile does not decode', () => {
    const document = loadDocument(base().bytes);
    const garbage = document.object({
      kind: 'stream',
      dictionary: new PdfDictionaryEntries([[pdfName('Filter').bytes, pdfName('FlateDecode')]]),
      data: new TextEncoder().encode('garbage'),
    });
    const intent = document.object(
      pdfDictionary(
        new PdfDictionaryEntries([
          [pdfName('S').bytes, pdfName('GTS_PDFX')],
          [pdfName('DestOutputProfile').bytes, garbage],
        ]),
      ),
    );
    setCatalogEntry(document, 'OutputIntents', pdfArray([intent]));
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ reason: 'unreadable-resource' }));
  });

  it.each<[string, Array<[string, PdfDirectObject]>, string]>([
    ['is not an ICC profile', [], 'x'.repeat(200)],
    ['does not decode', [['Filter', pdfName('FlateDecode')]], 'garbage'],
  ])('replaces an existing intent whose profile %s when asked', (_, fields, data) => {
    const document = loadDocument(base().bytes);
    const profileReference = document.object({
      kind: 'stream',
      dictionary: new PdfDictionaryEntries(fields.map(([name, value]) => [pdfName(name).bytes, value])),
      data: new TextEncoder().encode(data),
    });
    const intentReference = document.object(
      pdfDictionary(
        new PdfDictionaryEntries([
          [pdfName('S').bytes, pdfName('GTS_PDFA1')],
          [pdfName('DestOutputProfile').bytes, profileReference],
        ]),
      ),
    );
    setCatalogEntry(document, 'OutputIntents', pdfArray([intentReference]));
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes]).toStrictEqual(['replaced', ['GTS_PDFA1']]);
    expect([document.get(intentReference), document.get(profileReference)]).toStrictEqual([{ kind: 'null' }, { kind: 'null' }]);
    expect(subtypesOf(document)).toStrictEqual(['GTS_PDFX']);
  });

  it('keeps an intent with the same profile while replacing one whose profile is not an ICC profile', () => {
    const document = loadDocument(base().bytes);
    const kept = outputIntent(document, 'GTS_PDFA1', profile);
    const corrupt = outputIntent(document, 'ISO_PDFE1', new TextEncoder().encode('x'.repeat(200)));
    setCatalogEntry(document, 'OutputIntents', pdfArray([kept.intentReference, corrupt.intentReference]));
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes, result.profile]).toStrictEqual(['replaced', ['ISO_PDFE1'], kept.profileReference]);
    expect([document.get(corrupt.intentReference), document.get(corrupt.profileReference)]).toStrictEqual([{ kind: 'null' }, { kind: 'null' }]);
    expect(subtypesOf(document)).toStrictEqual(['GTS_PDFX', 'GTS_PDFA1']);
  });

  it.each<[string, number, string, Array<string>, Array<string>]>([
    ['at the decode limit', 0, 'added', [], ['GTS_PDFX', 'GTS_PDFA1']],
    ['one byte past the decode limit', 1, 'replaced', ['GTS_PDFA1'], ['GTS_PDFX']],
  ])('replaces an existing intent whose profile decodes %s only when it cannot be read', (_, over, action, removed, subtypes) => {
    const { document } = compressedIntent(profile.length - over);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes, subtypesOf(document)]).toStrictEqual([action, removed, subtypes]);
  });

  it.each<[string, string, ReadonlyArray<TestObject>, Array<string>, Array<number>]>([
    [
      'two intents that share one unreadable profile',
      '[4 0 R 6 0 R]',
      [{ number: 4, body: '<</S/GTS_PDFA1/DestOutputProfile 5 0 R>>' }, unreadable, { number: 6, body: '<</S/ISO_PDFE1/DestOutputProfile 5 0 R>>' }],
      ['GTS_PDFA1', 'ISO_PDFE1'],
      [4, 5, 6],
    ],
    [
      'one intent listed twice',
      '[4 0 R 4 0 R]',
      [{ number: 4, body: '<</S/GTS_PDFA1/DestOutputProfile 5 0 R>>' }, unreadable],
      ['GTS_PDFA1', 'GTS_PDFA1'],
      [4, 5],
    ],
    ['an intent whose profile reference names no object', '[4 0 R]', [{ number: 4, body: '<</S/GTS_PDFA1/DestOutputProfile 9 0 R>>' }], ['GTS_PDFA1'], [4]],
  ])('replaces %s, removing each object once', (_, intents, objects, removed, deleted) => {
    const document = withIntents(intents, objects);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes, subtypesOf(document)]).toStrictEqual(['replaced', removed, ['GTS_PDFX']]);
    expect(deleted.map(number => document.get(pdfReference(number, 0)))).toStrictEqual(deleted.map(() => ({ kind: 'null' })));
    expect(loadDocument(document.save().toBytes()).catalog().has(pdfName('OutputIntents').bytes)).toBe(true);
  });

  it.each<[string, string, string, string]>([
    ['an object that cannot be parsed', '5 0 R', '<</Broken (unterminated', 'null'],
    // ISO 32000-1:2008, 7.3.10: a reference to another generation names no object, so object 5 0 is kept.
    ['another generation of the profile object', '5 1 R', streamBody('', 'x'), 'stream'],
  ])('replaces an intent whose profile reference names %s and refuses it by default', (_, reference, body, kept) => {
    const objects = [
      { number: 4, body: `<</S/GTS_PDFA1/DestOutputProfile ${reference}>>` },
      { number: 5, body },
    ];
    const refused = withIntents('[4 0 R]', objects);
    expect(() => writeGtsPdfxOutputIntent(refused, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' })).toThrow(ParseError);
    const document = withIntents('[4 0 R]', objects);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes, subtypesOf(document)]).toStrictEqual(['replaced', ['GTS_PDFA1'], ['GTS_PDFX']]);
    expect([document.get(pdfReference(4, 0)).kind, document.get(pdfReference(5, 0)).kind]).toStrictEqual(['null', kept]);
    expect(loadDocument(document.save().toBytes()).catalog().has(pdfName('OutputIntents').bytes)).toBe(true);
  });

  it.each<[string, string, ReadonlyArray<TestObject>, Array<number>]>([
    [
      'a profile whose indirect Filter',
      '<</S/GTS_PDFA1/DestOutputProfile 5 0 R>>',
      [
        { number: 5, body: streamBody('/Filter 6 0 R', 'garbage') },
        { number: 6, body: '<</Broken (unterminated' },
      ],
      [6],
    ],
    [
      'a profile whose DecodeParms lead, through a cycle, to an object that',
      '<</S/GTS_PDFA1/DestOutputProfile 5 0 R>>',
      [
        { number: 5, body: streamBody('/Filter/FlateDecode/DecodeParms 6 0 R', 'garbage') },
        { number: 6, body: '<</Next 7 0 R>>' },
        { number: 7, body: '<</Back 6 0 R/Next 8 0 R>>' },
        { number: 8, body: '<</Broken (unterminated' },
      ],
      [8],
    ],
    [
      'a profile whose indirect Filter is nested deeper than maxNesting, so that it',
      '<</S/GTS_PDFA1/DestOutputProfile 5 0 R>>',
      [
        { number: 5, body: streamBody('/Filter 6 0 R', 'garbage') },
        { number: 6, body: `${'['.repeat(300)}${']'.repeat(300)}` },
      ],
      [6],
    ],
    [
      'a profile whose indirect DecodeParms are nested deeper than maxNesting, so that they',
      '<</S/GTS_PDFA1/DestOutputProfile 5 0 R>>',
      [
        { number: 5, body: streamBody('/Filter/FlateDecode/DecodeParms 6 0 R', 'garbage') },
        { number: 6, body: `${'['.repeat(300)}${']'.repeat(300)}` },
      ],
      [6],
    ],
    ['an Info entry that', '<</S/GTS_PDFA1/DestOutputProfile 5 0 R/Info 8 0 R>>', [unreadable, { number: 8, body: '<</Broken (unterminated' }], [8]],
  ])('replaces an intent with %s cannot be parsed, removing that object so that the document saves', (_, intent, objects, unparsed) => {
    const document = withIntents('[4 0 R]', [{ number: 4, body: intent }, ...objects]);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes]).toStrictEqual(['replaced', ['GTS_PDFA1']]);
    expect(unparsed.map(number => document.get(pdfReference(number, 0)))).toStrictEqual(unparsed.map(() => ({ kind: 'null' })));
    expect(subtypesOf(loadDocument(document.save().toBytes()))).toStrictEqual(['GTS_PDFX']);
  });

  it('keeps an object that cannot be parsed while the catalog still references it', () => {
    const document = withIntents('[4 0 R]/Extra 8 0 R', [
      { number: 4, body: '<</S/GTS_PDFA1/DestOutputProfile 5 0 R/Info 8 0 R>>' },
      unreadable,
      { number: 8, body: '<</Broken (unterminated' },
    ]);
    expect(writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' }).action).toBe('replaced');
    expect(() => document.get(pdfReference(8, 0))).toThrow(ParseError);
  });

  it('reads each object that a replaced intent references once, through a cycle', () => {
    const document = withIntents('[4 0 R]', [
      { number: 4, body: '<</S/GTS_PDFA1/DestOutputProfile 5 0 R/Info 6 0 R>>' },
      unreadable,
      { number: 6, body: '<</Next 7 0 R>>' },
      { number: 7, body: '<</Back 6 0 R>>' },
    ]);
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('document internals are unavailable');
    }
    const resolve = vi.spyOn(parts.objects, 'resolve');
    expect(writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' }).action).toBe('replaced');
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 7)).toHaveLength(1);
  });

  it('replaces an intent whose profile reference names an object stream, keeping the stream its objects need', () => {
    const refused = objectStreamProfile();
    const refuse = () => writeGtsPdfxOutputIntent(refused, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(refuse).toThrow(InvalidProfileError);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'truncated' }));
    expect([subtypesOf(refused), refused.get(pdfReference(4, 0)).kind]).toStrictEqual([['GTS_PDFA1'], 'dictionary']);
    const document = objectStreamProfile();
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes, subtypesOf(document)]).toStrictEqual(['replaced', ['GTS_PDFA1'], ['GTS_PDFX']]);
    expect([document.get(pdfReference(4, 0)).kind, document.get(pdfReference(20, 0)).kind]).toStrictEqual(['null', 'stream']);
    expect(loadDocument(document.save().toBytes()).page(0).resources().get(pdfName('ProcSet').bytes)).toStrictEqual(pdfArray([pdfName('PDF')]));
  });

  it('refuses an existing intent whose profile decodes past the limit by default', () => {
    const { document } = compressedIntent(profile.length - 1);
    expect(() => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' })).toThrow(ResourceLimitError);
  });

  it('reuses an identical indirect profile and refuses a conflicting one by default', () => {
    const { document, profileReference } = withIntent(profile);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(result.action).toBe('added');
    expect(intentOf(document).get(pdfName('DestOutputProfile').bytes)).toStrictEqual(profileReference);
    expect(() => writeGtsPdfxOutputIntent(document, { outputProfile: other, outputConditionIdentifier: 'FOGRA28' })).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'output-intent-conflict' }),
    );
  });

  it.each<[string, Array<string>]>([
    ['GTS_PDFX', ['GTS_PDFX']],
    ['GTS_PDFA1', ['GTS_PDFX', 'GTS_PDFA1']],
  ])('reads an existing intent whose S is an indirect %s', (subtype, subtypes) => {
    // ISO 32000-1:2008, 7.3.10: S may be an indirect reference to the name.
    const document = loadDocument(base().bytes);
    const profileReference = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: profile });
    const entries = new PdfDictionaryEntries([
      [pdfName('S').bytes, document.object(pdfName(subtype))],
      [pdfName('DestOutputProfile').bytes, profileReference],
    ]);
    setCatalogEntry(document, 'OutputIntents', pdfArray([document.object(pdfDictionary(entries))]));
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect([result.action, subtypesOf(document)]).toStrictEqual([subtype === 'GTS_PDFX' ? 'updated' : 'added', subtypes]);
  });

  it.each<[string, number, string]>([
    ['another generation of an object', 1, '/GTS_PDFA1'],
    ['an object that cannot be parsed', 0, '<</Broken (unterminated'],
  ])('reads an existing intent whose S names %s as another subtype', (_, generation, body) => {
    // ISO 32000-1:2008, 7.3.10: a reference that names no object is the null object, so S gives no name.
    const objects = [
      { number: 4, body: `<</S 9 ${String(generation)} R>>` },
      { number: 9, body },
    ];
    const kept = withIntents('[4 0 R]', objects);
    const profileReference = kept.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: profile });
    const sameProfile = new PdfDictionaryEntries([
      [pdfName('S').bytes, pdfReference(9, generation)],
      [pdfName('DestOutputProfile').bytes, profileReference],
    ]);
    kept.set(pdfReference(4, 0), pdfDictionary(sameProfile));
    const added = writeGtsPdfxOutputIntent(kept, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect([added.action, added.removedSubtypes, kept.catalog().get(pdfName('OutputIntents').bytes)]).toStrictEqual([
      'added',
      [],
      { kind: 'array', items: [expect.objectContaining({ kind: 'reference' }), pdfReference(4, 0)] },
    ]);
    const document = withIntents('[4 0 R]', objects);
    const replaced = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([replaced.action, replaced.removedSubtypes, subtypesOf(document)]).toStrictEqual(['replaced', ['other'], ['GTS_PDFX']]);
  });

  it('replaces an intent whose OutputConditionIdentifier names another generation, and refuses an intent it keeps with that identifier', () => {
    const objects = [
      { number: 4, body: '<</S/GTS_PDFA1/OutputConditionIdentifier 9 1 R/DestOutputProfile 5 0 R>>' },
      { number: 5, body: streamBody('', 'x') },
      { number: 9, body: '(x)' },
    ];
    const document = withIntents('[4 0 R]', objects);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes, subtypesOf(document)]).toStrictEqual(['replaced', ['GTS_PDFA1'], ['GTS_PDFX']]);
    expect(document.get(pdfReference(4, 0)).kind).toBe('null');
    // The identifier of a kept GTS_PDFX intent decides whether its descriptions are kept, so there the reference the loader refuses stands.
    const kept = withIntents('[4 0 R]', objects);
    const profileReference = kept.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: profile });
    const sameProfile = new PdfDictionaryEntries([
      [pdfName('S').bytes, pdfName('GTS_PDFX')],
      [pdfName('OutputConditionIdentifier').bytes, pdfReference(9, 1)],
      [pdfName('DestOutputProfile').bytes, profileReference],
    ]);
    kept.set(pdfReference(4, 0), pdfDictionary(sameProfile));
    const write = () => writeGtsPdfxOutputIntent(kept, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect(write).toThrow(GenerationMismatchError);
    expect(write).toThrow(/9 1 R/u);
  });

  it.each<[string, LoadOptions, string]>([
    ['as many members as maxObjectStreamMembers', { maxObjectStreamMembers: 2 }, 'GTS_PDFA1'],
    ['more members than maxObjectStreamMembers', { maxObjectStreamMembers: 1 }, 'other'],
    ['a decoded length within maxDecodedBytes', { maxDecodedBytes: 400_000 }, 'GTS_PDFA1'],
    ['a decoded length past maxDecodedBytes', { maxDecodedBytes: 250_000 }, 'other'],
  ])('replaces an intent whose S is in an object stream of %s', (_, options, subtype) => {
    const document = objectStreamSubtype(other, options);
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes, subtypesOf(document)]).toStrictEqual(['replaced', [subtype], ['GTS_PDFX']]);
  });

  it('refuses an intent it keeps whose S is in an object stream past the limits', () => {
    // A kept intent stays in the document, so an S the loader refuses to read refuses the call rather than being written out unread.
    const document = objectStreamSubtype(profile, { maxObjectStreamMembers: 1 });
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect(write).toThrow(ResourceLimitError);
    expect(write).toThrow(/maxObjectStreamMembers/u);
  });

  it('writes N 4 on a reused profile that lacks it', () => {
    // ISO 32000-1:2008, 8.6.5.5, Table 66: N is required in an ICC profile stream.
    const { document, profileReference } = withIntent(profile);
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const stream = document.get(profileReference);
    expect(stream.kind === 'stream' ? stream.dictionary.get(pdfName('N').bytes) : stream).toStrictEqual(pdfInteger(4));
  });

  it('keeps a direct output intent of another subtype that shares the profile', () => {
    const document = loadDocument(base().bytes);
    const profileReference = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: profile });
    const direct = new PdfDictionaryEntries([
      [pdfName('Type').bytes, pdfName('OutputIntent')],
      [pdfName('S').bytes, pdfName('GTS_PDFA1')],
      [pdfName('OutputConditionIdentifier').bytes, pdfTextString('FOGRA28')],
      [pdfName('DestOutputProfile').bytes, profileReference],
    ]);
    setCatalogEntry(document, 'OutputIntents', pdfArray([pdfDictionary(direct)]));
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA28' });
    expect([result.action, result.removedSubtypes]).toStrictEqual(['added', []]);
    const reloaded = loadDocument(document.save().toBytes());
    expect(subtypesOf(reloaded)).toStrictEqual(['GTS_PDFX', 'GTS_PDFA1']);
  });

  it('replaces conflicting intents of every subtype when asked', () => {
    const document = loadDocument(base().bytes);
    const archive = outputIntent(document, 'GTS_PDFA1', other);
    const print = outputIntent(document, 'GTS_PDFX', other);
    setCatalogEntry(document, 'OutputIntents', pdfArray([archive.intentReference, print.intentReference]));
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([result.action, result.removedSubtypes]).toStrictEqual(['replaced', ['GTS_PDFA1', 'GTS_PDFX']]);
    expect(
      [archive.intentReference, archive.profileReference, print.intentReference, print.profileReference].map(reference => document.get(reference)),
    ).toStrictEqual([{ kind: 'null' }, { kind: 'null' }, { kind: 'null' }, { kind: 'null' }]);
    expect(subtypesOf(document)).toStrictEqual(['GTS_PDFX']);
  });

  it('keeps a replaced intent profile that a page colour space still uses', () => {
    // ISO 32000-1:2008, 8.6.5.5: an ICCBased colour space refers to the same kind of profile stream as DestOutputProfile.
    const { document, intentReference, profileReference } = withIntent(other);
    const colorSpaces = new PdfDictionaryEntries([[pdfName('CS0').bytes, pdfArray([pdfName('ICCBased'), profileReference])]]);
    setPageEntry(document, 0, 'Resources', pdfDictionary(new PdfDictionaryEntries([[pdfName('ColorSpace').bytes, pdfDictionary(colorSpaces)]])));
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', existing: 'replace' });
    expect([document.get(intentReference).kind, document.get(profileReference).kind]).toStrictEqual(['null', 'stream']);
  });

  it('lowers a later catalog Version under an earlier header', () => {
    const document = loadDocument(base('1.4').bytes);
    setCatalogEntry(document, 'Version', pdfName('1.7'));
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(document.catalog().get(pdfName('Version').bytes)).toStrictEqual(pdfName('1.6'));
    const saved = document.save();
    expect(new TextDecoder().decode(saved.toBytes().subarray(0, 8))).toBe('%PDF-1.4');
    expect(saved.warnings).toStrictEqual(expect.arrayContaining([expect.objectContaining({ code: 'version-lowered' })]));
  });

  it('refuses Extensions before editing the catalog', () => {
    const extended = loadDocument(base().bytes);
    setCatalogEntry(extended, 'Extensions', pdfDictionary());
    const write = () => writeGtsPdfxOutputIntent(extended, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ reason: 'pdf-extensions' }));
    expect([extended.catalog().has(pdfName('OutputIntents').bytes), extended.save().mode]).toStrictEqual([false, 'incremental']);
  });

  it('writes an intent beside Extensions with pdfx false, leaving the version alone', () => {
    const extended = loadDocument(base().bytes);
    setCatalogEntry(extended, 'Extensions', pdfDictionary());
    setCatalogEntry(extended, 'Version', pdfName('1.7'));
    const result = writeGtsPdfxOutputIntent(extended, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx: false });
    expect([result.action, extended.catalog().get(pdfName('Version').bytes), subtypesOf(extended)]).toStrictEqual(['added', pdfName('1.7'), ['GTS_PDFX']]);
    expect([new TextDecoder().decode(extended.save().toBytes().subarray(0, 8)), versionLowered(extended)]).toStrictEqual(['%PDF-1.7', false]);
  });

  it.each(registeredPrintingConditions.map(condition => condition.identifier))(
    'writes an intent for %s that the checker passes and a repeat leaves alone',
    identifier => {
      const document = loadDocument(base().bytes);
      writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: identifier });
      const intents = document.catalog().get(pdfName('OutputIntents').bytes);
      const intent = intentOf(document);
      const statuses = checkPdfX4(document).findings.filter(finding => finding.rule.startsWith('X4-OI-') && finding.rule !== 'X4-OI-PROFILE-VERSION');
      expect(statuses.map(finding => [finding.rule, finding.status])).toStrictEqual([
        ['X4-OI-PRESENT', 'passed'],
        ['X4-OI-ENTRIES', 'passed'],
        ['X4-OI-PROFILE', 'passed'],
      ]);
      expect(writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: identifier }).action).toBe('updated');
      expect([document.catalog().get(pdfName('OutputIntents').bytes), intentOf(document)]).toStrictEqual([intents, intent]);
    },
  );
});
