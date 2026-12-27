import type { TestObject } from '../testing/pdfBuilder.ts';
import type { DocumentMetadata, MetadataScope } from './readMetadata.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries, pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { walkedPackets } from '../testing/walkedPackets.ts';

import { readMetadata } from './readMetadata.ts';

const NAMESPACES =
  'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/"';

const packet = (body: string): string =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF ${NAMESPACES}><rdf:Description rdf:about="">${body}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

// The packet as UTF-16BE with a byte-order mark, one latin1 character per byte; the packet text is ASCII.
const utf16 = (text: string): string => `\u00FE\u00FF${Array.from(text, character => `\u0000${character}`).join('')}`;

const PRODUCER = packet('<pdf:Producer>P</pdf:Producer><xmp:MetadataDate>2024-01-01T00:00:00Z</xmp:MetadataDate>');

const read = (catalog: string, objects: ReadonlyArray<TestObject>, trailer: string, header = '1.7'): DocumentMetadata =>
  readMetadata(
    loadDocument(
      buildPdf(
        [
          {
            xref: 'classic',
            objects: [
              { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</XObject<</Im0 6 0 R>>/Properties<</MC0<</Metadata 8 0 R>>>>>>>>' },
              ...objects,
            ],
            trailer: `/Root 1 0 R${trailer}`,
          },
        ],
        { header: `%PDF-${header}` },
      ).bytes,
    ),
  );

const IMAGE = { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray/Metadata 7 0 R', 'x') };
const COMPONENTS: ReadonlyArray<TestObject> = [
  IMAGE,
  { number: 7, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
  { number: 8, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
];

const infoKeys = (metadata: DocumentMetadata): ReadonlyArray<string> => [...(metadata.info?.values.keys() ?? [])];

const unreadable = (metadata: DocumentMetadata): string | undefined =>
  metadata.xmp !== undefined && 'unreadable' in metadata.xmp ? metadata.xmp.unreadable : undefined;

const codes = (metadata: DocumentMetadata): ReadonlyArray<string> => metadata.findings.map(finding => finding.code);

describe('reading document metadata', () => {
  // ISO 32000-1:2008, Table 315: a metadata stream has Type Metadata and Subtype XML, so an unreachable font or a non-stream dictionary with Subtype XML is not one.
  it('finds an orphan XML metadata stream without a Type entry', () => {
    const metadata = read(
      '',
      [
        { number: 9, body: streamBody('/Subtype/XML', packet('')) },
        { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 11, body: '<</Subtype/XML>>' },
      ],
      '',
    );
    expect(walkedPackets(metadata).orphans).toStrictEqual([pdfReference(9, 0)]);
    expect(codes(metadata).filter(code => code === 'orphan-metadata')).toStrictEqual(['orphan-metadata']);
  });

  it('finds an orphan metadata stream that exists only as an edit', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const added = document.object({
      kind: 'stream',
      dictionary: new PdfDictionaryEntries([
        [pdfName('Type').bytes, pdfName('Metadata')],
        [pdfName('Subtype').bytes, pdfName('XML')],
      ]),
      data: new TextEncoder().encode(packet('')),
    });
    expect(walkedPackets(readMetadata(document)).orphans).toStrictEqual([added]);
  });

  it('lists the components of one owner by reference number', () => {
    const metadata = read(
      '',
      [
        { number: 4, body: '<</A<</Metadata 7 0 R>>/B<</Metadata 8 0 R>>/C<</Metadata 9 0 R>>>>' },
        ...COMPONENTS,
        { number: 9, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      ],
      '/Extra 4 0 R',
    );
    expect(walkedPackets(metadata).components.filter(component => component.owner.objectNumber === 4)).toStrictEqual([
      { owner: pdfReference(4, 0), reference: pdfReference(7, 0) },
      { owner: pdfReference(4, 0), reference: pdfReference(8, 0) },
      { owner: pdfReference(4, 0), reference: pdfReference(9, 0) },
    ]);
  });

  it('reports an extra packet inside the catalog metadata stream', () => {
    const metadata = read('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', `${PRODUCER}${PRODUCER}`) }], '');
    expect(codes(metadata)).toContain('extra-xmp-packet');
  });

  it('finds a component packet inside a direct dictionary in the catalog', () => {
    const metadata = read('/Metadata 4 0 R/Extra<</Metadata 4 0 R>>', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) }], '');
    expect(walkedPackets(metadata).components).toStrictEqual([
      { owner: pdfReference(1, 0), reference: pdfReference(4, 0) },
      { owner: pdfReference(3, 0), reference: pdfReference(8, 0) },
    ]);
  });

  it('collects metadata on an indirect font dictionary as a component packet', () => {
    // ISO 32000-1:2008, 14.3.2 allows metadata for individual components, including a font.
    const metadata = read(
      '/Metadata 4 0 R/Extra 5 0 R',
      [
        { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) },
        { number: 5, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Metadata 9 0 R>>' },
        ...COMPONENTS,
        { number: 9, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      ],
      '',
    );
    expect(walkedPackets(metadata).components).toStrictEqual([
      { owner: pdfReference(3, 0), reference: pdfReference(8, 0) },
      { owner: pdfReference(5, 0), reference: pdfReference(9, 0) },
      { owner: pdfReference(6, 0), reference: pdfReference(7, 0) },
    ]);
  });

  // ISO 32000-1:2008, 7.9.2.2 has text strings in PDFDocEncoding or UTF-16BE only, so before PDF 2.0 an Info Producer stored as the bytes 239, 187, 191 and P reads ï»¿P, which differs from the packet's P; the catalog Version counts where it is later than the header (7.5.2), written directly or as an indirect object.
  it.each([
    ['a PDF 1.7 file', '1.7', '', 'ï»¿P', 'differ'],
    ['a catalog Version 2.0', '1.7', '/Version/2.0', 'P', 'agree'],
    ['a catalog Version 2.0 in an indirect object', '1.7', '/Version 9 0 R', 'P', 'agree'],
    ['a PDF 1.7 file whose catalog Version cannot be parsed', '1.7', '/Version 10 0 R', 'ï»¿P', 'differ'],
    ['a PDF 2.0 header and an earlier catalog Version', '2.0', '/Version/1.4', 'P', 'agree'],
  ])('compares an Info value stored as UTF-8 with the packet as %s holds it', (_name, header, version, info, agreement) => {
    const metadata = read(
      `/Metadata 4 0 R${version}`,
      [
        { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) },
        { number: 5, body: '<</Producer<EFBBBF50>>>' },
        { number: 9, body: '/2.0' },
        { number: 10, body: '<</2.0' },
      ],
      '/Info 5 0 R',
      header,
    );
    const producer = metadata.properties.find(property => property.key === 'Producer');
    expect([producer?.info, producer?.agreement]).toStrictEqual([info, agreement]);
  });

  it('reads Info and the document packet, maps them, and lists components, orphans and scanned packets', () => {
    const metadata = read(
      '/Metadata 4 0 R',
      [
        { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) },
        { number: 5, body: '<</Producer(P)/ModDate(D:20240101000000Z)>>' },
        ...COMPONENTS,
        { number: 9, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      ],
      '/Info 5 0 R',
    );
    expect({
      info: metadata.info?.reference,
      values: infoKeys(metadata),
      xmp: metadata.xmp?.reference,
      producer: metadata.properties.find(property => property.key === 'Producer')?.agreement,
      authority: metadata.authority,
      components: walkedPackets(metadata).components,
      orphans: walkedPackets(metadata).orphans,
      scanned: walkedPackets(metadata).scanned,
      findings: codes(metadata),
    }).toStrictEqual({
      info: { kind: 'reference', objectNumber: 5, generation: 0 },
      values: ['Producer', 'ModDate'],
      xmp: { kind: 'reference', objectNumber: 4, generation: 0 },
      producer: 'agree',
      authority: 'xmp',
      components: [
        { owner: { kind: 'reference', objectNumber: 3, generation: 0 }, reference: { kind: 'reference', objectNumber: 8, generation: 0 } },
        { owner: { kind: 'reference', objectNumber: 6, generation: 0 }, reference: { kind: 'reference', objectNumber: 7, generation: 0 } },
      ],
      orphans: [{ kind: 'reference', objectNumber: 9, generation: 0 }],
      scanned: { document: 1, components: 2, orphans: 1, superseded: 0, insideOtherStreams: 0 },
      findings: ['orphan-metadata'],
    });
  });

  it('reports a missing packet, missing Info and a direct Info dictionary', () => {
    const direct = read('', [], '/Info<</Producer(P)>>');
    const none = read('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) }], '');
    expect([codes(direct), direct.info?.reference, direct.authority, codes(none), none.authority]).toStrictEqual([
      ['info-not-indirect', 'xmp-missing'],
      undefined,
      'info',
      ['info-missing'],
      'xmp',
    ]);
  });

  it('reports metadata that is not a stream, not typed, filtered, refused or not well-formed', () => {
    const cases = [
      read('/Metadata 4 0 R', [{ number: 4, body: '<</Type/Metadata/Subtype/XML>>' }], '/Info<</Producer(P)>>'),
      read('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Filter/ASCIIHexDecode', '3c782f3e>') }], ''),
      read('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', '<!DOCTYPE x><x/>') }], ''),
      read('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', '<x>') }], ''),
    ];
    expect(cases.map(metadata => [codes(metadata), unreadable(metadata)])).toStrictEqual([
      [['info-not-indirect', 'metadata-not-stream'], 'not-a-stream'],
      [['info-missing', 'metadata-dictionary', 'metadata-filtered', 'xmp-unreadable'], 'no-rdf'],
      [['info-missing', 'xmp-doctype'], 'doctype'],
      [['info-missing', 'xmp-unreadable'], 'not-well-formed'],
    ]);
  });

  // ISO 32000-1:2008, Table 315: Type "shall be Metadata" and Subtype "shall be XML", so either one missing is reported.
  it.each([
    ['Type only', '/Type/Metadata'],
    ['Subtype only', '/Subtype/XML'],
    ['a wrong Subtype', '/Type/Metadata/Subtype/Text'],
  ])('reports a metadata stream with %s', (_name, dictionary) => {
    const metadata = read('/Metadata 4 0 R', [{ number: 4, body: streamBody(dictionary, PRODUCER) }], '');
    expect([codes(metadata), metadata.xmp !== undefined && 'packet' in metadata.xmp]).toStrictEqual([['info-missing', 'metadata-dictionary'], true]);
  });

  it.each([
    ['a direct dictionary', '/Metadata<</Type/Metadata/Subtype/XML>>', [], 'metadata-not-stream'],
    // ISO 32000-1:2008, 7.3.7 treats a null value as an absent entry, and 7.3.10 treats a reference to an undefined object as a reference to null.
    ['a reference to a missing object', '/Metadata 9 0 R', [], 'xmp-missing'],
    ['a reference to the null object', '/Metadata 9 0 R', [{ number: 9, body: 'null' }], 'xmp-missing'],
    ['the null object', '/Metadata null', [], 'xmp-missing'],
    ['a direct integer', '/Metadata 9', [], 'metadata-not-stream'],
    [
      'a stream whose filter cannot decode its data',
      '/Metadata 4 0 R',
      [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML/Filter/FlateDecode', 'not deflated') }],
      'xmp-unreadable',
    ],
  ] satisfies Array<[string, string, Array<TestObject>, string]>)('reports a catalog Metadata entry that is %s', (_name, catalog, objects, code) => {
    const metadata = read(catalog, objects, '');
    expect([codes(metadata), metadata.xmp === undefined ? undefined : unreadable(metadata)]).toStrictEqual([
      ['info-missing', ...(code === 'xmp-unreadable' ? ['metadata-filtered'] : []), code],
      code === 'xmp-unreadable' ? 'undecodable' : undefined,
    ]);
  });

  it('reports packet findings of the document packet', () => {
    const mismatch = read(
      '/Metadata 4 0 R',
      [
        {
          number: 4,
          body: streamBody(
            '/Type/Metadata/Subtype/XML',
            packet('</rdf:Description><rdf:Description rdf:about="uuid:b"><pdf:Keywords>K</pdf:Keywords>').replace('rdf:about=""', 'rdf:about="uuid:a"'),
          ),
        },
      ],
      '',
    );
    const wide = read('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', utf16(PRODUCER)) }], '');
    expect([codes(mismatch), codes(wide)]).toStrictEqual([
      ['info-missing', 'rdf-about-mismatch'],
      ['info-missing', 'xmp-not-utf8'],
    ]);
  });

  it('reports packet headers that an update superseded', () => {
    const metadata = readMetadata(
      loadDocument(
        buildPdf([
          {
            xref: 'classic',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 4 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
              { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) },
            ],
            trailer: '/Root 1 0 R',
          },
          { xref: 'classic', objects: [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) }], trailer: '/Root 1 0 R' },
        ]).bytes,
      ),
    );
    expect([walkedPackets(metadata).scanned.superseded, codes(metadata)]).toStrictEqual([1, ['info-missing', 'superseded-packets']]);
  });

  it.each([[1], [Number.MAX_SAFE_INTEGER]])('accepts an XMP token limit of %d', limit => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(readMetadata(document, { maxXmpTokens: limit }).authority).toBe('info');
  });

  it.each([[1.5], [-1], [Number.NaN], [2 ** 53]])('refuses an XMP token limit of %d', limit => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(() => readMetadata(document, { maxXmpTokens: limit })).toThrow(InvalidArgumentError);
  });

  it('refuses a null XMP token limit rather than reading it as absent', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    // @ts-expect-error A caller without type checking can pass null.
    expect(() => readMetadata(document, { maxXmpTokens: null })).toThrow(InvalidArgumentError);
  });

  it('refuses a value that did not come from loadDocument', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(() => readMetadata({ ...document })).toThrow(InvalidArgumentError);
  });
});

describe('reading metadata of an edited document', () => {
  it('reads the Info dictionary the trailer names as edited', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 3, body: '<</Producer(P)>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    internalsOf(document)?.objects.setTrailerEntry(pdfName('Info').bytes, pdfReference(3, 0));
    expect(readMetadata(document).info?.reference).toStrictEqual(pdfReference(3, 0));
  });
});

describe('the processed-bytes budget of the document packet', () => {
  // Decoding the unfiltered packet charges its raw length, which is past the budget before the packet is read.
  it('refuses readMetadata when reading the catalog metadata stream exhausts the budget', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 3 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 3, body: streamBody('/Type/Metadata/Subtype/XML', ' '.repeat(1024 * 1024)) },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
      { maxProcessedBytes: 512 * 1024 },
    );
    expect(() => readMetadata(document)).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  });
});

// 100,000 empty elements in a 1.8 MB packet, whose nodes at 512 bytes each pass the budget that decoding and scanning its text leaves.
it('refuses a packet whose elements would take more than the budget has left', () => {
  const text = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${'<rdf:Description/>'.repeat(100_000)}</rdf:RDF>`;
  const bytes = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 3 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 3, body: streamBody('/Type/Metadata/Subtype/XML', text) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  const read = (maxProcessedBytes: number): boolean => {
    const { xmp } = readMetadata(loadDocument(bytes, { maxProcessedBytes }), { scope: 'catalog' });
    return xmp !== undefined && 'packet' in xmp;
  };
  expect(() => read(50_000_000)).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  expect(read(60_000_000)).toBe(true);
});

// The processed bytes readMetadata charges, with no parsed-object cache, so that every object it resolves is parsed and charged again.
const charged = (bytes: Uint8Array, scope: MetadataScope): number => {
  const document = loadDocument(bytes, { parsedObjectCacheBytes: 0 });
  return withOperation([document], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    readMetadata(document, { scope });
    return currentMeter().used;
  });
};

// Whether packets that may be absent have no orphans to read, checked as a caller holding such a value would check it.
const noOrphans = (packets: DocumentMetadata['packets'] | undefined): boolean =>
  // @ts-expect-error 'not-read' has no orphans, so optional chaining does not compile either.
  packets?.orphans === undefined;

// The catalog's packet, plus, with `chain`, 40 object streams that nothing reachable references: stream 10 + 2k holds the dictionary 11 + 2k and takes the next stream's dictionary as its DecodeParms, so resolving object 11 nests 40 decodes.
const withChain = (chain: boolean): Uint8Array =>
  buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 3 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 3, body: streamBody('/Type/Metadata/Subtype/XML', PRODUCER) },
      ],
      objectStreams: chain
        ? Array.from({ length: 40 }, (_, k) => ({
            number: 10 + 2 * k,
            members: [{ number: 11 + 2 * k, body: '<< >>' }],
            dictionary: k < 39 ? `/DecodeParms ${String(13 + 2 * k)} 0 R` : '',
          }))
        : [],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

describe('objects nested past the stream resolution limit', () => {
  // Walking every object in use resolves object 11, which nests past the limit; the walk reads it as an object it cannot read, as it does one that does not parse.
  it('reads the catalog packet of a file that also holds a chain of object streams too deep to resolve', () => {
    const metadata = readMetadata(loadDocument(withChain(true)));
    const plain = readMetadata(loadDocument(withChain(false)));
    expect([metadata.xmp, codes(metadata), metadata.packets === 'not-read' ? 'not-read' : metadata.packets.orphans]).toStrictEqual([
      plain.xmp,
      codes(plain),
      [],
    ]);
  });

  it('still refuses the read when the walk exhausts the processed-bytes budget', () => {
    const bytes = withChain(true);
    const used = charged(bytes, 'all');
    expect(() => readMetadata(loadDocument(bytes, { parsedObjectCacheBytes: 0, maxProcessedBytes: used - 1 }))).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }),
    );
  });
});

describe('reading only the catalog metadata', () => {
  const FLATE_PACKET = latin1Text(
    deflateZlib(latin1Bytes(packet('<pdf:Producer>P</pdf:Producer><dc:title><rdf:Alt><rdf:li xml:lang="x-default">T</rdf:li></rdf:Alt></dc:title>'))),
  );

  // The objects a catalog read needs: the catalog with an indirect Version, the metadata stream with an indirect Length, Filter and DecodeParms, and Info with an indirect Title.
  const needed: ReadonlyArray<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 4 0 R/Version 9 0 R>>' },
    { number: 4, body: `<</Type/Metadata/Subtype/XML/Length 5 0 R/Filter 10 0 R/DecodeParms 8 0 R>>\nstream\n${FLATE_PACKET}\nendstream` },
    { number: 5, body: String(FLATE_PACKET.length) },
    { number: 6, body: '<</Title 7 0 R/Producer(P)>>' },
    { number: 7, body: '(T)' },
    { number: 8, body: '<</Predictor 1>>' },
    { number: 9, body: '/1.7' },
    { number: 10, body: '/FlateDecode' },
  ];

  const fillers = Array.from({ length: 200 }, (_, index) => 100 + index);

  // Without bystanders the page tree is minimal; with them every other object differs or is added: a component packet on an image and in a property list, two orphans and 200 objects nothing else reads.
  const others = (bystanders: boolean): ReadonlyArray<TestObject> =>
    bystanders
      ? [
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/Bystanders 20 0 R>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</XObject<</Im0 11 0 R>>/Properties<</MC0<</Metadata 12 0 R>>>>>>>>' },
          { number: 11, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray/Metadata 13 0 R', 'x') },
          { number: 12, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
          { number: 13, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
          { number: 14, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
          { number: 15, body: streamBody('/Subtype/XML', packet('')) },
          { number: 20, body: `[${fillers.map(number => `${String(number)} 0 R`).join(' ')}]` },
          ...fillers.map(number => ({ number, body: `<</Filler(${'f'.repeat(100)})>>` })),
        ]
      : [
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
        ];

  const STREAMS = new Set([4, 11, 12, 13, 14, 15]);

  // In the object-stream layout the needed objects other than the metadata stream share one object stream and the others another, so that decoding one never reads the other's bytes.
  const fixture = (bystanders: boolean, layout: 'classic' | 'object-streams'): Uint8Array =>
    buildPdf(
      [
        layout === 'classic'
          ? { xref: 'classic', objects: [...needed, ...others(bystanders)], trailer: '/Root 1 0 R/Info 6 0 R' }
          : {
              xref: 'stream',
              objects: [...needed, ...others(bystanders)].filter(object => STREAMS.has(object.number)),
              objectStreams: [
                { number: 50, members: needed.filter(object => !STREAMS.has(object.number)) },
                { number: 51, members: others(bystanders).filter(object => !STREAMS.has(object.number)) },
              ],
              trailer: '/Root 1 0 R/Info 6 0 R',
            },
      ],
      { header: '%PDF-1.7' },
    ).bytes;

  it.each([['classic'], ['object-streams']] as const)('resolves nothing beyond Info, the catalog and its packet in the %s layout', layout => {
    const [catalogAlone, catalogAmongBystanders, allAlone, allAmongBystanders] = [
      charged(fixture(false, layout), 'catalog'),
      charged(fixture(true, layout), 'catalog'),
      charged(fixture(false, layout), 'all'),
      charged(fixture(true, layout), 'all'),
    ];
    expect({
      charges: catalogAlone > 0,
      bystandersCharge: catalogAmongBystanders - catalogAlone,
      allSeesBystanders: allAmongBystanders > allAlone,
    }).toStrictEqual({
      charges: true,
      bystandersCharge: 0,
      allSeesBystanders: true,
    });
  });

  it.each([['classic'], ['object-streams']] as const)(
    'reads the same Info, packet and mapping as scope all, and reports the packets as not read, in the %s layout',
    layout => {
      const all = readMetadata(loadDocument(fixture(true, layout)), { scope: 'all' });
      const catalog = readMetadata(loadDocument(fixture(true, layout)), { scope: 'catalog' });
      const walked = new Set(['orphan-metadata', 'superseded-packets']);
      expect(all.findings.filter(finding => walked.has(finding.code)).length).toBeGreaterThan(0);
      expect(catalog).toStrictEqual({ ...all, packets: 'not-read', findings: all.findings.filter(finding => !walked.has(finding.code)) });
      expect([catalog.info?.values.get('Title'), catalog.properties.find(property => property.key === 'Title')?.agreement]).toStrictEqual([
        { kind: 'text', text: 'T', encoding: 'pdfdoc', languages: [], replaced: 0 },
        'agree',
      ]);
    },
  );

  // A type-checked caller cannot read the packets until it has ruled out 'not-read'; untyped JavaScript reads undefined from the string.
  it('makes a type-checked caller rule out not-read before reading the packets', () => {
    const metadata = readMetadata(loadDocument(fixture(true, 'classic')), { scope: 'catalog' });
    expect([metadata.packets, noOrphans(metadata.packets)]).toStrictEqual(['not-read', true]);
  });

  it('reads every packet with scope all, as without a scope', () => {
    const bytes = fixture(true, 'classic');
    expect(readMetadata(loadDocument(bytes), { scope: 'all' })).toStrictEqual(readMetadata(loadDocument(bytes)));
  });

  it('refuses a scope it does not know', () => {
    const document = loadDocument(fixture(false, 'classic'));
    // @ts-expect-error A caller without type checking can pass any string.
    expect(() => readMetadata(document, { scope: 'pages' })).toThrow(InvalidArgumentError);
  });
});
