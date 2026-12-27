import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { InfoValue } from './documentInfo.ts';
import type { MetadataInput } from './resolveMetadata.ts';
import type { SetMetadataOptions } from './setMetadata.ts';
import type { XmpValue } from './xmp/readXmp.ts';

import { describe, expect, it } from 'vitest';

import { pdfDate } from '../date/pdfDate.ts';
import { createBudget } from '../document/budget.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfInteger, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { walkedPackets } from '../testing/walkedPackets.ts';

import { formatUuid } from './identifiers.ts';
import { comparableText } from './mapping.ts';
import { readMetadata } from './readMetadata.ts';
import { setMetadata } from './setMetadata.ts';

const NAMESPACES =
  'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"';

const packet = (body: string): string =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF ${NAMESPACES}><rdf:Description rdf:about="">${body}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

const ID = `/ID[<${'0123456789abcdef'.repeat(2)}><${'ff'.repeat(16)}>]`;
const FIRST_ID = Uint8Array.of(0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef);
const MODIFIED = pdfDate({ year: 2024, month: 3, day: 1, hour: 12, minute: 0, second: 0, offset: { sign: '+', hours: 9, minutes: 0 } });
const INPUT: MetadataInput = { title: 'Proof', author: '山田 太郎', producer: 'pdfwright', modificationDate: MODIFIED };

const source = (catalog: string, objects: ReadonlyArray<TestObject>, trailer: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
        ...objects,
      ],
      trailer: `/Root 1 0 R${trailer}`,
    },
  ]).bytes;

const load = (catalog: string, objects: ReadonlyArray<TestObject> = [], trailer = ID): LoadedDocument => loadDocument(source(catalog, objects, trailer));

const saved = (document: LoadedDocument): LoadedDocument => loadDocument(document.save().chunks);

const agreements = (document: LoadedDocument): Record<string, string> =>
  Object.fromEntries(readMetadata(document).properties.map(property => [property.key, property.agreement]));

const codes = (document: LoadedDocument): ReadonlyArray<string> => readMetadata(document).findings.map(finding => finding.code);

const infoText = (document: LoadedDocument, key: string): string | undefined => {
  const value = readMetadata(document).info?.values.get(key);
  return value?.kind === 'text' ? value.text : undefined;
};

const packetProperties = (document: LoadedDocument): ReadonlyArray<string> => {
  const { xmp } = readMetadata(document);
  return xmp !== undefined && 'packet' in xmp ? xmp.packet.properties.map(property => property.localName) : [];
};

const instanceIdOf = (document: LoadedDocument): string => {
  const { xmp } = readMetadata(document);
  const value = xmp !== undefined && 'packet' in xmp ? xmp.packet.properties.find(property => property.localName === 'InstanceID')?.value : undefined;
  return value?.kind === 'text' ? value.text : '';
};

const unreadable = (): LoadedDocument => load('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', '<!DOCTYPE x><x/>') }]);

const signed = (): LoadedDocument =>
  load('/AcroForm<</Fields[]/SigFlags 3>>/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) }]);

// The InstanceID setMetadata reports and the one the save writes, for the default edit with or without one more object added after it.
const instanceIds = (extra: ReadonlyArray<PdfDirectObject>): readonly [string, string] => {
  const document = load('');
  const change = setMetadata(document, INPUT);
  for (const value of extra) {
    document.object(value);
  }
  return [change.instanceId, instanceIdOf(saved(document))];
};

const editedBytes = (): string => {
  const document = load('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('<xmp:Rating>1</xmp:Rating>')) }]);
  setMetadata(document, INPUT);
  return latin1Text(document.save().toBytes());
};

// The object numbers changed, the trailer changes, the full-rewrite reason and whether a save hook is set.
const editState = (document: LoadedDocument): ReadonlyArray<unknown> => {
  const objects = internalsOf(document)?.objects;
  return [[...(objects?.changes.keys() ?? [])], objects?.trailerChanges, objects?.fullRewriteReason, objects?.saveHook !== undefined];
};

// The InstanceID a save writes after one edit of a document with a packet and an Info dictionary.
const editedInstanceId = (input: MetadataInput): string => {
  const document = load(
    '/Metadata 4 0 R',
    [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      { number: 5, body: '<<>>' },
    ],
    `${ID}/Info 5 0 R`,
  );
  setMetadata(document, input);
  return instanceIdOf(saved(document));
};

const CREATORS = '<dc:creator><rdf:Seq><rdf:li>A</rdf:li><rdf:li>B</rdf:li><rdf:li>C</rdf:li></rdf:Seq></dc:creator>';
const TITLES = '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">T</rdf:li><rdf:li xml:lang="ja">題</rdf:li></rdf:Alt></dc:title>';

// UTF-8 packet text as the latin1 string the builder writes byte for byte.
const utf8 = (text: string): string => latin1Text(new TextEncoder().encode(text));

const ARRAYS_PACKET = streamBody('/Type/Metadata/Subtype/XML', utf8(packet(`${CREATORS}${TITLES}`)));

const withArrays = (info = '<<>>'): LoadedDocument =>
  load(
    '/Metadata 4 0 R',
    [
      { number: 4, body: ARRAYS_PACKET },
      { number: 5, body: info },
    ],
    `${ID}/Info 5 0 R`,
  );

// The Info CreationDate and the xmp:CreateDate a save writes after an edit that leaves the creation date out.
const creationDates = (info: string, xmp: string): ReadonlyArray<unknown> => {
  const document = load(
    '/Metadata 4 0 R',
    [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(xmp)) },
      { number: 5, body: info },
    ],
    `${ID}/Info 5 0 R`,
  );
  setMetadata(document, { modificationDate: MODIFIED, producer: 'P' });
  const reloaded = readMetadata(saved(document));
  const row = reloaded.properties.find(property => property.key === 'CreationDate');
  return [row?.info, row?.xmp, row?.agreement];
};

const xmpText = (value: string): XmpValue => ({ kind: 'text', text: value, language: undefined });

const UNREAD_INFO = '<</Title/Foo/Subject/Bar/CreationDate(Tue May 06 2020)/Trapped(True)/ModDate 12>>';

const withUnreadInfo = (): LoadedDocument =>
  load(
    '/Metadata 4 0 R',
    [
      {
        number: 4,
        body: streamBody('/Type/Metadata/Subtype/XML', packet('<dc:description><rdf:Alt><rdf:li xml:lang="x-default">S</rdf:li></rdf:Alt></dc:description>')),
      },
      { number: 5, body: UNREAD_INFO },
    ],
    `${ID}/Info 5 0 R`,
  );

const UNPARSED_XMP = '<xmp:CreateDate>not a date</xmp:CreateDate><pdf:Trapped>maybe</pdf:Trapped>';

const withUnparsedXmp = (info: string): LoadedDocument =>
  load(
    '/Metadata 4 0 R',
    [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(UNPARSED_XMP)) },
      { number: 5, body: info },
    ],
    `${ID}/Info 5 0 R`,
  );

const hexOf = (text: string): string => [...new TextEncoder().encode(text)].map(byte => byte.toString(16).padStart(2, '0')).join('');

const packetCount = (document: LoadedDocument): number => latin1Text(document.save().toBytes()).split('<?xpacket begin=').length - 1;

const withRating = (): LoadedDocument =>
  load('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('<xmp:Rating>1</xmp:Rating>')) }]);

// The DocumentID setMetadata reports and the one the saved packet holds, after an edit of a packet whose DocumentID is xmp.did:kept.
const documentIds = (options: SetMetadataOptions): readonly [string, string | undefined] => {
  const edited = load('/Metadata 4 0 R', [
    { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('<xmpMM:DocumentID>xmp.did:kept</xmpMM:DocumentID>')) },
  ]);
  const change = setMetadata(edited, INPUT, options);
  const { xmp } = readMetadata(saved(edited));
  const value = xmp !== undefined && 'packet' in xmp ? xmp.packet.properties.find(property => property.localName === 'DocumentID')?.value : undefined;
  return [change.documentId, value?.kind === 'text' ? value.text : undefined];
};

describe('setting document metadata', () => {
  it('keeps one packet after editing a metadata stream with two concatenated packets', () => {
    const document = load('/Metadata 4 0 R', [
      {
        number: 4,
        body: streamBody('/Type/Metadata/Subtype/XML', `${packet('<pdf:Producer>old</pdf:Producer>')}${packet('<pdf:Producer>stale</pdf:Producer>')}`),
      },
    ]);
    expect(codes(document)).toContain('extra-xmp-packet');
    setMetadata(document, INPUT);
    const reloaded = saved(document);
    expect([packetCount(document), codes(reloaded), agreements(reloaded)['Producer']]).toStrictEqual([1, [], 'agree']);
  });

  it('keeps data after the packet trailer that holds no second packet header', () => {
    const residue = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>';
    const document = load('/Metadata 4 0 R', [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', `${packet('<pdf:Producer>old</pdf:Producer>')}${residue}`) },
    ]);
    const before = codes(document);
    setMetadata(document, INPUT);
    const reloaded = saved(document);
    expect([before, codes(reloaded), latin1Text(document.save().toBytes()).includes(`<?xpacket end="w"?>${residue}`)]).toStrictEqual([
      ['info-missing', 'extra-xmp-packet'],
      ['extra-xmp-packet'],
      true,
    ]);
  });

  it('reports the rewrite requirement retained from an earlier metadata edit', () => {
    const document = load('');
    setMetadata(document, INPUT);
    const change = setMetadata(document, INPUT, { revisions: 'keep' });
    expect(change.saveMode).toBe('full-required');
    expect(() => document.save({ mode: 'incremental' })).toThrow(expect.objectContaining({ reason: 'metadata-history' }));
  });

  it('writes Info and a new packet that agree into a document that has neither', () => {
    const document = load('');
    const change = setMetadata(document, INPUT);
    const reloaded = saved(document);
    expect([change.documentId, change.saveMode, document.save().mode, codes(reloaded), readMetadata(reloaded).authority]).toStrictEqual([
      formatUuid(FIRST_ID),
      'full-required',
      'full',
      [],
      'xmp',
    ]);
    expect(agreements(reloaded)).toStrictEqual({
      Title: 'agree',
      Author: 'agree',
      Subject: 'absent',
      Keywords: 'absent',
      Creator: 'absent',
      Producer: 'agree',
      CreationDate: 'absent',
      ModDate: 'agree',
      Trapped: 'absent',
    });
  });

  it('keeps unmanaged Info keys, replaces a direct Info with an indirect one and removes values set to null', () => {
    const document = load('', [], `${ID}/Info<</Custom(kept)/Subject(gone)/Keywords(kept too)>>`);
    setMetadata(document, { ...INPUT, subject: null });
    const reloaded = saved(document);
    expect([
      infoText(reloaded, 'Custom'),
      infoText(reloaded, 'Subject'),
      infoText(reloaded, 'Keywords'),
      readMetadata(reloaded).info?.reference !== undefined,
    ]).toStrictEqual(['kept', undefined, 'kept too', true]);
  });

  it('reports replacing a direct Info dictionary with an indirect one', () => {
    const change = setMetadata(load('', [], `${ID}/Info<</Custom(kept)>>`), INPUT);
    expect(change.findings.map(finding => finding.code)).toStrictEqual(['info-not-indirect']);
    expect(setMetadata(load(''), INPUT).findings).toStrictEqual([]);
  });

  it('reports re-encoding a packet as UTF-8', () => {
    const utf16 = Uint8Array.from([0xfe, 0xff, ...[...new TextEncoder().encode(packet(''))].flatMap(byte => [0, byte])]);
    const document = load('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', latin1Text(utf16)) }]);
    expect(setMetadata(document, INPUT).findings.map(finding => finding.code)).toStrictEqual(['xmp-transcoded']);
  });

  it('writes no empty value on either side', () => {
    const document = load(
      '/Metadata 4 0 R',
      [
        {
          number: 4,
          body: streamBody('/Type/Metadata/Subtype/XML', packet('<dc:description><rdf:Alt><rdf:li xml:lang="x-default"/></rdf:Alt></dc:description>')),
        },
        { number: 5, body: '<</Keywords()>>' },
      ],
      `${ID}/Info 5 0 R`,
    );
    setMetadata(document, { ...INPUT, title: '' });
    const reloaded = saved(document);
    const rows = agreements(reloaded);
    expect([rows['Title'], rows['Subject'], rows['Keywords'], codes(reloaded)]).toStrictEqual(['absent', 'absent', 'absent', []]);
  });

  it('leaves packet properties that agree with the resolved value as they are, and fills Info from them', () => {
    const document = withArrays();
    const change = setMetadata(document, { modificationDate: MODIFIED, keywords: 'k' });
    const bytes = latin1Text(document.save().toBytes());
    const reloaded = saved(document);
    const rows = agreements(reloaded);
    const kept = [bytes.includes(CREATORS), bytes.includes(utf8(TITLES))];
    expect([change.reconciled, ...kept, infoText(reloaded, 'Author'), infoText(reloaded, 'Title'), rows['Author'], rows['Title']]).toStrictEqual([
      [],
      true,
      true,
      'A',
      'T',
      'agree',
      'agree',
    ]);
  });

  it('lists every item it discards when it writes one', () => {
    const set = setMetadata(withArrays(), { modificationDate: MODIFIED, title: 'T', author: 'Z' });
    const fromInfo = setMetadata(withArrays('<</Author(Info author)/ModDate(D:20300101000000Z)>>'), { modificationDate: MODIFIED });
    expect([set.reconciled, fromInfo.reconciled]).toStrictEqual([
      [
        { key: 'Title', from: 'input', discarded: '題' },
        { key: 'Author', from: 'input', discarded: 'A' },
        { key: 'Author', from: 'input', discarded: 'B' },
        { key: 'Author', from: 'input', discarded: 'C' },
      ],
      [
        { key: 'Author', from: 'info', discarded: 'A' },
        { key: 'Author', from: 'info', discarded: 'B' },
        { key: 'Author', from: 'info', discarded: 'C' },
      ],
    ]);
  });

  it('leaves a managed property in a form it does not read as it is, unless the input sets it', () => {
    const opaque = '<dc:title rdf:parseType="Resource"><rdf:value>T</rdf:value></dc:title>';
    const document = (): LoadedDocument =>
      load(
        '/Metadata 4 0 R',
        [
          { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(opaque)) },
          { number: 5, body: '<</Title(Info title)>>' },
        ],
        `${ID}/Info 5 0 R`,
      );
    const kept = document();
    const change = setMetadata(kept, { modificationDate: MODIFIED, producer: 'P' });
    const bytes = latin1Text(kept.save().toBytes());
    const replaced = setMetadata(document(), { modificationDate: MODIFIED, title: 'New' });
    expect([bytes.includes(opaque), infoText(saved(kept), 'Title'), change.findings.map(finding => finding.code), replaced.reconciled]).toStrictEqual([
      true,
      'Info title',
      ['opaque-property-kept'],
      [{ key: 'Title', from: 'input', discarded: opaque }],
    ]);
  });

  // XMP Part 1 7.6 and 7.7: a structure, or an array holding anything but simple text, is a form the mapping does not read, however readXmp reads it.
  it.each([
    ['Title', 'a structure written with rdf:parseType', '<dc:title rdf:parseType="Resource"><dc:x>T</dc:x></dc:title>'],
    ['Title', 'a structure in a nested rdf:Description', '<dc:title><rdf:Description dc:x="T"/></dc:title>'],
    ['Title', 'a structure written as attributes', '<dc:title dc:x="T"/>'],
    [
      'Title',
      'an alternative with a structure after its x-default item',
      '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Info value</rdf:li><rdf:li xml:lang="ja" rdf:parseType="Resource"><dc:x>T</dc:x></rdf:li></rdf:Alt></dc:title>',
    ],
    ['Author', 'a sequence of structures', '<dc:creator><rdf:Seq><rdf:li rdf:parseType="Resource"><dc:x>A</dc:x></rdf:li></rdf:Seq></dc:creator>'],
    ['Author', 'a sequence of URIs', '<dc:creator><rdf:Seq><rdf:li rdf:resource="urn:a"/></rdf:Seq></dc:creator>'],
  ] as const)('leaves a managed %s that is %s as it is, unless the input sets it', (key, _name, property) => {
    const document = (): LoadedDocument =>
      load(
        '/Metadata 4 0 R',
        [
          { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(property)) },
          { number: 5, body: '<</Title(Info value)/Author(Info value)>>' },
        ],
        `${ID}/Info 5 0 R`,
      );
    const kept = document();
    const agreement = agreements(kept)[key];
    const change = setMetadata(kept, { modificationDate: MODIFIED, producer: 'P' });
    const bytes = latin1Text(kept.save().toBytes());
    const replaced = setMetadata(document(), { modificationDate: MODIFIED, [key === 'Title' ? 'title' : 'author']: 'New' });
    expect([agreement, bytes.includes(property), infoText(saved(kept), key), change.findings.map(finding => finding.code), replaced.reconciled]).toStrictEqual([
      'indeterminate',
      true,
      'Info value',
      ['opaque-property-kept'],
      [{ key, from: 'input', discarded: property }],
    ]);
  });

  // A managed array is read whatever else its property element carries, so it is rewritten as one written without it is.
  it.each([
    ['Title', 'rdf:ID', '<dc:title rdf:ID="t1"><rdf:Alt><rdf:li xml:lang="x-default">Old</rdf:li></rdf:Alt></dc:title>'],
    ['Author', 'rdf:parseType="Resource"', '<dc:creator rdf:parseType="Resource"><rdf:Seq><rdf:li>Old</rdf:li></rdf:Seq></dc:creator>'],
  ] as const)('rewrites a managed %s array whose property element carries %s', (key, _name, property) => {
    const document = (): LoadedDocument =>
      load(
        '/Metadata 4 0 R',
        [
          { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(property)) },
          { number: 5, body: '<</Title(Info value)/Author(Info value)>>' },
        ],
        `${ID}/Info 5 0 R`,
      );
    const kept = document();
    const agreement = agreements(kept)[key];
    const change = setMetadata(kept, { modificationDate: MODIFIED, producer: 'P' });
    const bytes = latin1Text(kept.save().toBytes());
    const replaced = setMetadata(document(), { modificationDate: MODIFIED, [key === 'Title' ? 'title' : 'author']: 'New' });
    expect([
      agreement,
      bytes.includes(property),
      infoText(saved(kept), key),
      change.findings.map(finding => finding.code),
      change.reconciled,
      replaced.reconciled,
    ]).toStrictEqual(['differ', false, 'Info value', [], [{ key, from: 'info', discarded: 'Old' }], [{ key, from: 'input', discarded: 'Old' }]]);
  });

  it('keeps the more precise of two agreeing dates on both sides, without adding precision or a time zone', () => {
    expect([
      creationDates('<</CreationDate(D:20200506)>>', '<xmp:CreateDate>2020-05-06T10:11:12+09:00</xmp:CreateDate>'),
      creationDates("<</CreationDate(D:20200506101112+09'00')>>", '<xmp:CreateDate>2020-05</xmp:CreateDate>'),
      creationDates('<</CreationDate(D:2020)>>', ''),
      creationDates('<</CreationDate(D:20200506101112)>>', ''),
      creationDates('<<>>', '<xmp:CreateDate>2020-05-06T10:11:12</xmp:CreateDate>'),
      creationDates('<<>>', '<xmp:CreateDate>2020-05-06T10:11+09:00</xmp:CreateDate>'),
    ]).toStrictEqual([
      ["D:20200506101112+09'00", xmpText('2020-05-06T10:11:12+09:00'), 'agree'],
      ["D:20200506101112+09'00'", xmpText('2020-05-06T10:11:12+09:00'), 'agree'],
      ['D:2020', xmpText('2020'), 'agree'],
      ['D:20200506101112', xmpText('2020-05-06T10:11:12Z'), 'agree'],
      ['D:20200506', xmpText('2020-05-06T10:11:12'), 'agree'],
      ["D:20200506101100+09'00", xmpText('2020-05-06T10:11+09:00'), 'agree'],
    ]);
  });

  it('keeps Info values it cannot read when nothing replaces them, and lists those it replaces', () => {
    const document = withUnreadInfo();
    const change = setMetadata(document, { modificationDate: MODIFIED, producer: 'P' });
    const values = readMetadata(saved(document)).info?.values;
    const set = setMetadata(withUnreadInfo(), { modificationDate: MODIFIED, title: 'T', creationDate: null });
    expect([
      values?.get('Title'),
      values?.get('CreationDate')?.kind,
      values?.get('Trapped')?.kind,
      change.reconciled,
      change.findings.map(finding => finding.code),
      set.reconciled,
    ]).toStrictEqual([
      { kind: 'name', name: 'Foo' },
      'text',
      'text',
      [
        { key: 'Subject', from: 'xmp', discarded: '/Bar' },
        { key: 'ModDate', from: 'input', discarded: '12' },
      ],
      ['info-value-kept', 'info-value-kept', 'info-value-kept'],
      [
        { key: 'Title', from: 'input', discarded: '/Foo' },
        { key: 'Subject', from: 'xmp', discarded: '/Bar' },
        { key: 'CreationDate', from: 'input', discarded: 'Tue May 06 2020' },
        { key: 'ModDate', from: 'input', discarded: '12' },
      ],
    ]);
  });

  it('keeps packet values it cannot read when nothing replaces them, and lists those it replaces', () => {
    const kept = withUnparsedXmp('<<>>');
    const change = setMetadata(kept, { modificationDate: MODIFIED, producer: 'P' });
    const bytes = latin1Text(kept.save().toBytes());
    const fromInfo = setMetadata(withUnparsedXmp('<</CreationDate(D:2020)/Trapped/True>>'), { modificationDate: MODIFIED });
    const fromInput = setMetadata(withUnparsedXmp('<<>>'), { modificationDate: MODIFIED, creationDate: null, trapped: 'False' });
    expect([
      bytes.includes('<xmp:CreateDate>not a date</xmp:CreateDate>'),
      bytes.includes('<pdf:Trapped>maybe</pdf:Trapped>'),
      change.findings.map(finding => finding.code),
      fromInfo.reconciled,
      fromInput.reconciled,
    ]).toStrictEqual([
      true,
      true,
      ['xmp-value-kept', 'xmp-value-kept'],
      [
        { key: 'CreationDate', from: 'info', discarded: 'not a date' },
        { key: 'Trapped', from: 'info', discarded: 'maybe' },
      ],
      [
        { key: 'CreationDate', from: 'input', discarded: 'not a date' },
        { key: 'Trapped', from: 'input', discarded: 'maybe' },
      ],
    ]);
  });

  it('reconciles values the input leaves out from the authoritative side and reports what it discarded', () => {
    const document = load(
      '/Metadata 4 0 R',
      [
        {
          number: 4,
          body: streamBody(
            '/Type/Metadata/Subtype/XML',
            packet(
              '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Packet title</rdf:li></rdf:Alt></dc:title><xmp:MetadataDate>2020-01-01T00:00:00Z</xmp:MetadataDate>',
            ),
          ),
        },
        { number: 5, body: '<</Title(Info title)/ModDate(D:20210101000000Z)>>' },
      ],
      `${ID}/Info 5 0 R`,
    );
    const change = setMetadata(document, { modificationDate: MODIFIED });
    const reloaded = saved(document);
    expect([change.reconciled, infoText(reloaded, 'Title'), agreements(reloaded)['Title']]).toStrictEqual([
      [{ key: 'Title', from: 'info', discarded: 'Packet title' }],
      'Info title',
      'agree',
    ]);
  });

  // ISO 32000-1:2008, 14.3.2: a metadata date later than Info ModDate makes the packet authoritative.
  it('reconciles a left-out value from the packet when the packet is authoritative', () => {
    const document = load(
      '/Metadata 4 0 R',
      [
        {
          number: 4,
          body: streamBody(
            '/Type/Metadata/Subtype/XML',
            packet(
              '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Packet title</rdf:li></rdf:Alt></dc:title><xmp:MetadataDate>2022-01-01T00:00:00Z</xmp:MetadataDate>',
            ),
          ),
        },
        { number: 5, body: '<</Title(Info title)/ModDate(D:20210101000000Z)>>' },
      ],
      `${ID}/Info 5 0 R`,
    );
    const change = setMetadata(document, { modificationDate: MODIFIED });
    const reloaded = saved(document);
    expect([change.reconciled, infoText(reloaded, 'Title'), agreements(reloaded)['Title']]).toStrictEqual([
      [{ key: 'Title', from: 'xmp', discarded: 'Info title' }],
      'Packet title',
      'agree',
    ]);
  });

  it('replaces the packet in place, keeps its DocumentID and unmanaged properties, and removes legacy duplicates', () => {
    const existing = packet(
      '<pdf:Title>Legacy</pdf:Title><xmpMM:DocumentID>xmp.did:kept</xmpMM:DocumentID><xmpMM:InstanceID>uuid:old</xmpMM:InstanceID><xmp:Rating>3</xmp:Rating>',
    );
    const document = load('/Metadata 4 0 R', [
      {
        number: 4,
        body: streamBody('/Type/Metadata/Subtype/XML/Filter/ASCIIHexDecode', `${hexOf(existing)}>`),
      },
    ]);
    const change = setMetadata(document, INPUT);
    const reloaded = saved(document);
    expect([
      change.documentId,
      change.removedLegacy,
      readMetadata(reloaded).xmp?.reference,
      codes(reloaded),
      packetProperties(reloaded).includes('Rating'),
      change.instanceId === 'uuid:old',
    ]).toStrictEqual(['xmp.did:kept', ['pdf:Title'], pdfReference(4, 0), [], true, false]);
  });

  it('deletes orphaned metadata streams and keeps component packets', () => {
    const document = load('/Metadata 4 0 R/Extra 8 0 R', [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      { number: 5, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      { number: 6, body: '<</Type/Metadata>>' },
      { number: 7, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      { number: 8, body: '<</Metadata 7 0 R>>' },
    ]);
    const change = setMetadata(document, INPUT);
    const reloaded = readMetadata(saved(document));
    expect([change.deletedOrphans, walkedPackets(reloaded).orphans, walkedPackets(reloaded).components, packetCount(document)]).toStrictEqual([
      [pdfReference(5, 0), pdfReference(6, 0)],
      [],
      [{ owner: pdfReference(8, 0), reference: pdfReference(7, 0) }],
      2,
    ]);
  });

  it('adds a new packet when the catalog names a dictionary or a stream a component also uses', () => {
    const dictionary = load('/Metadata 4 0 R', [{ number: 4, body: '<</Type/Metadata/Subtype/XML>>' }]);
    setMetadata(dictionary, INPUT);
    const shared = load('/Metadata 4 0 R/Extra 5 0 R', [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
      { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Metadata 4 0 R', '') },
    ]);
    setMetadata(shared, INPUT);
    const fromDictionary = readMetadata(saved(dictionary));
    const fromShared = readMetadata(saved(shared));
    expect([
      fromDictionary.xmp?.reference.objectNumber,
      walkedPackets(fromDictionary).orphans,
      fromShared.xmp?.reference.objectNumber,
      walkedPackets(fromShared).components.map(component => component.reference.objectNumber),
    ]).toStrictEqual([6, [], 7, [4]]);
  });

  it('preserves a document packet shared through a direct dictionary in the catalog', () => {
    const document = load('/Metadata 4 0 R/Extra<</Metadata 4 0 R>>', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) }]);
    setMetadata(document, INPUT);
    const component = document.get(pdfReference(4, 0));
    const metadata = readMetadata(saved(document));
    expect([
      metadata.xmp?.reference.objectNumber,
      walkedPackets(metadata).components.map(item => [item.owner.objectNumber, item.reference.objectNumber]),
    ]).toStrictEqual([6, [[1, 4]]]);
    expect(component).toMatchObject({ kind: 'stream', data: new TextEncoder().encode(packet('')) });
  });

  it('requires a DocumentID source and uses a supplied one', () => {
    expect(() => setMetadata(load('', [], ''), INPUT)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'document-id-required' }));
    expect(setMetadata(load('', [], ''), INPUT, { documentId: { value: 'uuid:given' } }).documentId).toBe('uuid:given');
  });

  it('keeps a DocumentID written as a URI', () => {
    const document = load('/Metadata 4 0 R', [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('<xmpMM:DocumentID rdf:resource="uuid:resource"/>')) },
    ]);
    expect(setMetadata(document, INPUT).documentId).toBe('uuid:resource');
  });

  it('derives the DocumentID from a file identifier held indirectly', () => {
    const first = `<${'0123456789abcdef'.repeat(2)}>`;
    const array = load('', [{ number: 4, body: `[${first}<00>]` }], '/ID 4 0 R');
    const string = load('', [{ number: 4, body: first }], '/ID[4 0 R<00>]');
    expect([setMetadata(array, INPUT).documentId, setMetadata(string, INPUT).documentId]).toStrictEqual([formatUuid(FIRST_ID), formatUuid(FIRST_ID)]);
  });

  // U+001B is a character XML 1.0 cannot carry too, but the refusal is the one Info gives when no packet is written.
  it('refuses U+001B, which no text string can hold, and changes nothing', () => {
    const document = load('');
    const before = document.save().toBytes();
    expect(() => setMetadata(document, { ...INPUT, subject: 'a\u001Bb' })).toThrow(InvalidArgumentError);
    expect(document.save().toBytes()).toStrictEqual(before);
  });

  it('refuses an unreadable packet unless told to replace it, and changes nothing when it refuses', () => {
    const refused = unreadable();
    expect(() => setMetadata(refused, INPUT)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'xmp-unreadable' }));
    expect(() => setMetadata(refused, { ...INPUT, title: 'a\u{1}' }, { unreadableXmp: 'replace' })).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'xmp-unrepresentable' }),
    );
    const replaced = unreadable();
    setMetadata(replaced, INPUT, { unreadableXmp: 'replace' });
    expect([refused.save().toBytes(), codes(saved(replaced))]).toStrictEqual([
      source('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', '<!DOCTYPE x><x/>') }], ID),
      [],
    ]);
  });

  it('changes nothing when a step after the first edit it plans fails', () => {
    const document = load('', [], `${ID}/Info 4 0 R`);
    document.set(pdfReference(1, 0), pdfInteger(1));
    expect(() => setMetadata(document, INPUT)).toThrow(InvalidArgumentError);
    expect(editState(document)).toStrictEqual([[1], [], undefined, false]);
  });

  it('refuses documents with signatures unless revisions are kept, and then allows an incremental save', () => {
    expect(() => setMetadata(signed(), INPUT)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'signed-document' }));
    expect(() => setMetadata(load('/AcroForm<</Fields[]/SigFlags 1>>'), INPUT)).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'signed-document' }),
    );
    const kept = signed();
    const change = setMetadata(kept, INPUT, { revisions: 'keep' });
    const update = kept.save({ mode: 'incremental' });
    expect([change.saveMode, change.supersededPackets, update.mode, walkedPackets(readMetadata(loadDocument(update.chunks))).scanned.superseded]).toStrictEqual(
      ['incremental-required', 1, 'incremental', 1],
    );
  });

  it('prevents a full save after keeping signed revisions unless invalidation is explicit', () => {
    const document = signed();
    setMetadata(document, INPUT, { revisions: 'keep' });
    expect(() => document.save({ mode: 'full' })).toThrow(expect.objectContaining({ reason: 'signed-document' }));
    expect(document.save({ mode: 'full', invalidateSignatures: true }).mode).toBe('full');
  });

  it('refuses an incremental save after a default edit', () => {
    const document = load('');
    setMetadata(document, INPUT);
    expect(() => document.save({ mode: 'incremental' })).toThrow(expect.objectContaining({ constructor: InvalidArgumentError, reason: 'metadata-history' }));
  });

  it('derives the InstanceID at save time from everything the save writes', () => {
    const [plain, again, extra] = [instanceIds([]), instanceIds([]), instanceIds([pdfInteger(1)])];
    expect([plain[0] === plain[1], again[1] === plain[1], extra[0] === extra[1], extra[1] === plain[1]]).toStrictEqual([true, true, false, false]);
  });

  // Each edit before a save splices the packet the edit before it wrote, so the rdf:Description that edit inserted is emptied and must not stay behind.
  it.each([
    ['a packet whose description holds only managed properties', packet('<xmpMM:InstanceID>uuid:old</xmpMM:InstanceID>')],
    ['a packet with an unmanaged property', packet('<xmp:Rating>1</xmp:Rating><xmpMM:InstanceID>uuid:old</xmpMM:InstanceID>')],
    ['an empty packet', packet('')],
  ])('writes what one edit writes after the same edit repeated before a save, from %s', (_name, body) => {
    const edited = (times: number): readonly [string, string, number] => {
      const document = load('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', body) }]);
      for (let count = 1; count < times; count++) {
        setMetadata(document, INPUT);
      }
      const { instanceId } = setMetadata(document, INPUT);
      const text = latin1Text(document.save().toBytes());
      return [instanceId, text, text.split('<rdf:Description').length - 1];
    };
    const once = edited(1);
    expect([edited(2), edited(3)]).toStrictEqual([once, once]);
  });

  // The first edit of a document without a readable packet writes a new one, which the second edit splices.
  it.each([
    ['no packet and no Info', (): LoadedDocument => load('')],
    ['no packet and an Info dictionary', (): LoadedDocument => load('', [{ number: 5, body: '<</Title (Old)/Producer (Q)>>' }], `${ID}/Info 5 0 R`)],
    ['a packet that cannot be read', unreadable],
  ])('writes what one edit writes after the same edit repeated before a save, from %s', (_name, document) => {
    const edited = (times: number): readonly [string, string] => {
      const edit = document();
      let instanceId = '';
      for (let count = 0; count < times; count++) {
        ({ instanceId } = setMetadata(edit, INPUT, { unreadableXmp: 'replace' }));
      }
      return [instanceId, latin1Text(edit.save().toBytes())];
    };
    const once = edited(1);
    expect([edited(2), edited(3)]).toStrictEqual([once, once]);
  });

  // ISO 32000-1:2008, 7.9.2.2 has text strings in PDFDocEncoding or UTF-16BE only, so before PDF 2.0 an Info Producer stored as the bytes 239, 187, 191 and P reads ï»¿P, which here replaces the packet's P; in a PDF 2.0 file the two agree and nothing is reconciled.
  it.each([
    ['a PDF 1.7 file', '', [{ key: 'Producer', discarded: 'P', from: 'info' }], 'ï»¿P'],
    ['a catalog Version 2.0', '/Version/2.0', [], 'P'],
  ])('compares an Info value stored as UTF-8 that the input leaves out with the packet as %s holds it', (_name, version, reconciled, producer) => {
    const body = packet('<pdf:Producer>P</pdf:Producer><xmp:MetadataDate>2024-01-01T00:00:00Z</xmp:MetadataDate>');
    const document = load(
      `/Metadata 4 0 R${version}`,
      [
        { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', body) },
        { number: 5, body: '<</Producer<EFBBBF50>>>' },
      ],
      `${ID}/Info 5 0 R`,
    );
    const change = setMetadata(document, { modificationDate: MODIFIED });
    const reloaded = saved(document);
    expect([change.reconciled, infoText(reloaded, 'Producer'), agreements(reloaded)['Producer']]).toStrictEqual([reconciled, producer, 'agree']);
  });

  it('keeps a caller-supplied InstanceID through later edits and saves', () => {
    const document = load('');
    const change = setMetadata(document, INPUT, { instanceId: 'uuid:given-instance' });
    document.object(pdfInteger(1));
    expect([change.instanceId, instanceIdOf(saved(document))]).toStrictEqual(['uuid:given-instance', 'uuid:given-instance']);
  });

  it('derives different InstanceIDs for edits that set different values', () => {
    const ids = [
      editedInstanceId({ modificationDate: MODIFIED, title: 'A' }),
      editedInstanceId({ modificationDate: MODIFIED, title: 'B' }),
      editedInstanceId({ modificationDate: MODIFIED, author: 'someone' }),
    ];
    expect([new Set(ids).size, ids[0] === editedInstanceId({ modificationDate: MODIFIED, title: 'A' })]).toStrictEqual([3, true]);
  });

  it('writes the same InstanceID on every save of one state, edits made after setMetadata included', () => {
    const document = load('');
    setMetadata(document, INPUT);
    document.object(pdfInteger(1));
    const first = instanceIdOf(saved(document));
    expect([first === instanceIdOf(saved(document)), first === '']).toStrictEqual([true, false]);
  });

  it('digests changed objects as the save writes them, so values a save copies from the source are accepted', () => {
    const added = load('/Big 1000000000000');
    setMetadata(added, INPUT);
    const edited = load('/Big 1000000000000/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) }]);
    setMetadata(edited, INPUT);
    edited.set(pdfReference(1, 0), { kind: 'dictionary', entries: edited.catalog() });
    expect([saved(added).catalog().get(new TextEncoder().encode('Big')), saved(edited).catalog().get(new TextEncoder().encode('Big'))]).toStrictEqual([
      { kind: 'integer', value: 1_000_000_000_000 },
      { kind: 'integer', value: 1_000_000_000_000 },
    ]);
  });

  it('writes identical bytes for identical edits', () => {
    expect(editedBytes()).toBe(editedBytes());
  });

  it('refuses a packet whose edit does not read back under the token cap, unless told to replace it', () => {
    // The packet is 11 tokens, so a cap of 11 reads it, and the managed properties the edit adds take it over the cap.
    const refused = withRating();
    expect(readMetadata(refused, { maxXmpTokens: 11 }).xmp).toHaveProperty('packet');
    expect(() => setMetadata(refused, INPUT, { maxXmpTokens: 11 })).toThrow(ValidationError);
    expect(() => setMetadata(refused, INPUT, { maxXmpTokens: 11 })).toThrow(expect.objectContaining({ reason: 'xmp-unreadable' }));
    const replaced = withRating();
    setMetadata(replaced, INPUT, { maxXmpTokens: 11, unreadableXmp: 'replace' });
    const reloaded = saved(replaced);
    expect([packetProperties(reloaded).includes('Rating'), codes(reloaded)]).toStrictEqual([false, []]);
  });

  // ISO 32000-1:2008, Table 5: F, FFilter and FDecodeParms name an external file that holds the data; the replacement packet is held in the file.
  it('drops the external file entries of a metadata stream it replaces', () => {
    const document = load('/Metadata 4 0 R', [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML/F(packet.xml)/FFilter/ASCIIHexDecode/FDecodeParms<<>>/Custom 1', '') },
    ]);
    setMetadata(document, INPUT, { unreadableXmp: 'replace' });
    const reloaded = saved(document);
    const stream = reloaded.get(pdfReference(4, 0));
    const keys = stream.kind === 'stream' ? [...stream.dictionary.entries()].map(([key]) => latin1Text(key)).toSorted() : [];
    expect([keys, codes(reloaded)]).toStrictEqual([['Custom', 'Length', 'Subtype', 'Type'], []]);
  });

  it('refuses a value that did not come from loadDocument', () => {
    expect(() => setMetadata({ ...load('') }, INPUT)).toThrow(InvalidArgumentError);
  });

  // ISO 32000-1:2008, Table 5: DecodeParms and DL describe the old encoding, which the unfiltered packet no longer has; other entries stay.
  it('drops the encoding entries of the metadata stream and keeps its other entries', () => {
    const document = load('/Metadata 4 0 R', [
      { number: 4, body: streamBody('/Type/Metadata/Subtype/XML/Filter/ASCIIHexDecode/DecodeParms<<>>/DL 10/Custom 1', `${hexOf(packet(''))}>`) },
    ]);
    setMetadata(document, INPUT);
    const stream = saved(document).get(pdfReference(4, 0));
    const keys = stream.kind === 'stream' ? [...stream.dictionary.entries()].map(([key]) => latin1Text(key)).toSorted() : [];
    expect(keys).toStrictEqual(['Custom', 'Length', 'Subtype', 'Type']);
  });

  it('writes a supplied DocumentID over an existing one and keeps the existing one by default or when told to keep it', () => {
    expect([documentIds({ documentId: { value: 'uuid:new' } }), documentIds({ documentId: 'keep' }), documentIds({})]).toStrictEqual([
      ['uuid:new', 'uuid:new'],
      ['xmp.did:kept', 'xmp.did:kept'],
      ['xmp.did:kept', 'xmp.did:kept'],
    ]);
  });

  it('counts the packets an incremental update of an unsigned document leaves behind when revisions are kept', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Metadata 4 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) },
          ],
          trailer: `/Root 1 0 R${ID}`,
        },
        { xref: 'classic', objects: [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('')) }], trailer: `/Root 1 0 R${ID}` },
      ]).bytes,
    );
    const change = setMetadata(document, INPUT, { revisions: 'keep' });
    const update = document.save({ mode: 'incremental' });
    expect([change.saveMode, change.supersededPackets, update.mode, walkedPackets(readMetadata(loadDocument(update.chunks))).scanned.superseded]).toStrictEqual(
      ['any', 2, 'incremental', 2],
    );
  });

  it.each([
    ['a permissions dictionary', '/Perms<<>>'],
    ['signature flags that are not an integer', '/AcroForm<</SigFlags 2.5>>'],
    ['negative signature flags', '/AcroForm<</SigFlags -1>>'],
  ])('refuses a document with %s unless revisions are kept', (_name, catalog) => {
    expect(() => setMetadata(load(catalog), INPUT)).toThrow(ValidationError);
    expect(() => setMetadata(load(catalog), INPUT)).toThrow(expect.objectContaining({ reason: 'signed-document' }));
    expect(setMetadata(load(catalog), INPUT, { revisions: 'keep' }).saveMode).toBe('incremental-required');
  });

  // ISO 32000-1:2008, 14.3.2 makes the packet authoritative when its date stamp is not earlier than Info ModDate; where the two creation dates differ, the authoritative side's is kept, and Info's where neither side is.
  it.each([
    [
      'the packet',
      '2022-01-01T00:00:00Z',
      '/ModDate(D:20210101000000Z)',
      [{ key: 'CreationDate', from: 'xmp', discarded: 'D:20200101' }],
      'D:20210101',
      '2021-01-01',
    ],
    [
      'Info',
      '2020-06-01T00:00:00Z',
      '/ModDate(D:20210101000000Z)',
      [{ key: 'CreationDate', from: 'info', discarded: '2021-01-01' }],
      'D:20200101',
      '2020-01-01',
    ],
    [
      'Info, with no Info ModDate to decide the authority',
      '2022-01-01T00:00:00Z',
      '',
      [{ key: 'CreationDate', from: 'info', discarded: '2021-01-01' }],
      'D:20200101',
      '2020-01-01',
    ],
  ])('keeps the creation date of %s when the two differ', (_name, metadataDate, modified, reconciled, info, xmp) => {
    const document = load(
      '/Metadata 4 0 R',
      [
        {
          number: 4,
          body: streamBody(
            '/Type/Metadata/Subtype/XML',
            packet(`<xmp:CreateDate>2021-01-01</xmp:CreateDate><xmp:MetadataDate>${metadataDate}</xmp:MetadataDate>`),
          ),
        },
        { number: 5, body: `<</CreationDate(D:20200101)${modified}>>` },
      ],
      `${ID}/Info 5 0 R`,
    );
    const change = setMetadata(document, { modificationDate: MODIFIED });
    const row = readMetadata(saved(document)).properties.find(property => property.key === 'CreationDate');
    expect([change.reconciled, row?.info, row?.xmp, row?.agreement]).toStrictEqual([reconciled, info, xmpText(xmp), 'agree']);
  });

  // XMP Part 2 3.1: pdf:Trapped is Boolean, so Info Unknown has no XMP form.
  it.each([
    ['set to Unknown', '<<>>', '', { trapped: 'Unknown' }, { kind: 'name', name: 'Unknown' }, false],
    ['removed', '<</Trapped/True>>', '<pdf:Trapped>True</pdf:Trapped>', { trapped: null }, undefined, false],
    ['left out with only a packet value', '<<>>', '<pdf:Trapped>True</pdf:Trapped>', {}, { kind: 'name', name: 'True' }, true],
  ] satisfies Array<[string, string, string, Omit<MetadataInput, 'modificationDate'>, InfoValue | undefined, boolean]>)(
    'writes Trapped %s',
    (_name, info, body, input, expectedInfo, inPacket) => {
      const document = load(
        '/Metadata 4 0 R',
        [
          { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(body)) },
          { number: 5, body: info },
        ],
        `${ID}/Info 5 0 R`,
      );
      setMetadata(document, { modificationDate: MODIFIED, ...input });
      const reloaded = saved(document);
      expect([readMetadata(reloaded).info?.values.get('Trapped'), packetProperties(reloaded).includes('Trapped')]).toStrictEqual([expectedInfo, inPacket]);
    },
  );

  it.each([
    ['a boolean', '<</Title true>>', [], 'true'],
    ['a reference to an integer', '<</Title 7 0 R>>', [{ number: 7, body: '7' }], '7 0 R'],
    ['a real', '<</Title 1.5>>', [], 'a value of type real'],
    ['an array', '<</Title[(T)]>>', [], 'a value of type array'],
  ] satisfies Array<[string, string, Array<TestObject>, string]>)('lists a replaced Info Title that is %s as it was stored', (_name, info, objects, shown) => {
    const document = load('', [{ number: 5, body: info }, ...objects], `${ID}/Info 5 0 R`);
    expect(setMetadata(document, { modificationDate: MODIFIED, title: 'T' }).reconciled).toStrictEqual([{ key: 'Title', from: 'input', discarded: shown }]);
  });

  it.each([
    ['Trapped', '<pdf:Trapped rdf:resource="urn:trapped"/>'],
    ['CreationDate', '<xmp:CreateDate rdf:parseType="Resource"><rdf:value>2020</rdf:value></xmp:CreateDate>'],
  ])('keeps a left-out %s in a form it does not read', (_key, property) => {
    const document = load('/Metadata 4 0 R', [{ number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(property)) }]);
    const change = setMetadata(document, { modificationDate: MODIFIED });
    expect([change.findings.map(finding => finding.code), latin1Text(document.save().toBytes()).includes(property)]).toStrictEqual([
      ['opaque-property-kept'],
      true,
    ]);
  });

  // XML 1.0, 2.2, production [2] Char leaves out U+0000, U+001B and U+FFFE. The dates give no authoritative side, so Info is taken where the two differ.
  it.each([
    ['alone', '<FEFF0041000000420020001BD83DDE00FFFE>', undefined, 'AB \u{1F600}', ['info-characters-dropped'], []],
    ['beside the same title in the packet', '<FEFF004100420000>', 'AB', 'AB', ['info-characters-dropped'], []],
    ['beside another title in the packet', '<FEFF004100420000>', 'C', 'AB', ['info-characters-dropped'], [{ key: 'Title', from: 'info', discarded: 'C' }]],
    ['holding nothing else', '<FEFF00000001>', undefined, undefined, ['info-characters-dropped'], []],
    ['holding nothing else beside a title in the packet', '<FEFF00000001>', 'C', 'C', [], [{ key: 'Title', from: 'xmp', discarded: '\u{0}\u{1}' }]],
  ])('drops the characters XML cannot carry from a stored title %s', (_, stored, title, expected, findings, reconciled) => {
    const xmp = title === undefined ? '' : `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${title}</rdf:li></rdf:Alt></dc:title>`;
    const document = load(
      '/Metadata 4 0 R',
      [
        { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(xmp)) },
        { number: 5, body: `<</Title${stored}>>` },
      ],
      `${ID}/Info 5 0 R`,
    );
    const change = setMetadata(document, { modificationDate: MODIFIED });
    const row = readMetadata(saved(document)).properties.find(property => property.key === 'Title');
    expect([
      row?.info,
      row?.xmp === undefined ? undefined : comparableText(row.xmp),
      change.findings.map(finding => finding.code),
      change.reconciled,
    ]).toStrictEqual([expected, expected, findings, reconciled]);
  });

  // The packet's MetadataDate after Info's ModDate makes the packet authoritative; without them, Info wins.
  describe.each([
    ['Info', '', ''],
    ['the packet', '<xmp:MetadataDate>2022-01-01T00:00:00Z</xmp:MetadataDate>', '/ModDate(D:20210101000000Z)'],
  ])('a packet value that agrees with stored Info text once the characters XML cannot carry are dropped, where %s would win', (_, date, modified) => {
    it.each([
      [
        'Title',
        '<FEFF004100420000>',
        '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">AB</rdf:li><rdf:li xml:lang="ja">JA</rdf:li></rdf:Alt></dc:title>',
        'AB',
      ],
      ['Author', '<FEFF0041003B00420000>', '<dc:creator><rdf:Seq><rdf:li>A</rdf:li><rdf:li>B</rdf:li></rdf:Seq></dc:creator>', 'A;B'],
      ['Author', '<FEFF00410000>', '<dc:creator><rdf:Seq><rdf:li>A</rdf:li><rdf:li>B</rdf:li></rdf:Seq></dc:creator>', 'A'],
    ])('keeps every item of the %s property beside %s', (key, stored, property, info) => {
      const document = load(
        '/Metadata 4 0 R',
        [
          { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(`${property}${date}`)) },
          { number: 5, body: `<</${key}${stored}${modified}>>` },
        ],
        `${ID}/Info 5 0 R`,
      );
      const change = setMetadata(document, { modificationDate: MODIFIED });
      const output = document.save().toBytes();
      const row = readMetadata(loadDocument(output)).properties.find(item => item.key === key);
      expect([latin1Text(output).includes(property), row?.info, row?.agreement, change.reconciled, change.findings.map(finding => finding.code)]).toStrictEqual(
        [true, info, 'agree', [], ['info-characters-dropped']],
      );
    });
  });

  it('writes a managed property that occurs twice once', () => {
    const title = '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">T</rdf:li></rdf:Alt></dc:title>';
    const document = load(
      '/Metadata 4 0 R',
      [
        { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet(`${title}${title}`)) },
        { number: 5, body: '<</Title(T)>>' },
      ],
      `${ID}/Info 5 0 R`,
    );
    expect(codes(document)).toContain('duplicate-property');
    setMetadata(document, { modificationDate: MODIFIED });
    const reloaded = saved(document);
    expect([packetProperties(reloaded).filter(name => name === 'title'), codes(reloaded), infoText(reloaded, 'Title')]).toStrictEqual([['title'], [], 'T']);
  });

  // Every read of a packet charges 512 bytes for each empty element, so what a thousand more of them add tells how many times the packet was read.
  it.each([
    // Setting reads the packet, the one written to check the values and the one with the InstanceID; saving derives the InstanceID again and reads that packet.
    ['derived', {}, 3, 1],
    // With the InstanceID given, the packet that checked the values is the one written.
    ['given', { instanceId: 'uuid:given-instance' }, 2, 0],
  ] satisfies Array<[string, SetMetadataOptions, number, number]>)(
    'reads the packet no more often than it writes another, with a %s InstanceID',
    (_, options, set, save) => {
      const spent = (elements: number): readonly [number, number] => {
        const document = load('/Metadata 4 0 R', [
          { number: 4, body: streamBody('/Type/Metadata/Subtype/XML', packet('<x:p xmlns:x="u"/>'.repeat(elements))) },
        ]);
        const setting = createBudget([document]);
        setting.run(() => setMetadata(document, INPUT, options));
        const saving = createBudget([document]);
        saving.run(() => document.save().toBytes());
        return [setting.processedBytes.spent, saving.processedBytes.spent];
      };
      const [setFew, saveFew] = spent(1);
      const [setMany, saveMany] = spent(1001);
      const perRead = 1000 * (512 + 128 + '<x:p xmlns:x="u"/>'.length);
      expect([Math.floor((setMany - setFew) / perRead), Math.floor((saveMany - saveFew) / perRead)]).toStrictEqual([set, save]);
    },
  );

  it('writes the default RenditionClass and VersionID of a new PDF/X packet', () => {
    const document = load('');
    setMetadata(document, { ...INPUT, pdfxVersion: 'PDF/X-4' });
    const { xmp } = readMetadata(saved(document));
    const properties = xmp !== undefined && 'packet' in xmp ? xmp.packet.properties : [];
    const text = (name: string): string | undefined => {
      const value = properties.find(property => property.localName === name)?.value;
      return value?.kind === 'text' ? value.text : undefined;
    };
    expect([text('RenditionClass'), text('VersionID')]).toStrictEqual(['default', '1']);
  });
});
