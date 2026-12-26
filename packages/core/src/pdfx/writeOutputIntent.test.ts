import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { OutputIntentOptions } from './writeOutputIntent.ts';

import { describe, expect, it, vi } from 'vitest';

import profile from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgb from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import other from '../../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';
import { pdfDate } from '../date/pdfDate.ts';
import { createBudget } from '../document/budget.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { documentVersion } from '../document/documentVersion.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { rect } from '../document/rect.ts';
import { pageResource } from '../document/testing/inspectSaved.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { pt } from '../length/length.ts';
import { pdfTextString, decodeTextString } from '../metadata/documentInfo.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { comparison } from '../testing/byteComparison.ts';
import { iccProfileBytes, withMalformedCopyright, xyzTag } from '../testing/iccProfileBytes.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { checkPdfX4 } from './checkPdfX4.ts';
import { preparePdfX4Pages } from './preparePages.ts';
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

// The text these tests read is ASCII or UTF-16BE, which a PDF 1.7 file reads as every version does.
const textOf = (value: ReturnType<typeof intentOf>, key: string): string | undefined => {
  const entry = value.get(pdfName(key).bytes);
  return entry?.kind === 'string' ? decodeTextString(entry.bytes, 17).text : undefined;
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

/** An intent of the caller's profile for the given condition, with its own profile stream. */
const conditionIntent = (document: LoadedDocument, subtype: string, identifier: string) => {
  const intent = outputIntent(document, subtype, profile);
  const entries = new PdfDictionaryEntries([
    [pdfName('S').bytes, pdfName(subtype)],
    [pdfName('OutputConditionIdentifier').bytes, pdfTextString(identifier)],
    [pdfName('Info').bytes, pdfTextString(`${identifier} as stored`)],
    [pdfName('DestOutputProfile').bytes, intent.profileReference],
  ]);
  document.set(intent.intentReference, pdfDictionary(entries));
  return intent;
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

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

// Two files compared as a length and a flag, since a diff of two files holding a profile takes minutes to print.
const same = (left: Uint8Array, right: Uint8Array): readonly [number, boolean] => [left.length, left.every((byte, index) => byte === right[index])];

const producerOf = (document: LoadedDocument): string | undefined => {
  const value = readMetadata(document).info?.values.get('Producer');
  return value?.kind === 'text' ? value.text : undefined;
};

const documentVersionOf = (document: LoadedDocument): number | undefined => {
  const internals = internalsOf(document);
  return internals === undefined ? undefined : inOperation(() => documentVersion(internals));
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

  it('refuses an incremental save of the intent as PDF/X preparation', () => {
    const document = loadDocument(base().bytes);
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const save = () => document.save({ mode: 'incremental' });
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'pdfx-preparation' }));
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

  // ISO 32000-1:2008, 7.9.2.2 has text strings in PDFDocEncoding or UTF-16BE only, so before PDF 2.0 an identifier stored as the bytes 239, 187, 191 and FOGRA39 reads ï»¿FOGRA39, another condition, whose descriptions the registered FOGRA39 ones replace.
  // The same identifier in UTF-16BE names FOGRA39 in every version, and the catalog Version counts where it is later than the header (7.7.2, Table 28).
  const utf8Identifier = Uint8Array.of(0xef, 0xbb, 0xbf, ...ascii('FOGRA39'));
  const utf16Identifier = Uint8Array.of(0xfe, 0xff, 0x00, 0x46, 0x00, 0x4f, 0x00, 0x47, 0x00, 0x52, 0x00, 0x41, 0x00, 0x33, 0x00, 0x39);
  it.each<[string, string, 'none' | 'direct' | 'indirect', Uint8Array, boolean]>([
    ['a 1.7 header', '1.7', 'none', utf8Identifier, false],
    ['a 2.0 header', '2.0', 'none', utf8Identifier, true],
    ['a 1.7 header and catalog Version 2.0', '1.7', 'direct', utf8Identifier, true],
    ['a 1.7 header and catalog Version 2.0 in an indirect object', '1.7', 'indirect', utf8Identifier, true],
    ['a 1.7 header and an identifier in UTF-16BE', '1.7', 'none', utf16Identifier, true],
  ])('keeps the descriptions of an identifier stored in UTF-8 only in a PDF 2.0 file, as for %s', (_name, header, version, identifier, kept) => {
    const document = loadDocument(base(header).bytes);
    if (version !== 'none') {
      setCatalogEntry(document, 'Version', version === 'direct' ? pdfName('2.0') : document.object(pdfName('2.0')));
    }
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx: false });
    const intent = intentOf(document);
    intent.set(pdfName('OutputConditionIdentifier').bytes, pdfString(identifier));
    intent.set(pdfName('Info').bytes, pdfString(ascii('Kept')));
    const intents = document.catalog().get(pdfName('OutputIntents').bytes);
    if (intents?.kind !== 'array' || intents.items[0]?.kind !== 'reference') {
      throw new Error('missing output intent');
    }
    document.set(intents.items[0], pdfDictionary(intent));
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx: false });
    expect(textOf(intentOf(document), 'Info')).toBe(kept ? 'Kept' : 'FOGRA39');
  });

  // A PDF 2.0 file that PDF/X lowers to 1.6 holds the text strings of a PDF 1.6 file from then on, before and after it is saved, where the bytes 239, 187 and 191 are the characters ï»¿ (ISO 32000-1:2008, 7.9.2.2), so its UTF-8 text is rewritten, while in a file of an earlier version those characters are the text.
  it.each([
    ['a 2.0 header', '2.0', '', true, 'P'],
    ['a 1.7 header and catalog Version 2.0', '1.7', '/Version/2.0', true, 'P'],
    ['a 1.7 header and an indirect catalog Version 2.0', '1.7', '/Version 5 0 R', true, 'P'],
    ['a 2.0 header with pdfx false', '2.0', '', false, 'P'],
    ['a 1.7 header', '1.7', '', true, 'ï»¿P'],
  ])('keeps the text of Info once the intent is written, for %s', (_name, header, version, pdfx, producer) => {
    const document = loadDocument(
      buildPdf(
        [
          {
            xref: 'classic',
            objects: [
              { number: 1, body: `<</Type/Catalog/Pages 2 0 R${version}>>` },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
              { number: 4, body: '<</Producer<EFBBBF50>>>' },
              { number: 5, body: '/2.0' },
            ],
            trailer: '/Root 1 0 R/Info 4 0 R',
          },
        ],
        { header: `%PDF-${header}` },
      ).bytes,
    );
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx });
    const saved = loadDocument(document.save().toBytes());
    expect([producerOf(document), producerOf(saved), documentVersionOf(saved)]).toStrictEqual([producer, producer, pdfx ? 16 : 20]);
  });

  // An identifier stored as UTF-8 names the condition it reads as in the PDF 2.0 file (ISO 32000-2:2020, 7.9.2.2), so its descriptions are kept, in an encoding that PDF 1.6 has.
  it.each([
    ['a 2.0 header', '2.0', false],
    ['a 1.7 header and catalog Version 2.0', '1.7', true],
  ])('keeps the descriptions of an identifier stored in UTF-8 when PDF/X lowers %s', (_name, header, catalogVersion) => {
    const document = loadDocument(base(header).bytes);
    if (catalogVersion) {
      setCatalogEntry(document, 'Version', pdfName('2.0'));
    }
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39', pdfx: false });
    const intent = intentOf(document);
    intent.set(pdfName('OutputConditionIdentifier').bytes, pdfString(utf8Identifier));
    intent.set(pdfName('Info').bytes, pdfString(Uint8Array.of(0xef, 0xbb, 0xbf, ...new TextEncoder().encode('日本語'))));
    const intents = document.catalog().get(pdfName('OutputIntents').bytes);
    if (intents?.kind !== 'array' || intents.items[0]?.kind !== 'reference') {
      throw new Error('missing output intent');
    }
    document.set(intents.items[0], pdfDictionary(intent));
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const saved = document.save().toBytes();
    expect([new TextDecoder().decode(saved.subarray(0, 8)), textOf(intentOf(loadDocument(saved)), 'Info')]).toStrictEqual(['%PDF-1.6', '日本語']);
  });

  it('embeds unchanged profile bytes and lowers a 1.7 header', () => {
    const document = loadDocument(base().bytes);
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const stream = profileStream(document);
    expect(stream.dictionary.get(pdfName('N').bytes)).toStrictEqual({ kind: 'integer', value: 4 });
    expect(comparison(inflateZlib(contiguousStreamBytes(stream.data)).data, profile)).toStrictEqual([profile.byteLength, -1]);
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

  it.each<[string, string]>([['an empty Info', '']])('refuses %s for an unregistered identifier before editing', (_, info) => {
    // ISO 32000-1:2008, 14.11.5, Table 365: for a condition that is not a recognized standard, Info "shall be used for further human-readable identification", which an empty string gives none of.
    const { bytes } = base();
    const document = loadDocument(bytes);
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'Custom', info });
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ reason: 'output-intent-conflict' }));
    expect(document.save().toBytes()).toStrictEqual(bytes);
  });

  it.each<[string, string, string]>([['a one-character Info', 'x', 'x']])(
    'writes %s for an unregistered identifier, which the checker accepts',
    (_, info, text) => {
      const document = loadDocument(base().bytes);
      writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'Custom', info });
      const entries = checkPdfX4(document).findings.find(finding => finding.rule === 'X4-OI-ENTRIES');
      expect([textOf(intentOf(document), 'Info'), entries?.status]).toStrictEqual([text, 'passed']);
    },
  );

  // A language escape is U+001B, "A 2- byte ISO 639 language code", an optional 2-byte country code and U+001B again (ISO 32000-1:2008, 7.9.2.2), and no text string can hold the character that opens it. U+6A61 is the bytes of ja, and U+656E and U+5553 those of en and US.
  it.each<[string, { outputConditionIdentifier: string; info?: string }]>([
    ['an Info that holds only a language escape', { outputConditionIdentifier: 'Custom', info: '\u001B\u6A61\u001B' }],
    ['an Info that holds only a language and country escape', { outputConditionIdentifier: 'Custom', info: '\u001B\u656E\u5553\u001B' }],
    ['an Info with text after a language escape', { outputConditionIdentifier: 'Custom', info: '\u001B\u6A61\u001Bx' }],
    ['an identifier after a language escape', { outputConditionIdentifier: '\u001B\u656E\u001BFOGRA39', info: '' }],
  ])('refuses %s before editing', (_, texts) => {
    const { bytes } = base();
    const document = loadDocument(bytes);
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile: profile, ...texts });
    expect(write).toThrow(InvalidArgumentError);
    expect(document.save().toBytes()).toStrictEqual(bytes);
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

  it.each([
    { tag: 'cprt', outputProfile: withMalformedCopyright(profile) },
    { tag: 'kTRC', outputProfile: iccProfileBytes({ profileClass: 'prtr', colorSpace: 'CMYK', pcs: 'Lab ', tags: [['kTRC', xyzTag([1, 1, 1])]] }) },
  ])('refuses a profile whose $tag tag is malformed before editing', ({ tag, outputProfile }) => {
    const document = loadDocument(base().bytes);
    const write = () => writeGtsPdfxOutputIntent(document, { outputProfile, outputConditionIdentifier: 'FOGRA39' });
    expect(write).toThrow(InvalidProfileError);
    expect(write).toThrow(expect.objectContaining({ reason: 'bad-tag-data', tag }));
    expect(document.save().toBytes()).toStrictEqual(loadDocument(base().bytes).save().toBytes());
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
    expect(() => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' })).toThrow(
      expect.objectContaining({ reason: 'max-decoded-bytes' }),
    );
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
    expect(write).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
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

  it.each<[string, string, 'first' | 'second']>([
    ['names the first', 'FOGRA39', 'first'],
    ['names the second', 'FOGRA51', 'second'],
    ['names neither', 'FOGRA28', 'first'],
  ])('leaves one GTS_PDFX intent of two for the same profile when the call %s condition', (_, identifier, updated) => {
    const document = loadDocument(base().bytes);
    const first = conditionIntent(document, 'GTS_PDFX', 'FOGRA39');
    const archive = conditionIntent(document, 'GTS_PDFA1', 'FOGRA39');
    const second = conditionIntent(document, 'GTS_PDFX', 'FOGRA51');
    setCatalogEntry(document, 'OutputIntents', pdfArray([first.intentReference, archive.intentReference, second.intentReference, first.intentReference]));
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: identifier });
    const [kept, dropped] = updated === 'first' ? [first, second] : [second, first];
    expect([result, document.catalog().get(pdfName('OutputIntents').bytes)]).toStrictEqual([
      { action: 'replaced', removedSubtypes: updated === 'first' ? ['GTS_PDFX'] : ['GTS_PDFX', 'GTS_PDFX'], profile: kept.profileReference },
      pdfArray([kept.intentReference, archive.intentReference]),
    ]);
    expect(['OutputConditionIdentifier', 'Info'].map(name => textOf(intentOf(document), name))).toStrictEqual([
      identifier,
      identifier === 'FOGRA28' ? 'FOGRA28' : `${identifier} as stored`,
    ]);
    expect([dropped.intentReference, dropped.profileReference, archive.profileReference].map(reference => document.get(reference).kind)).toStrictEqual([
      'null',
      'null',
      'stream',
    ]);
  });

  it('lists the intent it updates once, and removes nothing, when OutputIntents lists it twice', () => {
    const document = loadDocument(base().bytes);
    const { intentReference, profileReference } = conditionIntent(document, 'GTS_PDFX', 'FOGRA39');
    setCatalogEntry(document, 'OutputIntents', pdfArray([intentReference, intentReference]));
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect([result, document.catalog().get(pdfName('OutputIntents').bytes), textOf(intentOf(document), 'Info')]).toStrictEqual([
      { action: 'updated', removedSubtypes: [], profile: profileReference },
      pdfArray([intentReference]),
      'FOGRA39 as stored',
    ]);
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

// Every stream of the file whose dictionary has an N entry, which only the profile streams here carry.
const profileStreams = (document: LoadedDocument): Array<PdfReference> => {
  const size = document.structure.trailer.get(pdfName('Size').bytes);
  if (size?.kind !== 'integer') {
    throw new Error('the trailer has no Size');
  }
  const references: Array<PdfReference> = [];
  for (let number = 1; number < size.value; number++) {
    const value = document.read(pdfReference(number, 0), { streamData: 'omit' });
    if (value.kind === 'stream' && value.dictionary.get(pdfName('N').bytes) !== undefined) {
      references.push(pdfReference(number, 0));
    }
  }
  return references;
};

// A one-page document created with an ICCBased space for `pageProfile` that one fill draws in, saved and read back.
const createdWithSpace = (pageProfile: Uint8Array): LoadedDocument => {
  const document = createDocument();
  const space = document.iccBased({ profile: pageProfile });
  const mediaBox = rect(pt(0), pt(0), pt(100), pt(100));
  document.addPage({ mediaBox, trimBox: mediaBox }).draw(content => {
    content.fillColor(space.color(0.1, 0.2, 0.3, 0.4));
    content.path(path => path.rect(10, 10, 50, 50));
    content.fill('nonzero');
  });
  return loadDocument(document.save().toBytes());
};

const spaceStream = (document: LoadedDocument): PdfReference | undefined => {
  const space = pageResource(document, 0, 'ColorSpace', 'CS1');
  const stream = space.kind === 'array' ? space.items[1] : undefined;
  return stream?.kind === 'reference' ? stream : undefined;
};

describe('the profile stream of a page ICCBased space', () => {
  it('shares the stream of a created document whose space holds the same profile, in a file that passes the PDF/X-4 checks', () => {
    const loaded = createdWithSpace(profile);
    const result = writeGtsPdfxOutputIntent(loaded, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    writePdfX4Metadata(loaded, { metadataDate: pdfDate({ year: 2026, month: 12, day: 18, hour: 0, minute: 0, second: 0, offset: 'Z' }), trapped: 'False' });
    preparePdfX4Pages(loaded);
    const saved = loadDocument(loaded.save().toBytes());
    const streams = profileStreams(saved);
    const report = checkPdfX4(saved);
    expect([
      result.profile,
      streams,
      intentOf(saved).get(pdfName('DestOutputProfile').bytes),
      report.summary,
      report.findings.filter(finding => finding.status === 'violation'),
    ]).toStrictEqual([spaceStream(loaded), [spaceStream(saved)], spaceStream(saved), 'no-violation-found-by-these-rules', []]);
  });

  it('embeds its own stream for a profile that differs from the space’s only in the rendering intent byte', () => {
    // ICC.1:2022, 7.2.18: the profile ID leaves the rendering intent out, so only a comparison of the bytes tells these profiles apart.
    const pageProfile = profile.slice();
    pageProfile[67] = 0;
    const loaded = createdWithSpace(pageProfile);
    const result = writeGtsPdfxOutputIntent(loaded, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const saved = loadDocument(loaded.save().toBytes());
    const [pageStream, intentStream] = profileStreams(saved);
    expect([
      result.profile.objectNumber === spaceStream(loaded)?.objectNumber,
      spaceStream(saved),
      intentOf(saved).get(pdfName('DestOutputProfile').bytes),
    ]).toStrictEqual([false, pageStream, intentStream]);
    expect(
      [pageStream, intentStream].map(reference => (reference === undefined ? undefined : comparison(saved.decodeStream(reference).data, profile))),
    ).toStrictEqual([
      [profile.byteLength, 67],
      [profile.byteLength, -1],
    ]);
  });

  // ISO 32000-1:2008, 8.6.5.5, Table 66: N, Alternate, Range and Metadata are the entries of an ICC profile stream beside the stream entries of 7.3.8.2, Table 5.
  it.each<[string, boolean, string, Uint8Array]>([
    ['a Flate stream with N 4', true, '/N 4/Filter/FlateDecode', deflateZlib(profile)],
    ['an unfiltered stream with N 4 and an Alternate', true, '/N 4/Alternate/DeviceCMYK', profile],
    ['a stream holding the profile under N 3', false, '/N 3/Filter/FlateDecode', deflateZlib(profile)],
    ['a stream with a Range entry', false, '/N 4/Range[0 1 0 1 0 1 0 1]/Filter/FlateDecode', deflateZlib(profile)],
    ['a stream with a Metadata entry', false, '/N 4/Metadata 5 0 R/Filter/FlateDecode', deflateZlib(profile)],
    ['a stream whose data does not inflate', false, '/N 4/Filter/FlateDecode', profile],
  ])('shares %s: %s', (_, reused, dictionary, data) => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0[/ICCBased 4 0 R]>>>>>>' },
            { number: 4, body: streamBody(dictionary, latin1Text(data)) },
            { number: 5, body: streamBody('/Type/Metadata/Subtype/XML', '<x:xmpmeta xmlns:x="adobe:ns:meta/"/>') },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const result = writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    expect([result.profile.objectNumber === 4, comparison(document.decodeStream(result.profile).data, profile)]).toStrictEqual([
      reused,
      [profile.byteLength, -1],
    ]);
  });

  it('searches past a page whose Resources does not parse', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources 9 0 R>>' },
            { number: 4, body: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflateZlib(profile))) },
            { number: 6, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0[/ICCBased 4 0 R]>>>>>>' },
            { number: 9, body: '<</Broken (unterminated' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' }).profile).toStrictEqual(pdfReference(4, 0));
  });

  it('searches past a page colour space that does not parse', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0 9 0 R/CS1[/ICCBased 4 0 R]>>>>>>' },
            { number: 4, body: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflateZlib(profile))) },
            { number: 9, body: '[/ICCBased (unterminated' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' }).profile).toStrictEqual(pdfReference(4, 0));
  });

  it('shares the first matching stream in page order', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0[/ICCBased 4 0 R]>>>>>>' },
            { number: 4, body: streamBody('/N 4', latin1Text(profile)) },
            { number: 6, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0[/ICCBased 7 0 R]>>>>>>' },
            { number: 7, body: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflateZlib(profile))) },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' }).profile).toStrictEqual(pdfReference(4, 0));
  });

  it('writes the same bytes as before for a page whose colour spaces hold no ICCBased space', async () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            {
              number: 3,
              body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0/DeviceCMYK/CS1[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.9 0.1]/N 1>>]>>>>>>',
            },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
    const saved = document.save().toBytes();
    expect([saved.byteLength, new Uint8Array(await crypto.subtle.digest('SHA-256', saved)).toHex()]).toStrictEqual([
      181_893,
      'eabbfaa9643fb5a79485bd194be705da4ce8dfa055f3c013a95ca94cf56d3977',
    ]);
  });
});

const MEBIBYTE = 1024 * 1024;
const commented = (value: string): string => `%${'x'.repeat(MEBIBYTE)}\n${value}`;

describe('the processed-bytes budget of replacing an output intent', () => {
  // Loading reads neither intent 5 nor object 6, and object 6 is the only large read of the call; the intent is removed, so its identifier is not read, and the catalog and every other object the call reads afterwards come from the parsed-object cache.
  it.each([
    {
      read: 'the profile of the intent',
      intent: '/S/GTS_PDFX/DestOutputProfile 6 0 R',
      object: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflateZlib(new Uint8Array(MEBIBYTE)))),
    },
    { read: 'the subtype of an intent it removes', intent: '/S 6 0 R', object: commented('/GTS_PDFX') },
    { read: 'an object behind an intent it removes', intent: '/S/GTS_PDFX/Extra 6 0 R', object: commented('<<>>') },
  ])('refuses the call when reading $read exhausts the budget and leaves the document unchanged', ({ intent, object }) => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OutputIntents[5 0 R]>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 5, body: `<</Type/OutputIntent/OutputConditionIdentifier(Old)${intent}>>` },
            { number: 6, body: object },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
      { maxProcessedBytes: 256 * 1024 },
    );
    const catalog = document.get(pdfReference(1, 0));
    const before = document.save().toBytes();
    expect(() => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'Custom', info: 'x', existing: 'replace' })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }),
    );
    expect([document.get(pdfReference(1, 0)), comparison(document.save().toBytes(), before)]).toStrictEqual([catalog, [before.byteLength, -1]]);
  });

  it('refuses the call when decoding a page ICCBased stream exhausts the budget and leaves the document unchanged', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0[/ICCBased 4 0 R]>>>>>>' },
            { number: 4, body: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflateZlib(new Uint8Array(MEBIBYTE)))) },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
      { maxProcessedBytes: 256 * 1024 },
    );
    const catalog = document.get(pdfReference(1, 0));
    const before = document.save().toBytes();
    expect(() => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }),
    );
    expect([document.get(pdfReference(1, 0)), comparison(document.save().toBytes(), before)]).toStrictEqual([catalog, [before.byteLength, -1]]);
  });
});

// Every kid of the page tree root but the last inherits its Resources, whose ColorSpace, written in object 4 or directly, holds `entries` indirect CalGray arrays and no ICCBased space; the last kid names the stream that holds the profile.
const sharedSpacesSource = (inheriting: number, entries: number, written: 'indirect' | 'direct'): Uint8Array<ArrayBuffer> => {
  const kids = Array.from({ length: inheriting }, (_, index) => 100 + index);
  const spaces = Array.from({ length: entries }, (_, index) => 10 + index);
  const dictionary = `<<${spaces.map(number => `/CS${String(number)} ${String(number)} 0 R`).join('')}>>`;
  return buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        {
          number: 2,
          body: `<</Type/Pages/Kids[${[...kids, 3].map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(inheriting + 1)}/Resources<</ColorSpace ${written === 'indirect' ? '4 0 R' : dictionary}>>>>`,
        },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CS0[/ICCBased 5 0 R]>>>>>>' },
        { number: 4, body: dictionary },
        { number: 5, body: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflateZlib(profile))) },
        ...spaces.map(number => ({ number, body: `[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma ${String(number)}>>]` })),
        ...kids.map(number => ({ number, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' })),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};

// The processed bytes the call charges a budget of `maxProcessedBytes` on `source` loaded with no parsed-object cache, and the profile and action it returns.
const sharedSpacesRun = (source: Uint8Array, maxProcessedBytes?: number) => {
  const document = loadDocument(source, { parsedObjectCacheBytes: 0 });
  const budget = createBudget([document], maxProcessedBytes === undefined ? {} : { maxProcessedBytes });
  const { profile: shared, action } = budget.run(() => writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' }));
  return { spent: budget.processedBytes.spent, shared, action };
};

describe('the page search of a ColorSpace dictionary that pages share', () => {
  // ISO 32000-1:2008, 7.7.3.4: a page inherits Resources from its page tree node, so every page but the last reaches the one ColorSpace dictionary, which no parsed-object cache keeps between pages.
  it.each<['indirect' | 'direct', number]>([
    ['indirect', 423_789],
    ['direct', 423_641],
  ])('searches a dictionary written %s once, charging three inheriting pages for its entries once', (written, charge) => {
    const spent = (inheriting: number, entries: number) => sharedSpacesRun(sharedSpacesSource(inheriting, entries, written)).spent;
    expect(spent(3, 6) - spent(3, 3)).toBe(spent(1, 6) - spent(1, 3));
    const source = sharedSpacesSource(3, 3, written);
    expect(sharedSpacesRun(source, charge)).toStrictEqual({ spent: charge, shared: pdfReference(5, 0), action: 'added' });
    expect(() => sharedSpacesRun(source, charge - 1)).toThrow(ResourceLimitError);
    expect(() => sharedSpacesRun(source, charge - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});
