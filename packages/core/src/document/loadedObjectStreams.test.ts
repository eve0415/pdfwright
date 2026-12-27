import type { TestObject, TestSection } from '../testing/pdfBuilder.ts';
import type { LoadedDocument, SaveOptions } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { compareDocuments } from '../compare/compareDocuments.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { placePage } from '../place/placePage.ts';
import { comparison } from '../testing/byteComparison.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { COMPRESSED, IN_FILE } from '../xref/objectIndex.ts';

import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { entry, keys, objectText, pageContent, reload } from './testing/inspectSaved.ts';

const generate = { objectStreams: 'generate' } as const;
const full = { mode: 'full', ...generate } as const;
const preserve = { mode: 'full', objectStreams: 'preserve' } as const;
const root = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };
const pages = { number: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count +01 >>' };
const page = { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 80 60]/Resources<</Font<</F1 6 0 R>>>>/Contents 4 0 R>>' };
const content = { number: 4, body: streamBody('', 'BT /F1 12 Tf 10 25 Td (Hi) Tj ET') };
const info = { number: 5, body: '<</Title(Press proof)/Author(Ada)>>' };
const font = { number: 6, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' };
const objects = [root, pages, page, content, info, font];
const trailer = '/Root 1 0 R/Info 5 0 R';
const classic = (extras: ReadonlyArray<TestObject> = []): TestSection => ({ xref: 'classic', objects: [...objects, ...extras], trailer });
const pdf14 = { header: '%PDF-1.4' };

const linearized = (offset: number) => ({
  ...classic(),
  objects: [
    { number: 7, body: `<</Linearized 1/L 999/H[${String(offset).padStart(10, '0')} 20]>>` },
    ...objects,
    { number: 8, body: streamBody('/S 0', 'hints') },
    { number: 10, generation: 3, body: '(third generation)' },
    { number: 11, body: '(delete me)' },
  ],
  free: [{ number: 9, generation: 2 }],
});

const sparseSource = (padding: number) =>
  loadDocument(
    buildPdf(
      [
        classic(),
        {
          xref: 'classic',
          objects: [{ number: 260, body: streamBody('', 'x'.repeat(padding)) }],
          trailer,
        },
      ],
      pdf14,
    ).bytes,
    { parsedObjectCacheBytes: 0 },
  );

const topLevel = (bytes: Uint8Array): Array<number> => [...latin1Text(bytes).matchAll(/^(\d+) \d+ obj$/gmu)].map(match => Number(match[1]));

const members = (document: LoadedDocument, number: number): string => {
  const stream = document.get(pdfReference(number, 0));
  if (stream.kind !== 'stream') {
    throw new Error(`object ${String(number)} is not an object stream`);
  }
  return latin1Text(inflateZlib(contiguousStreamBytes(stream.data)).data);
};

const expectSamePages = (actual: LoadedDocument, expected: LoadedDocument): void => {
  expect(actual.structure.status).toBe('intact');
  expect(pageContent(actual, 0)).toBe(pageContent(expected, 0));
  // A save that writes object streams raises the version of a file older than PDF 1.5 (ISO 32000-1:2008, 7.5.7), and nothing else differs.
  const [a, b] = [actual.structure.headerVersion, expected.structure.headerVersion].map(text => ({ kind: 'version', text }));
  expect(compareDocuments(actual, expected).differences).toStrictEqual(a?.text === b?.text ? [] : [{ kind: 'document-attribute', path: ['Version'], a, b }]);
  expect(extractText(actual, 0)).toStrictEqual(extractText(expected, 0));
  expect(readMetadata(actual, { scope: 'catalog' })).toStrictEqual(readMetadata(expected, { scope: 'catalog' }));
};

const signedSource = (flags: string): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        ...classic(),
        objects: [
          { ...root, body: `<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[7 0 R]${flags}>>>>` },
          ...objects.slice(1),
          { number: 7, body: '<</FT/Sig/V<</Type/Sig/ByteRange[0 70 74 10]/Contents<0000>>>>>' },
        ],
      },
    ]).bytes,
  );

const meteredRewrite = (count: number, layout: 'sparse' | 'dense', parsedObjectCacheBytes: number | undefined) => {
  const stride = layout === 'sparse' ? 256 : 1;
  const membersPerStream = 12;
  const firstMember = (stream: number): number => 7 + stream * membersPerStream * stride;
  const objectStreams = Array.from({ length: count / membersPerStream }, (_, stream) => ({
    number: firstMember(count / membersPerStream) + stream,
    members: Array.from({ length: membersPerStream }, (_, index) => ({
      number: firstMember(stream) + index * stride,
      body: layout === 'sparse' ? `<</Tag(${String(stream)}/${String(index)})/Values[1 2 3]>>` : index % 2 === 0 ? 'null' : '1 0 R',
    })),
    encoding: 'flate' as const,
  }));
  const { bytes } = buildPdf([{ xref: 'stream', objects, objectStreams, trailer }]);
  return (options: typeof full | typeof preserve) => {
    const document = loadDocument(bytes, parsedObjectCacheBytes === undefined ? {} : { parsedObjectCacheBytes });
    for (const [stream] of objectStreams.entries()) {
      document.set(pdfReference(firstMember(stream), 0), pdfInteger(stream));
    }
    return withOperation([document], { maxProcessedBytes: 2_000_000, maxImageBytes: 1 }, () => {
      const saved = document.save(options);
      return { saved, charge: currentMeter().used };
    });
  };
};

const documentValues = (document: LoadedDocument) => {
  const index = internalsOf(document)?.objects.store.index;
  if (index === undefined) {
    throw new Error('the loaded document has no object index');
  }
  return [...index.inUse()].flatMap(number => {
    const entry = index.get(number);
    const reference = pdfReference(number, entry.type === COMPRESSED ? 0 : entry.generation);
    const value = document.get(reference);
    const type = value.kind === 'stream' ? value.dictionary.get(pdfName('Type').bytes) : undefined;
    return type?.kind === 'name' && ['ObjStm', 'XRef'].includes(latin1Text(type.bytes)) ? [] : [[reference, value]];
  });
};

describe('object streams in loaded saves', () => {
  it.each([
    [24, undefined],
    [72, undefined],
    [24, 0],
    [72, 0],
  ] as const)(
    'charges the objects of a sparse rewrite of %i members once and its cross-reference rows for both layouts when packing falls back (cache %s)',
    (count, cache) => {
      const save = meteredRewrite(count, 'sparse', cache);
      const ordinary = save(preserve);
      const fallback = save(full);
      expect(fallback.saved.warnings.map(warning => warning.code)).toStrictEqual(['object-streams-skipped']);
      expect(fallback.saved.toBytes()).toStrictEqual(ordinary.saved.toBytes());
      // The members are 256 numbers apart, and each of the 255 between two costs 32 in the rows of the packed layout, which are generated before its length is known.
      expect(fallback.charge).toBe(ordinary.charge + count * 255 * 32);
    },
  );

  it.each([
    [72, 63_755],
    [144, 121_433],
    [216, 179_189],
  ])('keeps the rewrite charge for %i unpackable members after cache eviction', (count, charge) => {
    const save = meteredRewrite(count, 'dense', 0);
    const ordinary = save(preserve);
    const packed = save(full);
    expect(packed.saved.warnings).toStrictEqual([]);
    const loaded = reload(packed.saved);
    const index = internalsOf(loaded)?.objects.store.index;
    expect([index?.get(7).type, index?.get(8).type]).toStrictEqual([COMPRESSED, IN_FILE]);
    expect(loaded.structure.lastSectionKind).toBe('stream');
    expect(documentValues(loaded)).toStrictEqual(documentValues(reload(ordinary.saved)));
    expect(packed.charge).toBe(charge);
  });

  it('reloads all the objects of a loaded page placement after packing', () => {
    const source = loadDocument(buildPdf([classic()]).bytes);
    const target = loadDocument(buildPdf([classic([{ number: 7, body: '(target)' }])]).bytes);
    const form = placePage(target, source, 0);
    target.page(0).appendContent(writer => {
      writer.form(form, [0.5, 0, 0, 0.5, 10, 10]);
    });
    const saved = reload(target.save(full));
    const expected = reload(target.save(preserve));
    expect(documentValues(saved)).toStrictEqual(documentValues(expected));
    expect(internalsOf(saved)?.objects.store.index.get(3).type).toBe(COMPRESSED);
  });

  it.each([
    ['classic', [classic()], 7, [1, 4, 5, 7, 8], '1.5'],
    ['cross-reference stream', [{ ...classic(), xref: 'stream' }], 8, [1, 4, 5, 8, 9], '1.7'],
    ['hybrid', [classic(), { xref: 'hybrid', objects: [], objectStreams: [{ number: 7, members: [page] }], trailer }], 9, [1, 4, 5, 7, 9, 10], '1.7'],
    [
      'incremental sections',
      [classic(), { xref: 'classic', objects: [{ number: 5, body: '<</Title(Revised proof)/Author(Ada)>>' }], trailer }],
      7,
      [1, 4, 5, 7, 8],
      '1.5',
    ],
  ] as const)('rewrites the %s source with the same objects, page content, text and metadata', (name, sections, first, numbers, version) => {
    const source = loadDocument(buildPdf(sections, version === '1.5' ? pdf14 : {}).bytes);
    const saved = source.save(full);
    const loaded = reload(saved);
    expect([saved.mode, loaded.structure.headerVersion, loaded.structure.lastSectionKind, topLevel(saved.toBytes())]).toStrictEqual([
      'full',
      version,
      'stream',
      numbers,
    ]);
    expect(keys({ kind: 'dictionary', entries: loaded.structure.trailer }).toSorted()).toStrictEqual([
      'DecodeParms',
      'Filter',
      'Info',
      'Length',
      'Root',
      'Size',
      'Type',
      'W',
    ]);
    expect(objectText(entry(loaded, loaded.get(pdfReference(first + 1, 0)), 'DecodeParms'))).toBe('<</Predictor 12/Columns 5>>');
    expect(entry(loaded, loaded.get(pdfReference(first, 0)), 'N')).toStrictEqual(pdfInteger(name === 'hybrid' ? 2 : 3));
    expect(members(loaded, first)).toContain(pages.body);
    expect(saved.warnings.map(warning => warning.code)).toStrictEqual(version === '1.5' ? ['version-raised'] : []);
    expectSamePages(loaded, source);
    expect(objects.map(({ number }) => loaded.get(pdfReference(number, 0)))).toStrictEqual(objects.map(({ number }) => source.get(pdfReference(number, 0))));
  });

  it('keeps an untouched stream and packs the unedited and edited members of a touched stream into a new stream', () => {
    const source = buildPdf([
      {
        xref: 'stream',
        objects: [root, pages, content, info],
        objectStreams: [
          { number: 7, members: [page, font], encoding: 'flate' },
          {
            number: 8,
            members: [
              { number: 9, body: '[ +01 2.000 ]' },
              { number: 10, body: '(old)' },
            ],
            encoding: 'flate',
          },
        ],
        trailer,
      },
    ]);
    const spent = (options: typeof full | typeof preserve) => {
      const document = loadDocument(source.bytes, { parsedObjectCacheBytes: 0 });
      document.set(pdfReference(10, 0), pdfName('Revised'));
      return withOperation([document], { maxProcessedBytes: 2_000_000, maxImageBytes: 1 }, () => {
        const saved = document.save(options);
        return { saved, bytes: currentMeter().used };
      });
    };
    const ordinary = spent(preserve);
    const packed = spent(full);
    const loaded = reload(packed.saved);
    expect(topLevel(packed.saved.toBytes())).toStrictEqual([1, 4, 5, 7, 12, 13]);
    expect(loaded.get(pdfReference(7, 0))).toStrictEqual(loadDocument(source.bytes).get(pdfReference(7, 0)));
    expect(members(loaded, 12).split('\n').slice(1)).toStrictEqual([pages.body, '[ +01 2.000 ]', '/Revised']);
    expect(loaded.get(pdfReference(8, 0))).toStrictEqual({ kind: 'null' });
    expectSamePages(loaded, reload(ordinary.saved));
    expect(packed.bytes).toBeLessThanOrEqual(ordinary.bytes);
  });

  it('drops linearization and the hint stream and preserves free entries and object generations', () => {
    const draft = buildPdf([linearized(0)], pdf14);
    const source = loadDocument(buildPdf([linearized(draft.offsets.get(8) ?? 0)], pdf14).bytes);
    source.delete(pdfReference(11, 0));
    const saved = source.save(full);
    const loaded = reload(saved);
    const index = internalsOf(loaded)?.objects.store.index;
    expect([source.structure.linearized, loaded.structure.linearized, saved.warnings.map(warning => warning.code), topLevel(saved.toBytes())]).toStrictEqual([
      true,
      false,
      ['linearization-removed', 'version-raised'],
      [1, 4, 5, 10, 12, 13],
    ]);
    expect([index?.get(9).generation, index?.get(11).generation, loaded.get(pdfReference(10, 3))]).toStrictEqual([2, 1, source.get(pdfReference(10, 3))]);
    expectSamePages(loaded, source);
  });

  it('keeps indirect Length targets, bare references, nulls, invalid tokens and large or deeply nested values top-level', () => {
    const extras = [
      { number: 7, body: '<< /Length 8 0 R >>\nstream\nbytes\nendstream' },
      { number: 8, body: '5' },
      { number: 9, body: '2 0 R' },
      { number: 10, body: 'null' },
      { number: 11, body: '[unexpectedToken]' },
      { number: 12, body: `${'['.repeat(101)}42${']'.repeat(101)}` },
      { number: 13, body: `(${'a'.repeat(65_535)})` },
    ];
    const document = loadDocument(buildPdf([classic(extras)], pdf14).bytes);
    const saved = document.save(full);
    const loaded = reload(saved);
    expect(topLevel(saved.toBytes())).toStrictEqual([1, 4, 5, 7, 8, 9, 10, 12, 13, 11, 14, 15]);
    expect(extras.map(({ number }) => loaded.get(pdfReference(number, 0)))).toStrictEqual(extras.map(({ number }) => document.get(pdfReference(number, 0))));
    expectSamePages(loaded, document);
  });

  it('packs a 65,536-byte source value and leaves a 65,537-byte value top-level', () => {
    const values = [
      { number: 7, body: `(${'a'.repeat(65_534)})` },
      { number: 8, body: `(${'b'.repeat(65_535)})` },
    ];
    const document = loadDocument(buildPdf([classic(values)], pdf14).bytes);
    const loaded = reload(document.save(full));
    const index = internalsOf(loaded)?.objects.store.index;
    expect(values.map(({ number }) => index?.get(number).type)).toStrictEqual([COMPRESSED, IN_FILE]);
    expect(values.map(({ number }) => loaded.get(pdfReference(number, 0)))).toStrictEqual(values.map(({ number }) => document.get(pdfReference(number, 0))));
  });

  it('packs edited values and font dictionaries while preserving replaced and appended content', () => {
    const document = loadDocument(buildPdf([classic()], pdf14).bytes);
    document.set(pdfReference(5, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('Title').bytes, pdfLiteralString('Edited proof')]])));
    const added = document.object(pdfInteger(271));
    document.replaceStreamData(pdfReference(4, 0), latin1Bytes('BT /F1 11 Tf 12 20 Td (Bye) Tj ET'), { filter: 'FlateDecode' });
    const embedded = embedFont(
      document,
      parseOpenTypeFont(
        syntheticTrueType({
          name: 'Proof',
          glyphs: [{ advance: 500 }, { advance: 600, box: [30, 0, 480, 620] }],
          characters: [[65, 1]],
        }),
      ),
    );
    document.page(0).appendContent(writer => {
      writer.text(text => {
        text.font(embedded, 10);
        text.matrix(1, 0, 0, 1, 10, 40);
        text.show('AA');
      });
    });
    const expected = reload(document.save(preserve));
    const saved = document.save(full);
    const loaded = reload(saved);
    expectSamePages(loaded, expected);
    expect(
      extractText(loaded, 0)
        .glyphs.map(glyph => glyph.text)
        .join(''),
    ).toBe('ByeAA');
    expect(loaded.get(added)).toStrictEqual(pdfInteger(271));
    expect(topLevel(saved.toBytes())).not.toContain(added.objectNumber);
    expect(latin1Text(saved.toBytes())).not.toContain('/Subtype/Type0');
  });

  it('keeps a CMYK conversion streamed and writes both image data and its indirect Length at each read', async () => {
    const source = buildPdf(
      [
        {
          ...classic(),
          objects: [
            root,
            pages,
            { ...page, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 80 60]/Resources<</XObject<</Im 7 0 R>>>>/Contents 4 0 R>>' },
            { ...content, body: streamBody('', 'q 40 0 0 30 10 20 cm /Im Do Q') },
            info,
            { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', '\u00FF\0\0\0\0\u00FF') },
          ],
        },
      ],
      pdf14,
    );
    const document = loadDocument(source.bytes);
    convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
    const expected = reload(document.save(preserve));
    const packed = document.save(generate);
    const chunks: Array<Uint8Array> = [];
    for await (const chunk of packed.toStream()) {
      chunks.push(chunk);
    }
    const loaded = loadDocument(chunks);
    const image = loaded.get(pdfReference(7, 0));
    const length = image.kind === 'stream' ? image.dictionary.get(pdfName('Length').bytes) : undefined;
    if (length?.kind !== 'reference') {
      throw new Error('the produced image has no indirect Length');
    }
    expect([packed.kind, loaded.structure.lastSectionKind, topLevel(packed.toBytes()).includes(length.objectNumber)]).toStrictEqual([
      'streamed',
      'stream',
      true,
    ]);
    expect(chunks).toStrictEqual(packed.chunks);
    expect(loaded.decodeStream(pdfReference(7, 0))).toStrictEqual(expected.decodeStream(pdfReference(7, 0)));
    expectSamePages(loaded, expected);
  });

  it('keeps non-packed stream data as source views and spends the same parsing budget on a source without touched object streams', () => {
    const source = buildPdf(
      [
        {
          ...classic(),
          objects: [
            { ...root, body: '<</Type/Catalog/Pages 2 0 R/Version/1.7>>' },
            ...objects.slice(1),
            { number: 7, body: streamBody('', 'x'.repeat(16_384)) },
          ],
        },
      ],
      pdf14,
    ).bytes;
    const save = (options: typeof full | typeof preserve) => {
      const document = loadDocument(source, { parsedObjectCacheBytes: 0 });
      return withOperation([document], { maxProcessedBytes: 2_000_000, maxImageBytes: 1 }, () => {
        const saved = document.save(options);
        return { saved, bytes: currentMeter().used };
      });
    };
    const ordinary = save(preserve);
    const packed = save(full);
    const loaded = reload(packed.saved);
    expect([loaded.structure.headerVersion, loaded.catalog().get(pdfName('Version').bytes), packed.bytes]).toStrictEqual([
      '1.5',
      pdfName('1.7'),
      ordinary.bytes,
    ]);
    const data = loaded.encodedStream(pdfReference(7, 0)).data;
    expect(isUint8Array(data) && data.buffer).toBe(source.buffer);
    expect(latin1Text(contiguousStreamBytes(data))).toBe('x'.repeat(16_384));
  });

  it('refuses an unsupported object stream mode', () => {
    const document = loadDocument(buildPdf([classic()], pdf14).bytes);
    const options: SaveOptions = {};
    Object.defineProperty(options, 'objectStreams', { value: 'pack' });
    const save = () => document.save(options);
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'invalid-object-stream-mode' }));
  });

  it.each([undefined, 'preserve', 'generate', 'unsupported'])('refuses an unknown save mode with objectStreams %s', objectStreams => {
    const document = loadDocument(buildPdf([classic()], pdf14).bytes);
    const options: SaveOptions = {};
    if (objectStreams !== undefined) {
      Object.defineProperty(options, 'objectStreams', { value: objectStreams });
    }
    Object.defineProperty(options, 'mode', { value: 'bogus' });
    const save = () => document.save(options);
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'invalid-save-options' }));
  });

  it('forces a full rewrite in auto mode and refuses an incremental update', () => {
    const document = loadDocument(buildPdf([classic()], pdf14).bytes);
    expect(document.save(generate).toBytes()).toStrictEqual(document.save(full).toBytes());
    expect(document.save(generate).mode).toBe('full');
    const save = () => document.save({ ...generate, mode: 'incremental' });
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'object-streams-incremental' }));
  });

  it.each(['', '/SigFlags 3'])('refuses automatic packing when signatures are present (flags %s)', flags => {
    const document = signedSource(flags);
    expect(document.save().mode).toBe('incremental');
    for (const options of [generate, { ...generate, mode: 'auto' } as const]) {
      const save = () => document.save(options);
      expect(save).toThrow(InvalidArgumentError);
      expect(save).toThrow(expect.objectContaining({ reason: 'signed-document' }));
    }
    const saved = document.save({ ...generate, invalidateSignatures: true });
    expect(reload(saved).structure.lastSectionKind).toBe('stream');
    expectSamePages(reload(saved), document);
  });

  it.each([generate, { ...generate, mode: 'auto' } as const])('refuses automatic packing after adding a signature with %j', options => {
    const document = loadDocument(buildPdf([classic()], pdf14).bytes);
    expect(document.save(options).mode).toBe('full');
    const reference = document.object(signedSource('').get(pdfReference(7, 0)));
    const form = pdfDictionary(new PdfDictionaryEntries([[pdfName('Fields').bytes, pdfArray([reference])]]));
    const catalog = document.catalog();
    catalog.set(pdfName('AcroForm').bytes, form);
    document.set(pdfReference(1, 0), pdfDictionary(catalog));
    const save = () => document.save(options);
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'signed-document' }));
  });

  it('packs an explicit full rewrite of a signed source under the ordinary signature policy', () => {
    const document = signedSource('/SigFlags 3');
    const ordinary = document.save({ mode: 'full' });
    const packed = document.save(full);
    const loaded = reload(packed);
    expect([packed.mode, packed.warnings, internalsOf(loaded)?.objects.store.index.get(3).type]).toStrictEqual(['full', ordinary.warnings, COMPRESSED]);
    expect(documentValues(loaded)).toStrictEqual(documentValues(reload(ordinary)));
  });

  it.each([
    [
      'catalog entry',
      (document: LoadedDocument) => {
        const catalog = document.catalog();
        catalog.delete(pdfName('AcroForm').bytes);
        document.set(pdfReference(1, 0), pdfDictionary(catalog));
      },
    ],
    [
      'field value',
      (document: LoadedDocument) => {
        document.set(pdfReference(7, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('FT').bytes, pdfName('Sig')]])));
      },
    ],
  ] as const)('packs automatically after an edit clears the signature %s', (_, remove) => {
    const document = signedSource('');
    remove(document);
    const saved = document.save(generate);
    const loaded = reload(saved);
    expect([saved.mode, internalsOf(loaded)?.objects.store.index.get(3).type]).toStrictEqual(['full', COMPRESSED]);
    expect(documentValues(loaded)).toStrictEqual(documentValues(reload(document.save())));
  });

  it('reads a full 100-member stream at the member limit and refuses it one below', () => {
    const extra = Array.from({ length: 98 }, (_, index) => ({ number: index + 7, body: String(index + 170) }));
    const document = loadDocument(buildPdf([classic(extra)], pdf14).bytes);
    const saved = document.save(full);
    const loaded = loadDocument(saved.chunks, { maxObjectStreamMembers: 100 });
    expect([105, 106].map(number => entry(loaded, loaded.get(pdfReference(number, 0)), 'N'))).toStrictEqual([pdfInteger(100), pdfInteger(1)]);
    expect(extra.map(({ number }) => loaded.get(pdfReference(number, 0)))).toStrictEqual(extra.map(({ body }) => pdfInteger(Number(body))));
    const save = () => loadDocument(saved.chunks, { maxObjectStreamMembers: 99 });
    expect(save).toThrow(ResourceLimitError);
    expect(save).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
  });

  it('falls back one object number above the reader cutoff, and packs at and one below it', () => {
    const fallback = sparseSource(37);
    const saved = fallback.save(generate);
    expect(saved.toBytes()).toStrictEqual(fallback.save(preserve).toBytes());
    expect(saved.warnings.map(warning => [warning.code, warning.objectNumber, warning.detail.includes('cutoff of 261')])).toStrictEqual([
      ['object-streams-skipped', 262, true],
    ]);
    for (const padding of [40, 43]) {
      const document = sparseSource(padding);
      const packed = document.save(full);
      expect(topLevel(packed.toBytes())).toStrictEqual([1, 4, 5, 260, 261, 262]);
      expect(Math.floor(packed.byteLength / 3) - 262).toBe((padding - 40) / 3);
      expectSamePages(reload(packed), document);
    }
  });

  it('writes identical bytes on repeat saves of one document and settles after linking unused rows on reload', () => {
    for (const gap of [false, true]) {
      const document = loadDocument(
        buildPdf([classic(), ...(gap ? ([{ xref: 'classic', objects: [{ number: 11, body: '(high)' }], trailer }] as const) : [])], pdf14).bytes,
      );
      const first = document.save(full);
      const second = reload(first).save(full);
      const third = reload(second).save(full);
      expect(topLevel(first.toBytes())).toStrictEqual(gap ? [1, 4, 5, 12, 13] : [1, 4, 5, 7, 8]);
      expect(document.save(full).toBytes()).toStrictEqual(first.toBytes());
      expect(second.toBytes()).toStrictEqual(third.toBytes());
      expect(comparison(second.toBytes(), first.toBytes())[1] === -1).toBe(!gap);
    }
  });
});
