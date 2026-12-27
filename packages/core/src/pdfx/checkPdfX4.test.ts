import type { LoadOptions, LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { PdfX4RuleId } from './checkPdfX4.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import profile from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import { pdfDate } from '../date/pdfDate.ts';
import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfString } from '../object/pdfObject.ts';
import { iccProfileBytes, matrixLutTag, withMalformedCopyright } from '../testing/iccProfileBytes.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { streamResolutionChain } from '../testing/streamResolutionChain.ts';

import { checkPdfX4, pdfX4Rules } from './checkPdfX4.ts';
import { preparePdfX4Pages } from './preparePages.ts';
import { setCatalogEntry, setPageEntry } from './testing/pdfxDocument.ts';
import { writePdfX4Metadata } from './writeMetadata.ts';
import { writeGtsPdfxOutputIntent } from './writeOutputIntent.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' });

interface SourceParts {
  readonly page?: string;
  readonly extra?: ReadonlyArray<TestObject>;
  readonly catalog?: string;
  readonly trailer?: string;
}

const source = ({ page = '/Resources<<>>', extra = [], catalog = '', trailer = '' }: SourceParts = {}) =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]${page}>>` },
        ...extra,
      ],
      trailer: `/Root 1 0 R/ID[<${'01'.repeat(16)}><${'02'.repeat(16)}>]${trailer}`,
    },
  ]);

const raw = (parts?: SourceParts, options?: LoadOptions): LoadedDocument => loadDocument(source(parts).bytes, options);

const prepared = (parts?: SourceParts) => {
  const document = raw(parts);
  writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
  writePdfX4Metadata(document, { metadataDate: date, trapped: 'False' });
  preparePdfX4Pages(document);
  return document;
};

const finding = (document: LoadedDocument, rule: PdfX4RuleId) => checkPdfX4(document).findings.find(item => item.rule === rule);
const statusOf = (document: LoadedDocument, rule: PdfX4RuleId) => finding(document, rule)?.status;
const statuses = (document: LoadedDocument) => Object.fromEntries(checkPdfX4(document).findings.map(item => [item.rule, item.status]));

type Fields = ReadonlyArray<readonly [string, PdfDirectObject | undefined]>;

const entries = (fields: Fields): PdfDictionaryEntries => {
  const result = new PdfDictionaryEntries();
  for (const [name, value] of fields) {
    if (value !== undefined) {
      result.set(pdfName(name).bytes, value);
    }
  }
  return result;
};

const stream = (document: LoadedDocument, data: Uint8Array, fields: Fields = []) => document.object({ kind: 'stream', dictionary: entries(fields), data });

/** A GTS_PDFX intent for FOGRA39 with the fogra28l profile, with `overrides` replacing or, when undefined, removing entries. */
const pdfxIntent = (document: LoadedDocument, overrides: Fields = [], bytes: Uint8Array = profile): Fields => {
  const fields = new Map<string, PdfDirectObject | undefined>([
    ['Type', pdfName('OutputIntent')],
    ['S', pdfName('GTS_PDFX')],
    ['OutputConditionIdentifier', pdfLiteralString('FOGRA39')],
    ['DestOutputProfile', stream(document, bytes, [['N', pdfInteger(4)]])],
  ]);
  for (const [name, value] of overrides) {
    fields.set(name, value);
  }
  return [...fields];
};

const withIntents = (build: (document: LoadedDocument) => ReadonlyArray<Fields>, options?: LoadOptions): LoadedDocument => {
  const document = raw({}, options);
  setCatalogEntry(document, 'OutputIntents', pdfArray(build(document).map(fields => document.object(pdfDictionary(entries(fields))))));
  return document;
};

const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
// ICC.1:2022, 7.2.5: 'prtr' is the output device class and 'mntr' the display device class; 9.2 defines the AToB1 and BToA0 tags.
const rgbProfile = (profileClass: string, tags: ReadonlyArray<string>) =>
  iccProfileBytes({
    profileClass,
    colorSpace: 'RGB ',
    pcs: 'XYZ ',
    tags: tags.map(signature => [signature, matrixLutTag(signature.startsWith('B') ? 'mBA ' : 'mAB ', identity)] as const),
  });

// The Lab and Gray lut16Type tables use an identity matrix and two samples per table and grid axis under ICC.1:2022, 10.10, Table 40.
const grayLut = (inputs: number, outputs: number): Uint8Array => {
  const ramp = [0, 65_535];
  const samples = [
    ...Array.from({ length: inputs }, () => ramp).flat(),
    ...new Uint16Array(2 ** inputs * outputs).fill(32_768),
    ...Array.from({ length: outputs }, () => ramp).flat(),
  ];
  const bytes = new Uint8Array(52 + samples.length * 2);
  bytes.set(new TextEncoder().encode('mft2'));
  bytes.set([inputs, outputs, 2], 8);
  const view = new DataView(bytes.buffer);
  for (const offset of [12, 28, 44]) {
    view.setInt32(offset, 65_536);
  }
  view.setUint16(48, 2);
  view.setUint16(50, 2);
  for (const [index, sample] of samples.entries()) {
    view.setUint16(52 + index * 2, sample);
  }
  return bytes;
};

const xmp = (properties: ReadonlyArray<string>) =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${properties
    .map(
      property =>
        `<rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfxid="http://www.npes.org/pdfx/ns/id/">${property}</rdf:Description>`,
    )
    .join('')}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

const withMetadata = (info: string | undefined, packet: ReadonlyArray<string> | undefined): LoadedDocument =>
  raw({
    catalog: packet === undefined ? '' : '/Metadata 9 0 R',
    trailer: info === undefined ? '' : '/Info 8 0 R',
    extra: [
      ...(info === undefined ? [] : [{ number: 8, body: `<<${info}>>` }]),
      ...(packet === undefined ? [] : [{ number: 9, body: streamBody('/Type/Metadata/Subtype/XML', xmp(packet)) }]),
    ],
  });

const version = (value: string) => `<pdfxid:GTS_PDFXVersion>${value}</pdfxid:GTS_PDFXVersion>`;
const trappedXmp = (value: string) => `<pdf:Trapped>${value}</pdf:Trapped>`;

// ISO 32000-1:2008, 12.6.4.16 and 12.6.4.7: a JavaScript action carries JS, and a URI action carries URI.
// 7.3.10: S may be an indirect reference to the name.
const action = (document: LoadedDocument, subtype: 'JavaScript' | 'URI', indirect = false) =>
  document.object(
    pdfDictionary(
      entries([
        ['S', indirect ? document.object(pdfName(subtype)) : pdfName(subtype)],
        [subtype === 'JavaScript' ? 'JS' : 'URI', pdfLiteralString('x')],
      ]),
    ),
  );

const annotation = (document: LoadedDocument, subtype: PdfDirectObject) =>
  document.object(
    pdfDictionary(
      entries([
        ['Type', pdfName('Annot')],
        ['Subtype', subtype],
      ]),
    ),
  );

const info = ['Info', pdfLiteralString('x')] as const;

const lzwImage = 'BI /W 1 /H 1 /BPC 8 /CS /G /F /LZW ID\nX\nEI';

// The ColorSpace resources that name `space` /Z, and a Type 3 font whose glyph descriptions object 7 names, with `resources` in its dictionary.
const spaces = (space: string): string => `/ColorSpace<</Z/${space}>>`;
const type3 = (resources: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs 7 0 R/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]${resources}>>`;

describe('pdfx structural checker', () => {
  it('checks a stream at the resolution limit and reports an over-deep stream as unreadable', () => {
    const catalog = '/Private 10 0 R';
    const report = (extra: ReadonlyArray<TestObject>) => checkPdfX4(raw({ catalog, extra }, { parsedObjectCacheBytes: 0 }));
    expect(report(streamResolutionChain(10, 32))).toStrictEqual(report([{ number: 10, body: streamBody('', '') }]));
    expect(report(streamResolutionChain(10, 33))).toStrictEqual(report([{ number: 10, body: '<</Broken (unterminated' }]));
  });

  it('leaves the LZW rule unchecked when rereading a filter exceeds the stream resolution limit', () => {
    // Object 11 warms the cache for object 10, which object 50 names, then object 60, whose 3,273 bytes of syntax cost 131,048 of the cache's 131,072 bytes, evicts the whole chain before the rule reads the Filter of object 51.
    const catalog = '/Private[51 0 R 60 0 R 50 0 R 11 0 R]';
    const filters = [50, 51].map(number => ({ number, body: streamBody('/Filter 10 0 R', '') }));
    const filler = { number: 60, body: `(${'x'.repeat(3271)})` };
    const report = (depth: number) =>
      checkPdfX4(raw({ catalog, extra: [...streamResolutionChain(10, depth), ...filters, filler] }, { parsedObjectCacheBytes: 128 * 1024 }));
    const atLimit = report(32);
    expect(report(33)).toStrictEqual({
      ...atLimit,
      findings: atLimit.findings.map(finding =>
        finding.rule === 'X4-LZW'
          ? {
              ...finding,
              status: 'not-checked',
              detail: 'PDF/X-4 restricts LZWDecode filter, and this rule cannot check every occurrence because 1 references could not be resolved',
            }
          : finding,
      ),
    });
  });

  describe('output profile streams that cannot be read', () => {
    const data = latin1Text(rgbProfile('prtr', ['B2A0']));
    const intent = '/OutputIntents[<</S/GTS_PDFX/OutputConditionIdentifier(FOGRA39)/DestOutputProfile 10 0 R>>]';
    const profileObject = { number: 10, body: streamBody('/N 3', data) };
    const broken = { number: 50, body: '<</Broken (unterminated' };
    const report = (extra: ReadonlyArray<TestObject>, other = '') => checkPdfX4(raw({ catalog: `${intent}${other}`, extra }, { parsedObjectCacheBytes: 0 }));

    it.each([
      ['a stream past the resolution limit', streamResolutionChain(10, 33, '/N 3', data)],
      ['a stream object that cannot be parsed', [{ ...broken, number: 10 }]],
    ] as const)('leaves the output profile unchecked for %s', (_, extra) => {
      expect(report(streamResolutionChain(10, 32, '/N 3', data))).toStrictEqual(report([profileObject]));
      const baseline = report([profileObject, broken], '/Private 50 0 R');
      expect(report(extra)).toStrictEqual({
        ...baseline,
        findings: baseline.findings.map(finding =>
          finding.rule === 'X4-OI-PROFILE' ? { ...finding, status: 'not-checked', detail: 'DestOutputProfile could not be read' } : finding,
        ),
      });
    });
  });

  // Object 7 has generation 0, so a reference naming generation 1 cannot be read, and object 8 does not parse.
  describe('entries that cannot be read', () => {
    const extra = [
      { number: 7, body: '<<>>' },
      { number: 8, body: '(unterminated' },
    ];
    const intentRules: ReadonlyArray<PdfX4RuleId> = ['X4-OI-PRESENT', 'X4-OI-ENTRIES', 'X4-OI-PROFILE'];

    it.each<[string, SourceParts, string, ReadonlyArray<PdfX4RuleId>]>([
      ['AcroForm names another generation', { catalog: '/AcroForm 7 1 R' }, '/AcroForm<<>>', ['X4-FORMS']],
      ['Names names another generation', { catalog: '/Names 7 1 R' }, '/Names<<>>', ['X4-JS']],
      ['OutputIntents names another generation', { catalog: '/OutputIntents 7 1 R' }, '/OutputIntents[]', intentRules],
      ['an output intent names another generation', { catalog: '/OutputIntents[7 1 R]' }, '/OutputIntents[]', intentRules],
    ])('leaves only the rules that need them not checked when %s', (_, parts, readable, rules) => {
      const report = checkPdfX4(raw({ ...parts, extra }));
      const baseline = checkPdfX4(raw({ catalog: readable, extra }));
      expect(report.findings.filter(item => !rules.includes(item.rule))).toStrictEqual(baseline.findings.filter(item => !rules.includes(item.rule)));
      expect(report.findings.filter(item => rules.includes(item.rule)).map(item => [item.rule, item.status, item.detail])).toStrictEqual(
        rules.map(rule => [
          rule,
          'not-checked',
          'an object this rule needs could not be read: reference 7 1 R names generation 1, but the in-use entry has generation 0',
        ]),
      );
    });

    it('leaves the output intent rules not checked when an intent does not parse', () => {
      const document = raw({ catalog: '/OutputIntents[8 0 R]', extra });
      expect(intentRules.map(rule => statusOf(document, rule))).toStrictEqual(['not-checked', 'not-checked', 'not-checked']);
    });

    it('checks a GTS_PDFX intent after one that cannot be read', () => {
      const document = raw({ catalog: '/OutputIntents[7 1 R<</S/GTS_PDFX/OutputConditionIdentifier(FOGRA39)>>]', extra });
      expect(intentRules.map(rule => statusOf(document, rule))).toStrictEqual(['passed', 'passed', 'violation']);
    });

    it('finds a JavaScript action when Names cannot be read', () => {
      expect(finding(raw({ catalog: '/Names 7 1 R/OpenAction<</S/JavaScript/JS(x)>>', extra }), 'X4-JS')).toMatchObject({
        status: 'violation',
        detail: 'JavaScript action was found',
      });
    });

    it('ends the check when the budget runs out inside a rule', () => {
      const document = raw({ catalog: '/AcroForm 9 0 R', extra: [{ number: 9, body: `<<>>%${'x'.repeat(100_000)}` }] }, { parsedObjectCacheBytes: 0 });
      const spent = createBudget([document]);
      spent.run(() => checkPdfX4(document));
      const limited = createBudget([document], { maxProcessedBytes: spent.processedBytes.spent - 1 });
      expect(() => limited.run(() => checkPdfX4(document))).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
    });
  });

  it('reports every rule of pdfX4Rules once, in order, with its source and authority', () => {
    const report = checkPdfX4(prepared());
    expect(report.findings.map(({ rule, source: from, authority }) => ({ id: rule, source: from, authority }))).toStrictEqual(pdfX4Rules);
    expect(report.summary).toBe('no-violation-found-by-these-rules');
  });

  it('passes the structures the writers added and leaves every other rule not checked', () => {
    // ISO 15930-7:2010, clause 6 sets the requirements the not-checked rules leave open, so passing these checks is not a claim of conformance.
    expect(statuses(prepared())).toStrictEqual({
      'X4-VERSION': 'not-checked',
      'X4-PDF17-KEYS': 'not-checked',
      'X4-ENCRYPT': 'passed',
      'X4-OI-PRESENT': 'passed',
      'X4-OI-ENTRIES': 'passed',
      'X4-OI-PROFILE': 'passed',
      'X4-OI-PROFILE-VERSION': 'not-checked',
      'X4-XMP-VERSION': 'passed',
      'X4-XMP-MM': 'not-checked',
      'X4-TRAPPED': 'passed',
      'X4-TRAPPED-XMP': 'passed',
      'X4-BOXES': 'passed',
      'X4-JS': 'passed',
      'X4-FORMS': 'passed',
      'X4-ANNOTS': 'not-checked',
      'X4-TRANSFER': 'not-checked',
      'X4-LZW': 'passed',
      'X4-EMBEDDED': 'passed',
      'X4-EXTERNAL': 'passed',
      'X4-FONTS': 'not-checked',
      'X4-SPOT-ALTERNATE': 'not-checked',
      'X4-PS': 'not-checked',
      'X4-BXEX': 'not-checked',
      'X4-INTENTS': 'not-checked',
      'X4-LIMITS': 'not-checked',
      'X4-TRANSPARENCY': 'not-checked',
      'X4-OC': 'not-checked',
    });
  });

  it('leaves the rules it never checks not checked on an unprepared document too', () => {
    const report = statuses(raw());
    const unchecked = [
      'X4-VERSION',
      'X4-PDF17-KEYS',
      'X4-OI-PROFILE-VERSION',
      'X4-XMP-MM',
      'X4-ANNOTS',
      'X4-TRANSFER',
      'X4-FONTS',
      'X4-SPOT-ALTERNATE',
      'X4-PS',
      'X4-BXEX',
      'X4-INTENTS',
      'X4-LIMITS',
      'X4-TRANSPARENCY',
      'X4-OC',
    ];
    expect(unchecked.map(rule => [rule, report[rule]])).toStrictEqual(unchecked.map(rule => [rule, 'not-checked']));
  });

  it('reports missing structures as violations and keeps uncertain rules unverified', () => {
    const report = checkPdfX4(raw());
    const status = (rule: string) => report.findings.find(item => item.rule === rule)?.status;
    expect(report.summary).toBe('violations-found');
    expect(status('X4-OI-PRESENT')).toBe('violation');
    expect(status('X4-XMP-VERSION')).toBe('violation');
    expect(status('X4-BOXES')).toBe('violation');
    expect(status('X4-PDF17-KEYS')).toBe('not-checked');
  });

  it('refuses a document that loadDocument did not create', () => {
    const document = raw();
    expect(() => checkPdfX4({ ...document })).toThrow(InvalidArgumentError);
    expect(() => checkPdfX4({ ...document })).toThrow(expect.objectContaining({ reason: 'document-handle', argument: 'document' }));
  });

  it('names the media-management fields that are present or absent without checking them', () => {
    const present = finding(prepared(), 'X4-XMP-MM');
    const absent = finding(raw(), 'X4-XMP-MM');
    expect([present?.status, absent?.status]).toStrictEqual(['not-checked', 'not-checked']);
    expect(present?.detail).not.toMatch(/absent/);
    expect(absent?.detail).toMatch(/xmpMM:DocumentID, xmpMM:VersionID, xmpMM:RenditionClass absent/);
  });

  describe('output intent', () => {
    it.each<[string, Fields, 'violation' | 'passed', boolean]>([
      // Each identifier case carries Info, so that only the identifier check can report the violation.
      ['without OutputConditionIdentifier', [['OutputConditionIdentifier', undefined], info], 'violation', false],
      ['with an empty OutputConditionIdentifier', [['OutputConditionIdentifier', pdfLiteralString('')], info], 'violation', false],
      ['with OutputConditionIdentifier written as a name', [['OutputConditionIdentifier', pdfName('FOGRA39')], info], 'violation', false],
      ['for an unregistered condition without Info', [['OutputConditionIdentifier', pdfLiteralString('Custom')]], 'violation', false],
      [
        'for an unregistered condition with empty Info',
        [
          ['OutputConditionIdentifier', pdfLiteralString('Custom')],
          ['Info', pdfLiteralString('')],
        ],
        'violation',
        false,
      ],
      [
        'for an unregistered condition with Info',
        [
          ['OutputConditionIdentifier', pdfLiteralString('Custom')],
          ['Info', pdfLiteralString('x')],
        ],
        'passed',
        false,
      ],
      ['for a registered condition without RegistryName', [], 'passed', true],
      ['for a registered condition with RegistryName', [['RegistryName', pdfLiteralString('http://www.color.org')]], 'passed', false],
    ])('checks the entries of an intent %s', (_, overrides, status, recommendsRegistry) => {
      // ISO 32000-1:2008, 14.11.5, Table 365: OutputConditionIdentifier is required, and Info is required when it names no registered condition.
      const entry = finding(
        withIntents(document => [pdfxIntent(document, overrides)]),
        'X4-OI-ENTRIES',
      );
      expect([entry?.status, /RegistryName/.test(entry?.detail ?? '')]).toStrictEqual([status, recommendsRegistry]);
    });

    // ISO 32000-1:2008, 7.9.2.2 has text strings in PDFDocEncoding or UTF-16BE only, so before PDF 2.0 an identifier stored as the bytes 239, 187, 191 and FOGRA39 reads ï»¿FOGRA39, an unregistered condition that needs Info; the catalog Version counts where it is later than the header (7.5.2).
    it.each([
      ['a PDF 1.7 file', undefined, 'violation'],
      ['a catalog Version 2.0', 'direct', 'passed'],
      ['a catalog Version 2.0 in an indirect object', 'indirect', 'passed'],
    ] as const)('reads an identifier stored as UTF-8 without Info as %s holds it', (_name, version, status) => {
      const identifier = pdfString(Uint8Array.of(0xef, 0xbb, 0xbf, ...new TextEncoder().encode('FOGRA39')));
      const document = withIntents(document => [pdfxIntent(document, [['OutputConditionIdentifier', identifier]])]);
      if (version !== undefined) {
        setCatalogEntry(document, 'Version', version === 'direct' ? pdfName('2.0') : document.object(pdfName('2.0')));
      }
      expect(statusOf(document, 'X4-OI-ENTRIES')).toBe(status);
    });

    it('finds the GTS_PDFX intent after an intent of another subtype', () => {
      const document = withIntents(document => [[['S', pdfName('GTS_PDFA1')]], pdfxIntent(document)]);
      expect([statusOf(document, 'X4-OI-PRESENT'), statusOf(document, 'X4-OI-ENTRIES'), statusOf(document, 'X4-OI-PROFILE')]).toStrictEqual([
        'passed',
        'passed',
        'passed',
      ]);
    });

    it.each<[string, Fields, 'not-checked' | 'violation']>([
      ['valid', [], 'not-checked'],
      ['without OutputConditionIdentifier', [['OutputConditionIdentifier', undefined]], 'violation'],
    ])('does not pass a file with a second GTS_PDFX intent when the first is %s', (_, overrides, entriesStatus) => {
      const document = withIntents(document => [pdfxIntent(document, overrides), pdfxIntent(document, [['OutputConditionIdentifier', undefined]])]);
      expect(['X4-OI-PRESENT', 'X4-OI-ENTRIES', 'X4-OI-PROFILE'].map(rule => statuses(document)[rule])).toStrictEqual([
        'not-checked',
        entriesStatus,
        'not-checked',
      ]);
    });

    it('counts a GTS_PDFX intent that OutputIntents lists twice as one', () => {
      const document = raw();
      const intent = document.object(pdfDictionary(entries(pdfxIntent(document))));
      setCatalogEntry(document, 'OutputIntents', pdfArray([intent, intent]));
      expect(['X4-OI-PRESENT', 'X4-OI-ENTRIES', 'X4-OI-PROFILE'].map(rule => statuses(document)[rule])).toStrictEqual(['passed', 'passed', 'passed']);
    });

    it('reports no GTS_PDFX intent when only another subtype is present', () => {
      const document = withIntents(document => [pdfxIntent(document, [['S', pdfName('GTS_PDFA1')]])]);
      expect(statusOf(document, 'X4-OI-PRESENT')).toBe('violation');
    });

    it('reports no GTS_PDFX intent when OutputIntents is a dictionary rather than an array', () => {
      const document = raw();
      setCatalogEntry(document, 'OutputIntents', pdfDictionary(entries(pdfxIntent(document))));
      expect([statusOf(document, 'X4-OI-PRESENT'), statusOf(document, 'X4-OI-ENTRIES'), statusOf(document, 'X4-OI-PROFILE')]).toStrictEqual([
        'violation',
        'not-checked',
        'not-checked',
      ]);
    });

    const profileCases: ReadonlyArray<[string, (document: LoadedDocument) => Fields, 'violation' | 'passed' | 'not-checked', RegExp]> = [
      ['an absent DestOutputProfile', document => pdfxIntent(document, [['DestOutputProfile', undefined]]), 'violation', /not an embedded ICC stream/],
      ['a DestOutputProfile dictionary', document => pdfxIntent(document, [['DestOutputProfile', pdfDictionary()]]), 'violation', /not an embedded ICC stream/],
      [
        'a profile stream that does not decode',
        document => pdfxIntent(document, [['DestOutputProfile', stream(document, new TextEncoder().encode('garbage'), [['Filter', pdfName('FlateDecode')]])]]),
        'violation',
        /could not be decoded/,
      ],
      ['200 bytes that are not an ICC profile', document => pdfxIntent(document, [], new Uint8Array(200).fill(7)), 'violation', /invalid or unsupported/],
      [
        'a profile whose copyright tag is malformed',
        document => pdfxIntent(document, [], withMalformedCopyright(profile)),
        'violation',
        /invalid or unsupported: .*\bcprt\b/,
      ],
      [
        'a five-colorant profile',
        document => pdfxIntent(document, [], iccProfileBytes({ profileClass: 'prtr', colorSpace: '5CLR', pcs: 'Lab ', tags: [] })),
        'violation',
        /colour space/,
      ],
      [
        'a CMYK profile without BToA tags',
        document => pdfxIntent(document, [], iccProfileBytes({ profileClass: 'prtr', colorSpace: 'CMYK', pcs: 'Lab ', tags: [] })),
        'violation',
        /BToA/,
      ],
      [
        'an output profile with BToA0 for a registered condition',
        document => pdfxIntent(document, [], rgbProfile('prtr', ['B2A0'])),
        'passed',
        /output transform/,
      ],
      [
        'an output profile without AToB1 for an unregistered condition',
        document =>
          pdfxIntent(
            document,
            [
              ['OutputConditionIdentifier', pdfLiteralString('Custom')],
              ['Info', pdfLiteralString('x')],
            ],
            rgbProfile('prtr', ['B2A0']),
          ),
        'not-checked',
        /AtoB1/,
      ],
      [
        'an output profile with AToB1 for an unregistered condition',
        document =>
          pdfxIntent(
            document,
            [
              ['OutputConditionIdentifier', pdfLiteralString('Custom')],
              ['Info', pdfLiteralString('x')],
            ],
            rgbProfile('prtr', ['B2A0', 'A2B1']),
          ),
        'passed',
        /output transform/,
      ],
      ['a display profile with BToA0', document => pdfxIntent(document, [], rgbProfile('mntr', ['B2A0'])), 'not-checked', /not output class/],
    ];

    it.each(profileCases)('checks %s', (_, intent, status, detail) => {
      const entry = finding(
        withIntents(document => [intent(document)]),
        'X4-OI-PROFILE',
      );
      expect(entry?.status).toBe(status);
      expect(entry?.detail).toMatch(detail);
    });

    it('accepts a Gray output profile whose only BToA transform is BToA2', () => {
      const document = withIntents(document => {
        const gray = iccProfileBytes({
          profileClass: 'prtr',
          colorSpace: 'GRAY',
          pcs: 'Lab ',
          tags: [
            ['A2B1', grayLut(1, 3)],
            ['B2A2', grayLut(3, 1)],
          ],
        });
        return [
          pdfxIntent(document, [
            ['OutputConditionIdentifier', pdfLiteralString('Gray on coated paper')],
            ['Info', pdfLiteralString('Gray printing condition')],
            ['DestOutputProfile', stream(document, gray, [['N', pdfInteger(1)]])],
          ]),
        ];
      });
      expect([statusOf(document, 'X4-OI-ENTRIES'), statusOf(document, 'X4-OI-PROFILE')]).toStrictEqual(['passed', 'passed']);
    });

    it.each<[number, 'violation' | 'not-checked', RegExp]>([
      [24 * 1024 * 1024, 'violation', /invalid or unsupported/],
      [24 * 1024 * 1024 + 1, 'not-checked', /exceeds a parsing limit: ICC profile exceeds maxIccProfileBytes$/],
    ])('parses a %i-byte profile only up to the 24 MiB limit', (size, status, detail) => {
      const document = withIntents(document => [pdfxIntent(document, [], new Uint8Array(size))], { maxDecodedBytes: 32 * 1024 * 1024 });
      const entry = finding(document, 'X4-OI-PROFILE');
      expect(entry?.status).toBe(status);
      expect(entry?.detail).toMatch(detail);
    });

    it('names the limit that a small profile with too many tags exceeds', () => {
      // ICC.1:2022, 7.3.1: the tag count follows the 128-byte header.
      const bytes = Uint8Array.from(profile);
      new DataView(bytes.buffer).setUint32(128, 8193);
      const entry = finding(
        withIntents(document => [pdfxIntent(document, [], bytes)]),
        'X4-OI-PROFILE',
      );
      expect([entry?.status, entry?.detail.split(' because ')[1]]).toStrictEqual([
        'not-checked',
        'the profile exceeds a parsing limit: ICC tag count exceeds 8192',
      ]);
    });
  });

  describe('metadata', () => {
    it.each<[string, ReadonlyArray<string>, 'violation' | 'passed']>([
      ['one PDF/X-4 value', [version('PDF/X-4')], 'passed'],
      ['two PDF/X-4 values', [version('PDF/X-4'), version('PDF/X-4')], 'violation'],
      ['the value PDF/X-4p', [version('PDF/X-4p')], 'violation'],
    ])('checks an XMP packet with %s', (_, packet, status) => {
      expect(statusOf(withMetadata(undefined, packet), 'X4-XMP-VERSION')).toBe(status);
    });

    it('reads the PDF/X version only in the pdfxid namespace', () => {
      const unrelated = '<other:GTS_PDFXVersion xmlns:other="urn:example:other">PDF/X-4</other:GTS_PDFXVersion>';
      const packets = [[unrelated], [unrelated, version('PDF/X-4')]];
      expect(packets.map(packet => statusOf(withMetadata(undefined, packet), 'X4-XMP-VERSION'))).toStrictEqual(['violation', 'passed']);
    });

    it.each<[string, 'violation' | 'passed']>([
      ['/Trapped/True', 'passed'],
      ['/Trapped/False', 'passed'],
      ['/Trapped/Unknown', 'violation'],
      ['/Trapped(True)', 'violation'],
    ])('checks Info %s', (info, status) => {
      // ISO 32000-1:2008, Table 317 makes Trapped a name; CGATS Application Notes (2006), 2.17 asks for True or False.
      expect(statusOf(withMetadata(info, undefined), 'X4-TRAPPED')).toBe(status);
    });

    it.each<[string, string, ReadonlyArray<string> | undefined, 'violation' | 'passed']>([
      ['agrees with XMP True', '/Trapped/True', [trappedXmp('True')], 'passed'],
      ['shares the invalid value Unknown with XMP', '/Trapped/Unknown', [trappedXmp('Unknown')], 'violation'],
      ['disagrees with XMP False', '/Trapped/True', [trappedXmp('False')], 'violation'],
      ['has no XMP packet', '/Trapped/True', undefined, 'violation'],
    ])('checks Info Trapped that %s', (_, info, packet, status) => {
      // XMP Specification Part 3, Table 20 maps Info Trapped to pdf:Trapped.
      expect(statusOf(withMetadata(info, packet), 'X4-TRAPPED-XMP')).toBe(status);
    });
  });

  describe('page boxes', () => {
    it('flags both print-area boxes on one page', () => {
      const document = prepared();
      document.page(0).setBox('ArtBox', [pt(0), pt(0), pt(100), pt(100)]);
      const entry = finding(document, 'X4-BOXES');
      expect(entry?.status).toBe('violation');
      expect(entry?.location).toBe('page 0');
    });

    it.each<[string, 'violation' | 'passed', RegExp]>([
      ['/TrimBox[0 0 100 100]', 'passed', /inside/],
      ['/BleedBox[0 0 100 100]/TrimBox[10 10 90 90]', 'passed', /inside/],
      // 14.11.2.1: a bleed box that extends beyond the media box is reduced to their intersection, which still holds this trim box.
      ['/BleedBox[0 0 100 101]/TrimBox[10 10 90 90]', 'passed', /inside/],
      ['/BleedBox[0 0 100 101]/TrimBox[10 10 90 102]', 'violation', /MediaBox/],
      ['/ArtBox[10 10 90 90]', 'passed', /inside/],
      ['/TrimBox[-1 0 100 100]', 'violation', /MediaBox/],
      ['/TrimBox[0 0 101 100]', 'violation', /MediaBox/],
      ['/BleedBox[10 10 90 90]/TrimBox[10 10 90 90]', 'passed', /inside/],
      ['/BleedBox[10 10 90 90]/TrimBox[10 10 90 91]', 'violation', /BleedBox/],
      ['/CropBox[10 10 90 90]/TrimBox[10 10 90 90]', 'passed', /inside/],
      ['/CropBox[10 10 90 90]/TrimBox[10 9 90 90]', 'violation', /CropBox/],
    ])('checks a page with %s inside MediaBox [0 0 100 100]', (boxes, status, detail) => {
      // CGATS Application Notes (2006), 2.10 and ISO 32000-1:2008, 14.11.2: the trim or art box lies within the media, bleed and crop boxes.
      const entry = finding(raw({ page: `${boxes}/Resources<<>>` }), 'X4-BOXES');
      expect(entry?.status).toBe(status);
      expect(entry?.detail).toMatch(detail);
    });

    // Object 7 has generation 0 and is no number, and object 8 does not parse.
    it.each<[string, string, 'violation' | 'passed' | 'not-checked', RegExp]>([
      ['holds a string', '/TrimBox[0 0 (a) 3]', 'violation', /malformed: the TrimBox of page 3 0 R\[2\] must be a number/],
      ['has three numbers', '/TrimBox[0 0 3]', 'violation', /malformed: the TrimBox of page 3 0 R is not an array of four numbers/],
      ['holds a reference to a dictionary', '/TrimBox[0 0 7 0 R 3]', 'violation', /malformed: the TrimBox of page 3 0 R\[2\] must be a number/],
      ['names another generation', '/TrimBox 7 1 R', 'not-checked', /could not be read: reference 7 1 R/],
      ['holds a number that names another generation', '/TrimBox[0 0 7 1 R 3]', 'not-checked', /could not be read: reference 7 1 R/],
      ['names an object that does not parse', '/TrimBox 8 0 R', 'not-checked', /could not be read: unterminated/],
      ['is right beside a UserUnit that names another generation', '/TrimBox[0 0 3 3]/UserUnit 7 1 R', 'passed', /inside/],
      ['holds a string beside a number that names another generation', '/TrimBox[7 1 R 0 (a) 3]', 'violation', /malformed: the TrimBox of page 3 0 R\[2\]/],
      ['is malformed beside a box that names another generation', '/TrimBox[0 0 (a) 3]/ArtBox 7 1 R', 'violation', /malformed: the TrimBox of page 3 0 R\[2\]/],
      ['is missing beside a CropBox that names another generation', '/CropBox 7 1 R', 'violation', /either TrimBox or ArtBox/],
      ['stands beside an ArtBox and a BleedBox that names another generation', '/TrimBox[0 0 3 3]/ArtBox[0 0 3 3]/BleedBox 7 1 R', 'violation', /not both/],
      ['stands beside an ArtBox whose number names another generation', '/TrimBox[0 0 3 3]/ArtBox[0 0 7 1 R 3]', 'violation', /not both/],
      ['leaves MediaBox beside a BleedBox that names another generation', '/TrimBox[0 0 200 200]/BleedBox 7 1 R', 'violation', /beyond MediaBox/],
      ['leaves BleedBox beside a MediaBox that names another generation', '/MediaBox 7 1 R/BleedBox[0 0 3 3]/TrimBox[0 0 3 4]', 'violation', /beyond BleedBox/],
      ['leaves CropBox beside a TrimBox that names another generation', '/CropBox[0 0 3 3]/ArtBox[0 0 3 4]/TrimBox 7 1 R', 'violation', /beyond CropBox/],
      ['is right beside an ArtBox that names another generation', '/TrimBox[0 0 3 3]/ArtBox 7 1 R', 'not-checked', /could not be read: reference 7 1 R/],
      ['is right beside a BleedBox that names another generation', '/TrimBox[0 0 3 3]/BleedBox 7 1 R', 'not-checked', /could not be read: reference 7 1 R/],
    ])('checks a page whose box %s', (_, page, status, detail) => {
      const document = raw({
        page: `${page}/Resources<<>>`,
        extra: [
          { number: 7, body: '<<>>' },
          { number: 8, body: '(unterminated' },
        ],
      });
      const entry = finding(document, 'X4-BOXES');
      expect([entry?.status, entry?.location]).toStrictEqual([status, status === 'passed' ? undefined : 'page 0']);
      expect(entry?.detail).toMatch(detail);
    });

    it('names the first page with a wrong box after one whose box cannot be read', () => {
      const results = ['[0 0 100 101]', '[0 0 100 100]'].map(third => {
        const { bytes } = buildPdf([
          {
            xref: 'classic',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3/MediaBox[0 0 100 100]/Resources<<>>>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/TrimBox 2 1 R>>' },
              { number: 4, body: '<</Type/Page/Parent 2 0 R/TrimBox 2 2 R>>' },
              { number: 5, body: `<</Type/Page/Parent 2 0 R/TrimBox${third}>>` },
            ],
            trailer: '/Root 1 0 R',
          },
        ]);
        const entry = finding(loadDocument(bytes), 'X4-BOXES');
        return [entry?.status, entry?.location];
      });
      expect(results).toStrictEqual([
        ['violation', 'page 2'],
        ['not-checked', 'page 0'],
      ]);
    });

    it('names the first page whose box is wrong', () => {
      const document = loadDocument(
        buildPdf([
          {
            xref: 'classic',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 100]/Resources<<>>>>' },
              { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 101]/Resources<<>>>>' },
            ],
            trailer: '/Root 1 0 R',
          },
        ]).bytes,
      );
      expect(finding(document, 'X4-BOXES')?.location).toBe('page 1');
    });
  });

  describe('actions and forms', () => {
    it.each<[string, string, (document: LoadedDocument) => PdfDirectObject, 'violation' | 'passed' | 'not-checked']>([
      ['a JavaScript name tree', 'Names', document => pdfDictionary(entries([['JavaScript', document.object(pdfDictionary())]])), 'violation'],
      ['a reachable JavaScript action', 'OpenAction', document => action(document, 'JavaScript'), 'violation'],
      ['a reachable URI action', 'OpenAction', document => action(document, 'URI'), 'passed'],
      ['a JavaScript action whose S is indirect', 'OpenAction', document => action(document, 'JavaScript', true), 'violation'],
      ['a URI action whose S is indirect', 'OpenAction', document => action(document, 'URI', true), 'passed'],
      ['an additional action that runs JavaScript', 'AA', document => pdfDictionary(entries([['O', action(document, 'JavaScript')]])), 'violation'],
      ['an additional action that opens a URI', 'AA', document => pdfDictionary(entries([['O', action(document, 'URI')]])), 'not-checked'],
    ])('checks a document with %s', (_, name, value, status) => {
      const document = prepared();
      setCatalogEntry(document, name, value(document));
      expect(statusOf(document, 'X4-JS')).toBe(status);
    });

    const stale = { number: 9, body: '/JavaScript' };
    it.each<[string, ReadonlyArray<TestObject>, LoadOptions, 'violation' | 'passed' | 'not-checked']>([
      ['alone', [{ number: 4, body: '<</S 9 1 R/JS(x)>>' }, stale], {}, 'not-checked'],
      [
        'followed by a JavaScript action',
        [{ number: 4, body: '<</S 9 1 R/JS(x)/Next 5 0 R>>' }, { number: 5, body: '<</S/JavaScript/JS(x)>>' }, stale],
        {},
        'violation',
      ],
      [
        'after a JavaScript action',
        [{ number: 4, body: '<</S/JavaScript/JS(x)/Next 5 0 R>>' }, { number: 5, body: '<</S 9 1 R/JS(x)>>' }, stale],
        {},
        'violation',
      ],
      ['alone, loaded to read it as null', [{ number: 4, body: '<</S 9 1 R/JS(x)>>' }, stale], { generationMismatch: 'null' }, 'passed'],
    ])('checks an action whose S names another generation of an object, %s', (_, extra, options, status) => {
      const report = checkPdfX4(raw({ catalog: '/OpenAction 4 0 R', extra }, options));
      expect(report.findings.map(item => item.rule)).toStrictEqual(pdfX4Rules.map(rule => rule.id));
      expect(report.findings.find(item => item.rule === 'X4-JS')?.status).toBe(status);
    });

    it.each<[string, (document: LoadedDocument) => Fields, 'violation' | 'passed' | 'not-checked']>([
      [
        'an XFA entry',
        document => [
          ['Fields', pdfArray([])],
          ['XFA', document.object(pdfDictionary())],
        ],
        'violation',
      ],
      ['an empty Fields array', () => [['Fields', pdfArray([])]], 'passed'],
      ['one field', document => [['Fields', pdfArray([document.object(pdfDictionary(entries([['FT', pdfName('Tx')]])))])]], 'violation'],
      ['no Fields entry', () => [], 'not-checked'],
    ])('checks an AcroForm with %s', (_, fields, status) => {
      const document = prepared();
      setCatalogEntry(document, 'AcroForm', pdfDictionary(entries(fields(document))));
      expect(statusOf(document, 'X4-FORMS')).toBe(status);
    });
  });

  describe('LZW', () => {
    it('finds an LZW filter in reachable objects', () => {
      const document = prepared();
      setCatalogEntry(document, 'Extra', stream(document, Uint8Array.of(0), [['Filter', pdfName('LZWDecode')]]));
      expect(statusOf(document, 'X4-LZW')).toBe('violation');
    });

    // ISO 32000-1:2008, 7.3.8.2, Table 5: FFilter filters the data of the file F names. Object 9 has generation 0.
    it.each<[string, string, 'violation' | 'passed']>([
      ['LZWDecode alone', '/F(x.bin)/FFilter/LZWDecode', 'violation'],
      ['LZWDecode beside a Filter that names another generation', '/F(x.bin)/Filter 9 1 R/FFilter/LZWDecode', 'violation'],
      ['another filter', '/F(x.bin)/FFilter/FlateDecode', 'passed'],
    ])('reads the filters of external stream data, %s', (_, body, status) => {
      const document = raw({
        catalog: '/X 5 0 R',
        extra: [
          { number: 5, body: streamBody(body, '') },
          { number: 9, body: '/x' },
        ],
      });
      expect(statusOf(document, 'X4-LZW')).toBe(status);
    });

    it('ignores an LZW stream that nothing references', () => {
      const document = prepared();
      stream(document, Uint8Array.of(0), [['Filter', pdfName('LZWDecode')]]);
      expect(statusOf(document, 'X4-LZW')).toBe('passed');
    });

    it('finds an indirect LZW filter inside an indirect filter array', () => {
      const document = prepared();
      const filter = document.object(pdfName('LZWDecode'));
      const filters = document.object(pdfArray([pdfName('ASCII85Decode'), filter]));
      setCatalogEntry(document, 'Extra', stream(document, Uint8Array.of(0), [['Filter', filters]]));
      expect(statusOf(document, 'X4-LZW')).toBe('violation');
    });

    it.each<[string, string]>([
      ['after', '[9 1 R/LZWDecode]'],
      ['before', '[/LZWDecode 9 1 R]'],
    ])('finds an LZW filter %s a filter that names another generation of an object', (_, filters) => {
      const report = checkPdfX4(
        raw({
          catalog: '/X 5 0 R',
          extra: [
            { number: 5, body: streamBody(`/Filter${filters}`, 'x') },
            { number: 9, body: '/x' },
          ],
        }),
      );
      expect(report.findings.map(item => item.rule)).toStrictEqual(pdfX4Rules.map(rule => rule.id));
      expect(report.findings.find(item => item.rule === 'X4-LZW')?.status).toBe('violation');
    });

    it.each<[string, string, 'violation' | 'not-checked']>([
      ['alone', '', 'not-checked'],
      ['beside another stream with an LZW filter', '/Y 6 0 R', 'violation'],
    ])('checks a stream whose Filter names another generation of an object, %s', (_, other, status) => {
      const report = checkPdfX4(
        raw({
          catalog: `/X 5 0 R${other}`,
          extra: [
            { number: 5, body: streamBody('/Filter 9 1 R', 'x') },
            { number: 6, body: streamBody('/Filter/LZWDecode', 'x') },
            { number: 9, body: '/LZWDecode' },
          ],
        }),
      );
      expect(report.findings.map(item => item.rule)).toStrictEqual(pdfX4Rules.map(rule => rule.id));
      expect(report.findings.find(item => item.rule === 'X4-LZW')?.status).toBe(status);
    });

    it.each<[string, 'violation' | 'passed']>([
      ['BI /W 1 /H 1 /BPC 8 /CS /G /F /AHx ID\n00>\nEI', 'passed'],
      [lzwImage, 'violation'],
      ['BI /W 1 /H 1 /BPC 8 /CS /G /Filter /LZWDecode ID\nX\nEI', 'violation'],
      ['BI /W 1 /H 1 /BPC 8 /CS /G /F [/AHx /LZW] ID\nX\nEI', 'violation'],
      // Of a key written twice, the last value holds.
      ['BI /W 1 /H 1 /BPC 8 /CS /G /F /LZW /Filter /AHx ID\n00>\nEI', 'passed'],
      ['BI /W 1 /H 1 /BPC 8 /CS /G /Filter /AHx /F /LZW ID\nX\nEI', 'violation'],
    ])('checks the inline image %j in page content', (content, status) => {
      const document = prepared();
      setPageEntry(document, 0, 'Contents', stream(document, new TextEncoder().encode(content)));
      expect(statusOf(document, 'X4-LZW')).toBe(status);
    });

    it.each<[string, string, ReadonlyArray<TestObject>]>([
      [
        'a Type 3 glyph description',
        '/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R',
        [
          { number: 4, body: streamBody('', 'BT /F1 12 Tf (a) Tj ET') },
          {
            number: 5,
            body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]>>',
          },
          { number: 6, body: streamBody('', `0 0 d0 ${lzwImage}`) },
        ],
      ],
      [
        'an appearance state stream that omits its Subtype',
        '/Resources<<>>/Annots[4 0 R]',
        [
          { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AS/On/AP<</N<</On 5 0 R>>>>>>' },
          { number: 5, body: streamBody('/BBox[0 0 1 1]', lzwImage) },
        ],
      ],
      [
        'a direct normal appearance stream',
        '/Resources<<>>/Annots[4 0 R]',
        [
          { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 5 0 R>>>>' },
          { number: 5, body: streamBody('/BBox[0 0 1 1]', lzwImage) },
        ],
      ],
      [
        'a down appearance stream',
        '/Resources<<>>/Annots[4 0 R]',
        [
          { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 6 0 R/D 5 0 R>>>>' },
          { number: 5, body: streamBody('/BBox[0 0 1 1]', lzwImage) },
          { number: 6, body: streamBody('/BBox[0 0 1 1]', '') },
        ],
      ],
      [
        'a form XObject the page draws',
        '/Resources<</XObject<</X1 5 0 R>>>>/Contents 4 0 R',
        [
          { number: 4, body: streamBody('', '/X1 Do') },
          { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', lzwImage) },
        ],
      ],
      [
        'a tiling pattern',
        '/Resources<</Pattern<</P1 5 0 R>>>>/Contents 4 0 R',
        [
          { number: 4, body: streamBody('', '/Pattern cs /P1 scn 0 0 1 1 re f') },
          { number: 5, body: streamBody('/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', lzwImage) },
        ],
      ],
    ])('finds LZW in an inline image inside %s', (_, page, extra) => {
      // ISO 32000-1:2008, 8.9.7: inline images occur in any content stream, including forms, patterns, appearances and glyph descriptions.
      expect(statusOf(prepared({ page, extra }), 'X4-LZW')).toBe('violation');
    });

    // ISO 32000-1:2008, 7.8.3, 8.9.3 and 8.9.7: the size of the space the resources name /Z measures the data of an inline image. Twelve bytes of four RGB samples hold an EI after the fourth, where one component a sample ends them.
    describe('after an inline image in a space the resources name', () => {
      // Of one component, a comment hides the LZW image after the data.
      const hiding = `BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI%xxxx EI ${lzwImage.replaceAll('\n', ' ')} 1 0 0 rg`;
      // Of one component, the data ends before a hexadecimal string that cannot be read.
      const unreadable = 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI';
      const form = '/Type/XObject/Subtype/Form/BBox[0 0 1 1]';

      it.each<[string, string, ReadonlyArray<TestObject>]>([
        ['a page', `/Resources<<${spaces('DeviceRGB')}>>/Contents 4 0 R`, [{ number: 4, body: streamBody('', hiding) }]],
        [
          'a form with Resources of its own',
          `/Resources<<${spaces('DeviceGray')}/XObject<</F 5 0 R>>>>`,
          [{ number: 5, body: streamBody(`${form}/Resources<<${spaces('DeviceRGB')}>>`, hiding) }],
        ],
        ['a form without Resources', `/Resources<<${spaces('DeviceRGB')}/XObject<</F 5 0 R>>>>`, [{ number: 5, body: streamBody(form, hiding) }]],
        ...[
          ['5 0 R/G 6 0 R', 'the last'],
          ['6 0 R/G 5 0 R', 'the first'],
        ].map(([fonts, which]): [string, string, ReadonlyArray<TestObject>] => [
          `a glyph description of two fonts, ${String(which)} giving the space three components`,
          `/Resources<<${spaces('DeviceGray')}/Font<</F ${String(fonts)}>>>>`,
          [
            { number: 5, body: type3('') },
            { number: 6, body: type3(`/Resources<<${spaces('DeviceRGB')}>>`) },
            { number: 7, body: '<</a 8 0 R>>' },
            { number: 8, body: streamBody('', `1 0 d0 ${hiding}`) },
          ],
        ]),
      ])('finds the LZW filter in %s', (_, page, extra) => {
        expect(statusOf(raw({ page, extra }), 'X4-LZW')).toBe('violation');
      });

      // Two pages, of which the first gives the space one component and the second three, and form 9, which takes the resources of the page that names it.
      const pages = (first: string, second: string, content: string): LoadedDocument =>
        loadDocument(
          buildPdf([
            {
              xref: 'classic',
              objects: [
                { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
                { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 9 9]>>' },
                { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources<<${spaces('DeviceGray')}${first}>>/Next 4 0 R>>` },
                { number: 4, body: `<</Type/Page/Parent 2 0 R/Resources<<${spaces('DeviceRGB')}${second}>>/Previous 3 0 R>>` },
                { number: 9, body: streamBody(form, content) },
              ],
              trailer: '/Root 1 0 R',
            },
          ]).bytes,
        );

      it.each<[string, string, string, string, 'passed' | 'violation' | 'not-checked']>([
        ['an LZW image that only the page of three shows', '', '/XObject<</F 9 0 R>>', hiding, 'violation'],
        ['an LZW image that only the page of three would show', '/XObject<</F 9 0 R>>', '', hiding, 'passed'],
        ['content that only the page of one cannot read', '/XObject<</F 9 0 R>>', '', unreadable, 'not-checked'],
        ['content that only the page of one could not read', '', '/XObject<</F 9 0 R>>', unreadable, 'passed'],
        ['content that the page of one names and cannot read', '/XObject<</F 9 0 R>>', '/XObject<</F 9 0 R>>', unreadable, 'passed'],
        ['an LZW image that no page can show and the page of three would', '/Properties<</F 9 0 R>>', '', hiding, 'violation'],
      ])('reads a form without Resources as the pages that reach it do, with %s', (_, first, second, content, status) => {
        expect(statusOf(pages(first, second, content), 'X4-LZW')).toBe(status);
      });

      // The page of three components reaches the glyph through the font with Resources alone, which give the space one.
      it('reads a glyph description that fonts with and without Resources share as the pages with the latter do', () => {
        const [own = '', inherited = ''] = [`/Resources<<${spaces('DeviceGray')}>>`, ''].map(
          resources => `/Font<</F ${type3(resources).replace('7 0 R', '<</a 9 0 R>>')}>>`,
        );
        expect([statusOf(pages(inherited, own, `1 0 d0 ${hiding}`), 'X4-LZW'), statusOf(pages(own, inherited, `1 0 d0 ${hiding}`), 'X4-LZW')]).toStrictEqual([
          'passed',
          'violation',
        ]);
      });

      // Reading each form with the resources of every page would take more than the default maxProcessedBytes.
      it('checks thousands of pages that each paint a form of their own without Resources', () => {
        const count = 3000;
        const numbers = Array.from({ length: count }, (_, page) => 10 + 2 * page);
        const lastOf = (last: string): LoadedDocument =>
          loadDocument(
            buildPdf([
              {
                xref: 'classic',
                objects: [
                  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
                  {
                    number: 2,
                    body: `<</Type/Pages/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(count)}/MediaBox[0 0 9 9]>>`,
                  },
                  ...numbers.flatMap((number, page) => [
                    { number, body: `<</Type/Page/Parent 2 0 R/Resources<<${spaces('DeviceRGB')}/XObject<</F ${String(number + 1)} 0 R>>>>>>` },
                    { number: number + 1, body: streamBody(form, page === count - 1 ? last : 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcdefghijkl EI') },
                  ]),
                ],
                trailer: '/Root 1 0 R',
              },
            ]).bytes,
          );
        expect([statusOf(lastOf('0 0 1 1 re f'), 'X4-LZW'), statusOf(lastOf(hiding), 'X4-LZW')]).toStrictEqual(['passed', 'violation']);
      });
    });

    it.each<[string, string, 'not-checked' | 'passed']>([
      ['page content that decodes', streamBody('', '0 0 1 1 re f'), 'passed'],
      ['page content that does not decode', streamBody('/Filter/FlateDecode', 'garbage'), 'not-checked'],
    ])('checks inline images only when it can read %s', (_, content, status) => {
      const document = raw({ page: '/Resources<<>>/Contents 4 0 R', extra: [{ number: 4, body: content }] });
      expect([statusOf(document, 'X4-LZW'), statusOf(document, 'X4-EMBEDDED')]).toStrictEqual([status, 'passed']);
    });

    it.each<[string, string, 'not-checked' | 'passed']>([
      ['decodes', streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 0 1 1 re f'), 'passed'],
      ['does not decode', streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Filter/FlateDecode', 'garbage'), 'not-checked'],
    ])('checks inline images only when a form XObject %s', (_, form, status) => {
      const document = raw({ page: '/Resources<</XObject<</X1 5 0 R>>>>', extra: [{ number: 5, body: form }] });
      expect(statusOf(document, 'X4-LZW')).toBe(status);
    });

    // Object 9 has generation 0, so the annotation's AP entry cannot be read, and neither can the appearance streams that may hold inline images.
    it.each<[string, string, 'violation' | 'not-checked']>([
      ['alone', '', 'not-checked'],
      ['beside a stream with an LZW filter', '/X 6 0 R', 'violation'],
    ])('checks an annotation whose appearances name another generation of an object, %s', (_, other, status) => {
      const report = checkPdfX4(
        raw({
          page: `/Resources<<>>/Annots[4 0 R]${other}`,
          extra: [
            { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP 9 1 R>>' },
            { number: 6, body: streamBody('/Filter/LZWDecode', 'x') },
            { number: 9, body: '<<>>' },
          ],
        }),
      );
      const lzwFinding = report.findings.find(item => item.rule === 'X4-LZW');
      expect([lzwFinding?.status, lzwFinding?.detail.includes('content could not be parsed')]).toStrictEqual([status, status === 'not-checked']);
      expect(['X4-JS', 'X4-EMBEDDED', 'X4-EXTERNAL'].map(rule => report.findings.find(item => item.rule === rule)?.status)).toStrictEqual([
        'passed',
        'passed',
        'passed',
      ]);
    });

    // The rule reads forms and tiling patterns before appearances and glyph descriptions, and reports the first stream that decides it.
    it.each<[string, string, string, 'violation' | 'not-checked']>([
      ['a form that does not decode before an appearance with an LZW inline image', '/Filter/FlateDecode', 'garbage', 'not-checked'],
      ['a form with an LZW inline image before an appearance that does not decode', '', lzwImage, 'violation'],
    ])('checks %s', (_, formFilter, formContent, status) => {
      const appearance = status === 'violation' ? streamBody('/BBox[0 0 1 1]/Filter/FlateDecode', 'garbage') : streamBody('/BBox[0 0 1 1]', lzwImage);
      const document = raw({
        page: '/Resources<</XObject<</X1 5 0 R>>>>/Annots[4 0 R]',
        extra: [
          { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 6 0 R>>>>' },
          { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]${formFilter}`, formContent) },
          { number: 6, body: appearance },
        ],
      });
      expect(statusOf(document, 'X4-LZW')).toBe(status);
    });

    // Objects 6 and 7 are two content streams the rule reads after the page; one does not decode and the other holds an LZW inline image, so the status says which the rule read first.
    it.each<[string, string, ReadonlyArray<TestObject>, string, ReadonlyArray<'violation' | 'not-checked'>]>([
      ['two forms', '/Resources<</XObject<</X1 6 0 R/X2 7 0 R>>>>', [], '/Type/XObject/Subtype/Form', ['violation', 'not-checked']],
      [
        'the appearances of two annotations',
        '/Resources<<>>/Annots[4 0 R 5 0 R]',
        [
          { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 6 0 R>>>>' },
          { number: 5, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 7 0 R>>>>' },
        ],
        '',
        ['not-checked', 'violation'],
      ],
      [
        'the normal and down appearances of one annotation',
        '/Resources<<>>/Annots[4 0 R]',
        [{ number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 6 0 R/D 7 0 R>>>>' }],
        '',
        ['not-checked', 'violation'],
      ],
      [
        'two states of one appearance',
        '/Resources<<>>/Annots[4 0 R]',
        [{ number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AS/On/AP<</N<</On 6 0 R/Off 7 0 R>>>>>>' }],
        '',
        ['not-checked', 'violation'],
      ],
      [
        'an appearance and a Type 3 glyph description',
        '/Resources<</Font<</F1 5 0 R>>>>/Annots[4 0 R]',
        [
          { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 6 0 R>>>>' },
          {
            number: 5,
            body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 7 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]>>',
          },
        ],
        '',
        ['violation', 'not-checked'],
      ],
      [
        'a Type 3 glyph description and an appearance',
        '/Annots[4 0 R]/Resources<</Font<</F1 5 0 R>>>>',
        [
          { number: 4, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 7 0 R>>>>' },
          {
            number: 5,
            body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]>>',
          },
        ],
        '',
        ['violation', 'not-checked'],
      ],
    ])('reads %s in a fixed order', (_, page, extra, dictionary, expected) => {
      const broken = streamBody(`${dictionary}/BBox[0 0 1 1]/Filter/FlateDecode`, 'garbage');
      const lzwStream = streamBody(`${dictionary}/BBox[0 0 1 1]`, lzwImage);
      const statusWith = (six: string, seven: string) =>
        statusOf(
          raw({
            page,
            extra: [...extra, { number: 6, body: six }, { number: 7, body: seven }],
          }),
          'X4-LZW',
        );
      expect([statusWith(broken, lzwStream), statusWith(lzwStream, broken)]).toStrictEqual(expected);
    });

    // Object 10 is named twice, once as each kind of dictionary; only one of the two reaches stream 11, which holds the LZW inline image.
    it.each<[string, string, string, string]>([
      [
        'the appearances of one annotation and the appearance states of another',
        '<</N 12 0 R/On 11 0 R>>',
        '/Subtype/Square/AP 10 0 R',
        '/Subtype/Square/AP<</N 10 0 R>>',
      ],
      [
        'the appearances of an annotation and the glyphs of a Type 3 font',
        '<</N 12 0 R/On 11 0 R>>',
        '/Subtype/Square/AP 10 0 R',
        '/Subtype/Type3/CharProcs 10 0 R',
      ],
      ['the glyphs of a Type 3 font and the appearances of an annotation', '<</N 13 0 R>>', '/Subtype/Type3/CharProcs 10 0 R', '/Subtype/Square/AP 10 0 R'],
    ])('finds LZW in an inline image through a dictionary that is both %s', (_, shared, first, second) => {
      const statusWith = (order: string) =>
        statusOf(
          raw({
            page: `/Resources<<>>/Extra[${order}]`,
            extra: [
              { number: 10, body: shared },
              { number: 11, body: streamBody('', lzwImage) },
              { number: 12, body: streamBody('', 'q Q') },
              { number: 13, body: '<</On 11 0 R>>' },
              { number: 20, body: `<<${first}>>` },
              { number: 21, body: `<<${second}>>` },
            ],
          }),
          'X4-LZW',
        );
      expect([statusWith('20 0 R 21 0 R'), statusWith('21 0 R 20 0 R')]).toStrictEqual(['violation', 'violation']);
    });

    // Object 9 has generation 0, so a PatternType or Subtype naming generation 1 cannot be read, and the rule cannot tell whether the stream is a tiling pattern or the dictionary a Type 3 font.
    it.each<[string, string, TestObject, ReadonlyArray<string>]>([
      [
        'a stream whose PatternType',
        '/Resources<</Pattern<</P1 5 0 R>>>>',
        { number: 5, body: streamBody('/PatternType 9 1 R', 'x') },
        ['passed', 'passed', 'passed'],
      ],
      ['a font whose Subtype', '/Resources<</Font<</F1 5 0 R>>>>', { number: 5, body: '<</Type/Font/Subtype 9 1 R>>' }, ['passed', 'not-checked', 'passed']],
      [
        'an XObject stream whose Subtype',
        '/Resources<</XObject<</X1 5 0 R>>>>',
        { number: 5, body: streamBody('/Type/XObject/Subtype 9 1 R/BBox[0 0 1 1]', 'q Q') },
        ['passed', 'not-checked', 'passed'],
      ],
    ])('checks %s names another generation of an object', (_, page, object, others) => {
      const report = checkPdfX4(raw({ page, extra: [object, { number: 9, body: '<<>>' }] }));
      const lzwFinding = report.findings.find(item => item.rule === 'X4-LZW');
      expect([lzwFinding?.status, lzwFinding?.detail.includes('content could not be parsed')]).toStrictEqual(['not-checked', true]);
      expect(['X4-JS', 'X4-EMBEDDED', 'X4-EXTERNAL'].map(rule => report.findings.find(item => item.rule === rule)?.status)).toStrictEqual(others);
    });
  });

  it.each<PdfX4RuleId>(['X4-LZW', 'X4-EMBEDDED', 'X4-EXTERNAL', 'X4-JS'])('leaves %s not checked while a reachable object cannot be parsed', rule => {
    const readable = raw({ page: '/Resources<<>>/Extra 9 0 R', extra: [{ number: 9, body: '<</A 1>>' }] });
    const unreadable = raw({ page: '/Resources<<>>/Extra 9 0 R', extra: [{ number: 9, body: '<</A 1' }] });
    expect([statusOf(readable, rule), statusOf(unreadable, rule)]).toStrictEqual(['passed', 'not-checked']);
  });

  describe('embedded and external content', () => {
    it.each<[string, (document: LoadedDocument) => PdfDirectObject, 'violation' | 'passed']>([
      ['a plain stream', document => stream(document, Uint8Array.of(1), [['Type', pdfName('XObject')]]), 'passed'],
      ['an EmbeddedFile stream without a file specification', document => stream(document, Uint8Array.of(1), [['Type', pdfName('EmbeddedFile')]]), 'violation'],
      ['a file specification with EF', document => document.object(pdfDictionary(entries([['EF', pdfName('SomeData')]]))), 'violation'],
      [
        'an EmbeddedFiles name tree',
        document => pdfDictionary(entries([['EmbeddedFiles', document.object(pdfDictionary(entries([['Names', pdfArray([])]])))]])),
        'violation',
      ],
      [
        'a FileAttachment annotation',
        document =>
          document.object(
            pdfDictionary(
              entries([
                ['Type', pdfName('Annot')],
                ['Subtype', pdfName('FileAttachment')],
              ]),
            ),
          ),
        'violation',
      ],
      // ISO 32000-1:2008, 7.3.10: Subtype and Type may be indirect references to the name.
      ['a FileAttachment annotation whose Subtype is indirect', document => annotation(document, document.object(pdfName('FileAttachment'))), 'violation'],
      ['a Text annotation whose Subtype is indirect', document => annotation(document, document.object(pdfName('Text'))), 'passed'],
      [
        'a stream whose Type EmbeddedFile is indirect',
        document => stream(document, Uint8Array.of(1), [['Type', document.object(pdfName('EmbeddedFile'))]]),
        'violation',
      ],
      ['a stream whose Type XObject is indirect', document => stream(document, Uint8Array.of(1), [['Type', document.object(pdfName('XObject'))]]), 'passed'],
    ])('checks a catalog that references %s', (_, value, status) => {
      const document = raw();
      setCatalogEntry(document, 'Extra', value(document));
      expect(statusOf(document, 'X4-EMBEDDED')).toBe(status);
    });

    it.each<[string, TestObject, LoadOptions, 'passed' | 'not-checked']>([
      ['an annotation whose Subtype', { number: 4, body: '<</Type/Annot/Subtype 9 1 R>>' }, {}, 'not-checked'],
      ['a stream whose Type', { number: 4, body: streamBody('/Type 9 1 R', 'x') }, {}, 'not-checked'],
      [
        'an annotation whose Subtype, loaded to read it as null,',
        { number: 4, body: '<</Type/Annot/Subtype 9 1 R>>' },
        { generationMismatch: 'null' },
        'passed',
      ],
    ])('checks a catalog that references %s names another generation of an object', (_, object, options, status) => {
      const report = checkPdfX4(raw({ catalog: '/Extra 4 0 R', extra: [object, { number: 9, body: '/FileAttachment' }] }, options));
      expect(report.findings.map(item => item.rule)).toStrictEqual(pdfX4Rules.map(rule => rule.id));
      expect(report.findings.find(item => item.rule === 'X4-EMBEDDED')?.status).toBe(status);
    });

    it.each<[string, ReadonlyArray<TestObject>]>([
      ['a direct Type EmbeddedFile', [{ number: 5, body: '<</Type/EmbeddedFile/Subtype 9 1 R>>' }]],
      [
        'an indirect Type EmbeddedFile',
        [
          { number: 5, body: '<</Type 7 0 R/Subtype 9 1 R>>' },
          { number: 7, body: '/EmbeddedFile' },
        ],
      ],
      ['a direct Subtype FileAttachment', [{ number: 5, body: '<</Type 9 1 R/Subtype/FileAttachment>>' }]],
    ])('finds %s beside an entry that names another generation of an object', (_, objects) => {
      const report = checkPdfX4(raw({ catalog: '/X 5 0 R', extra: [...objects, { number: 9, body: '/x' }] }));
      expect(report.findings.map(item => item.rule)).toStrictEqual(pdfX4Rules.map(rule => rule.id));
      expect(report.findings.find(item => item.rule === 'X4-EMBEDDED')?.status).toBe('violation');
    });

    it.each<[string, (document: LoadedDocument) => PdfDirectObject, 'violation' | 'passed']>([
      ['a stream with Ref', document => stream(document, Uint8Array.of(1), [['Ref', pdfDictionary()]]), 'violation'],
      ['a stream with Alternates', document => stream(document, Uint8Array.of(1), [['Alternates', pdfArray([])]]), 'violation'],
      ['a stream with OPI', document => stream(document, Uint8Array.of(1), [['OPI', pdfDictionary()]]), 'violation'],
      ['a dictionary with OPI', document => document.object(pdfDictionary(entries([['OPI', pdfDictionary()]]))), 'passed'],
      ['a stream whose data is in another file', document => stream(document, new Uint8Array(), [['F', pdfLiteralString('x.bin')]]), 'violation'],
      ['a dictionary with an F entry', document => document.object(pdfDictionary(entries([['F', pdfLiteralString('x.bin')]]))), 'passed'],
    ])('checks a catalog that references %s', (_, value, status) => {
      // ISO 32000-1:2008, 8.10.4, 8.9.5.4 and 14.11.7: reference XObjects, alternate images and OPI entries belong to XObject streams; 7.3.8.2, Table 5: F names the file that holds a stream's data.
      const document = raw();
      setCatalogEntry(document, 'Extra', value(document));
      expect(statusOf(document, 'X4-EXTERNAL')).toBe(status);
    });
  });

  describe('properties', () => {
    it('reports the same statuses after a save and reload', async () => {
      await fc.assert(
        fc.property(
          fc.record({
            trapped: fc.constantFrom('', '/Trapped/True', '/Trapped/False', '/Trapped(True)'),
            boxes: fc.constantFrom('', '/TrimBox[0 0 100 100]', '/ArtBox[10 10 90 90]', '/TrimBox[0 0 100 101]', '/TrimBox[0 0 100 100]/ArtBox[0 0 100 100]'),
            lzw: fc.boolean(),
            fields: fc.constantFrom('', '/AcroForm<<>>', '/AcroForm<</Fields[]>>', '/AcroForm<</Fields[5 0 R]>>'),
            prepare: fc.boolean(),
          }),
          ({ trapped, boxes, lzw, fields, prepare }) => {
            const document = raw({
              page: `${boxes}/Resources<<>>${lzw ? '/Extra 6 0 R' : ''}`,
              catalog: fields,
              trailer: '/Info 4 0 R',
              extra: [
                { number: 4, body: `<<${trapped}>>` },
                { number: 5, body: '<</FT/Tx/T(a)>>' },
                { number: 6, body: streamBody('/Filter/LZWDecode', 'x') },
              ],
            });
            if (prepare) {
              writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
              writePdfX4Metadata(document, { metadataDate: date, trapped: 'True' });
            }
            expect(statuses(loadDocument(document.save().toBytes()))).toStrictEqual(statuses(document));
          },
        ),
      );
    });
  });
});

const MEBIBYTE = 1024 * 1024;
const budgetPdf = (objects: ReadonlyArray<TestObject>, options: LoadOptions): LoadedDocument =>
  loadDocument(
    buildPdf([{ xref: 'classic', objects: [{ number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' }, ...objects], trailer: '/Root 1 0 R' }]).bytes,
    options,
  );

describe('the processed-bytes budget of the checker', () => {
  it('reads no object that nothing references', () => {
    const [short, long] = ['0', `[${'0 '.repeat(1000)}]`].map(unreferenced => {
      const document = raw({ extra: [{ number: 4, body: unreferenced }] });
      const budget = createBudget([document]);
      budget.run(() => checkPdfX4(document));
      return budget.processedBytes.spent;
    });
    expect(long).toBe(short);
  });

  // The form is read only to look for inline images, after every rule before X4-LZW, and the rules after it find every object they read in the parsed-object cache.
  it('refuses the check when decoding a form for the LZW rule exhausts the budget', () => {
    const document = budgetPdf(
      [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Extra 4 0 R>>' },
        {
          number: 4,
          body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Filter/FlateDecode', latin1Text(deflateZlib(new Uint8Array(MEBIBYTE).fill(0x20)))),
        },
      ],
      { maxProcessedBytes: 256 * 1024 },
    );
    expect(() => checkPdfX4(document)).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  });

  // With the cache off, each reader parses identifier object 6 and its mebibyte-long comment again: the reachability walk and X4-OI-ENTRIES parse it twice, so a budget between two and three parses runs out at the third, inside the profile rule.
  // Unreadable object 9 makes the rules that walk every reachable object return before the walk, and without pages nothing after the profile rule is charged.
  it('refuses the check when reading the output condition for the profile rule exhausts the budget', () => {
    const document = budgetPdf(
      [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OutputIntents[5 0 R]/Broken 9 0 R>>' },
        { number: 5, body: '<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier 6 0 R/Info(x)/DestOutputProfile 7 0 R>>' },
        { number: 6, body: `%${'x'.repeat(MEBIBYTE)}\n(Custom)` },
        { number: 7, body: streamBody('/N 4', latin1Text(profile)) },
        { number: 9, body: '<<' },
      ],
      { maxProcessedBytes: 2.75 * MEBIBYTE, parsedObjectCacheBytes: 0 },
    );
    expect(() => checkPdfX4(document)).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  });
});
