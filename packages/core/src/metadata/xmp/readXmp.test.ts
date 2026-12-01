import type { ResourceLimitReason } from '../../error/resourceLimitError.ts';
import type { ReadXmp, ReadXmpOptions, XmpFinding, XmpProperty, XmpReadResult } from './readXmp.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { WorkBudget } from '../../error/workBudget.ts';

import { RDF_NAMESPACE, parseXmp, readXmp } from './readXmp.ts';
import { DEFAULT_XML_LIMITS } from './xmlTokenizer.ts';

const RDF = 'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"';
const DC = 'xmlns:dc="http://purl.org/dc/elements/1.1/"';
const XMP = 'xmlns:xmp="http://ns.adobe.com/xap/1.0/"';
const PDF = 'xmlns:pdf="http://ns.adobe.com/pdf/1.3/"';

const packet = (body: string, rdfAttributes = ''): string =>
  `<?xpacket begin="\u{FEFF}" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF ${RDF}${rdfAttributes}>${body}</rdf:RDF></x:xmpmeta>\n<?xpacket end="w"?>`;

const read = (text: string): ReadXmp => parseXmp(new TextEncoder().encode(text));

const properties = (text: string): ReadonlyArray<XmpProperty> => {
  const result = read(text);
  return result.ok ? result.packet.properties : [];
};

const summary = (text: string): ReadonlyArray<readonly [string, string, unknown]> =>
  properties(text).map(property => [`${property.namespace}${property.localName}`, property.form, property.value] as const);

const refusal = (text: string): string | undefined => {
  const result = read(text);
  return result.ok ? undefined : result.reason;
};

const findings = (text: string): ReadonlyArray<string> => {
  const result = read(text);
  return result.ok ? result.packet.findings.map(finding => finding.code) : [result.reason];
};

const descriptions = (...abouts: ReadonlyArray<string>): string => packet(abouts.map(about => `<rdf:Description ${about}/>`).join(''));

const subject = (text: string): string | undefined => {
  const result = read(text);
  return result.ok ? result.packet.subject : undefined;
};

const wrapperAndCount = (text: string): ReadonlyArray<unknown> | string => {
  const result = read(text);
  return result.ok ? [result.packet.wrapper, result.packet.properties.length] : result.reason;
};

const utf16Packet = (text: string): Uint8Array => {
  const bytes = [0xfe, 0xff];
  // Every character of the packets built here is in the Basic Multilingual Plane.
  for (const character of text) {
    const unit = character.codePointAt(0) ?? 0;
    bytes.push(Math.floor(unit / 256), unit % 256);
  }
  return Uint8Array.from(bytes);
};

const encodingFindings = (bytes: Uint8Array): ReadonlyArray<string> => {
  const result = parseXmp(bytes);
  return result.ok ? [result.packet.encoding, ...result.packet.findings.map(finding => finding.code)] : [result.reason];
};

// Text as UTF-16BE or UTF-32BE bytes without a byte-order mark.
const utf16be = (text: string): Array<number> =>
  Array.from({ length: text.length }, (_, index) => text.charCodeAt(index)).flatMap(unit => [unit >> 8, unit & 0xff]);
const utf32be = (text: string): Array<number> =>
  Array.from(text, character => character.codePointAt(0) ?? 0).flatMap(code => [code >>> 24, (code >> 16) & 0xff, (code >> 8) & 0xff, code & 0xff]);

// The result of a read and the work parseXmp charged for it.
interface CountedRead {
  readonly result: ReadXmp;
  readonly steps: number;
}

// The work parseXmp charges: one step per namespace binding it stores in a scope, and one per character of a key it hashes to find duplicate properties.
const work = (text: string): CountedRead => {
  const budget = new WorkBudget(Number.MAX_SAFE_INTEGER, 'max-xmp-tokens', 'unbounded');
  const result = parseXmp(new TextEncoder().encode(text), DEFAULT_XML_LIMITS.maxTokens, budget);
  return { result, steps: budget.used };
};

// The whole result of an unwrapped packet with these properties and findings.
const unwrapped = (properties: ReadonlyArray<XmpProperty>, findings: ReadonlyArray<XmpFinding> = []): XmpReadResult => ({
  ok: true,
  packet: { encoding: 'utf8', wrapper: { begin: false, end: undefined }, subject: '', properties, findings },
});

describe('reading XMP packets', () => {
  it('reads simple, attribute, URI, language alternative, ordered and opaque properties', () => {
    const text = packet(
      `<rdf:Description rdf:about="" ${DC} ${XMP} xmp:CreatorTool="Tool &amp; Co">` +
        '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Title</rdf:li><rdf:li xml:lang="ja">題</rdf:li></rdf:Alt></dc:title>' +
        '<dc:creator><rdf:Seq><rdf:li>A</rdf:li><rdf:li>B</rdf:li></rdf:Seq></dc:creator>' +
        '<xmp:CreateDate>2024-01-01T00:00:00Z</xmp:CreateDate>' +
        '<xmp:Thumbnails><rdf:Alt><rdf:li rdf:parseType="Resource"><xmp:width>1</xmp:width></rdf:li></rdf:Alt></xmp:Thumbnails>' +
        '<xmp:BaseURL rdf:resource="http://example.com/"/>' +
        '<dc:empty/>' +
        '</rdf:Description>',
    );
    expect(summary(text)).toStrictEqual([
      ['http://ns.adobe.com/xap/1.0/CreatorTool', 'attribute', { kind: 'text', text: 'Tool & Co', language: undefined }],
      [
        'http://purl.org/dc/elements/1.1/title',
        'element',
        {
          kind: 'array',
          type: 'Alt',
          items: [
            { text: 'Title', language: 'x-default' },
            { text: '題', language: 'ja' },
          ],
        },
      ],
      [
        'http://purl.org/dc/elements/1.1/creator',
        'element',
        {
          kind: 'array',
          type: 'Seq',
          items: [
            { text: 'A', language: undefined },
            { text: 'B', language: undefined },
          ],
        },
      ],
      ['http://ns.adobe.com/xap/1.0/CreateDate', 'element', { kind: 'text', text: '2024-01-01T00:00:00Z', language: undefined }],
      ['http://ns.adobe.com/xap/1.0/Thumbnails', 'element', { kind: 'opaque' }],
      ['http://ns.adobe.com/xap/1.0/BaseURL', 'element', { kind: 'uri', uri: 'http://example.com/' }],
      ['http://purl.org/dc/elements/1.1/empty', 'element', { kind: 'text', text: '', language: undefined }],
    ]);
  });

  it('gives each property its span in the packet bytes', () => {
    const text = packet(`<rdf:Description rdf:about="" ${PDF} pdf:Producer="日本"><pdf:Keywords>山</pdf:Keywords></rdf:Description>`);
    const bytes = new TextEncoder().encode(text);
    const spans = properties(text).map(property => new TextDecoder().decode(bytes.subarray(property.span.start, property.span.end)));
    expect(spans).toStrictEqual(['pdf:Producer="日本"', '<pdf:Keywords>山</pdf:Keywords>']);
  });

  it('resolves namespaces by URI whatever the prefix, and inherits xml:lang', () => {
    const text = packet(
      '<rdf:Description rdf:about="" xmlns:t="http://purl.org/dc/elements/1.1/" xmlns:dc="http://example.com/other/">' +
        '<t:subject xml:lang="en">A</t:subject><dc:title>B</dc:title></rdf:Description>',
      ' xml:lang="de"',
    );
    expect(summary(text)).toStrictEqual([
      ['http://purl.org/dc/elements/1.1/subject', 'element', { kind: 'text', text: 'A', language: 'en' }],
      ['http://example.com/other/title', 'element', { kind: 'text', text: 'B', language: 'de' }],
    ]);
  });

  it('reads packets without x:xmpmeta or a wrapper, and reports the wrapper when present', () => {
    const bare = `<rdf:RDF ${RDF}><rdf:Description rdf:about="" ${PDF}><pdf:Producer>P</pdf:Producer></rdf:Description></rdf:RDF>`;
    const readOnly = packet(`<rdf:Description rdf:about="" ${PDF}/>`).replace('end="w"', "end='r'");
    expect([wrapperAndCount(bare), wrapperAndCount(readOnly)]).toStrictEqual([
      [{ begin: false, end: undefined }, 1],
      [{ begin: true, end: 'r' }, 0],
    ]);
  });

  it('reads a packet followed by padding after its trailer', () => {
    expect(wrapperAndCount(`${packet(`<rdf:Description rdf:about="" ${PDF} pdf:Producer="P"/>`)}\u{0}\u{0}\u{0}`)).toStrictEqual([
      { begin: true, end: 'w' },
      1,
    ]);
  });

  it('finds a second packet after the first packet trailer', () => {
    const first = packet('<rdf:Description rdf:about=""/>');
    expect(findings(`${first}${packet('<rdf:Description rdf:about=""/>')}`)).toStrictEqual(['extra-xmp-packet']);
  });

  it('accepts a missing, empty, unprefixed or mixed about and reports the subject', () => {
    expect([
      subject(descriptions('')),
      subject(descriptions('rdf:about=""', 'rdf:about="uuid:1"')),
      subject(descriptions('about="uuid:1"')),
      subject(descriptions('rdf:about="uuid:1"', 'rdf:about="uuid:2"')),
    ]).toStrictEqual(['', 'uuid:1', 'uuid:1', 'uuid:1']);
    expect([
      findings(descriptions('rdf:about=""', 'rdf:about="uuid:1"')),
      findings(descriptions('about="uuid:1"')),
      findings(descriptions('rdf:about="uuid:1"', 'rdf:about="uuid:2"')),
    ]).toStrictEqual([[], ['rdf-about-unprefixed'], ['rdf-about-mismatch']]);
  });

  it('reports duplicate properties and packets not in UTF-8', () => {
    const duplicated = packet(`<rdf:Description ${PDF} pdf:Producer="A"/><rdf:Description ${PDF}><pdf:Producer>B</pdf:Producer></rdf:Description>`);
    const utf16 = utf16Packet(packet(''));
    expect([findings(duplicated), encodingFindings(utf16)]).toStrictEqual([['duplicate-property'], ['utf-16be', 'xmp-not-utf8']]);
  });

  it('refuses a packet above the token cap passed to parseXmp', () => {
    const text = packet(`<rdf:Description xmlns:p="urn:p">${'<p:x/>'.repeat(8193)}</rdf:Description>`);
    expect(parseXmp(new TextEncoder().encode(text), 8192)).toStrictEqual({ ok: false, reason: 'too-many-tokens' });
  });

  // XMP Part 1, 7.2: a property is named by its namespace URI and its local name, so urn:a with bc and urn:ab with c are two properties although their joined names agree.
  it('does not report two properties whose namespace and local name join to the same text', () => {
    const text = packet(`<rdf:Description xmlns:p="urn:a" xmlns:q="urn:ab"><p:bc>x</p:bc><q:c>y</q:c></rdf:Description>`);
    expect([findings(text), findings(packet(`<rdf:Description xmlns:p="urn:a" xmlns:q="urn:a"><p:bc>x</p:bc><q:bc>y</q:bc></rdf:Description>`))]).toStrictEqual(
      [[], ['duplicate-property']],
    );
  });

  // XMP Part 1, 7.2: a property is named by its namespace URI and its local name, so each of two such names that repeats is a duplicate of its own, although their texts join alike.
  it('reports each repeated expanded name once, even when two of them join to the same text', () => {
    const result = read(packet(`<rdf:Description xmlns:p="urn:a" xmlns:q="urn:ab"><p:bc/><q:c/><q:c/><p:bc/></rdf:Description>`));
    expect(result.ok ? result.packet.findings : result.reason).toStrictEqual([
      { code: 'duplicate-property', detail: 'urn:abc occurs more than once' },
      { code: 'duplicate-property', detail: 'urn:abc occurs more than once' },
    ]);
  });

  // The namespace and local name are cut to 256 UTF-16 code units in a finding's detail, so that a packet repeating names in a long namespace cannot make its findings longer than the packet many times over.
  it.each([
    ['exactly 256 code units', `urn:${'n'.repeat(250)}`, 'ab', `urn:${'n'.repeat(250)}ab`],
    ['257 code units', `urn:${'n'.repeat(250)}`, 'abc', `urn:${'n'.repeat(250)}ab…`],
    ['a namespace longer than the cut', `urn:${'n'.repeat(400)}`, 'a', `urn:${'n'.repeat(252)}…`],
    ['an astral character across the cut', `urn:${'n'.repeat(251)}`, '\u{20BB7}b', `urn:${'n'.repeat(251)}…`],
  ])('cuts a name of %s in a duplicate finding', (_name, namespace, localName, shown) => {
    const result = read(packet(`<rdf:Description xmlns:p="${namespace}"><p:${localName}/><p:${localName}/></rdf:Description>`));
    expect(result.ok ? result.packet.findings : result.reason).toStrictEqual([{ code: 'duplicate-property', detail: `${shown} occurs more than once` }]);
  });

  it('reports one finding for repeated duplicates of the same property', () => {
    const text = packet(`<rdf:Description ${PDF}>${'<pdf:Producer>P</pdf:Producer>'.repeat(4)}</rdf:Description>`);
    expect(findings(text)).toStrictEqual(['duplicate-property']);
  });

  it('refuses packets that are not well-formed, not decodable, or not the RDF subset XMP uses', () => {
    expect([
      refusal(packet('<rdf:Description>')),
      refusal('<!DOCTYPE x><x/>'),
      refusal('<a/>'),
      refusal(`<a>${packet('')}${packet('')}</a>`.replaceAll(/<\?xpacket[^?]*\?>/gu, '')),
      refusal(packet('<rdf:Bag/>')),
      refusal(packet('text')),
      refusal(packet('<rdf:Description><u:a/></rdf:Description>')),
      refusal(packet(`<rdf:Description xmlns:q=""/>`)),
      refusal(packet(`<rdf:Description xmlns=""/>`)),
      parseXmp(Uint8Array.of(0x3c, 0xff)),
    ]).toStrictEqual([
      'not-well-formed',
      'doctype',
      'no-rdf',
      'multiple-rdf',
      'not-xmp',
      'not-xmp',
      'unbound-prefix',
      'not-well-formed',
      undefined,
      { ok: false, reason: 'undecodable' },
    ]);
  });

  it('refuses reserved namespace rebinding and malformed qualified names', () => {
    const cases = [
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:xml="urn:evil"/>`,
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:xmlns="urn:evil"/>`,
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:p="http://www.w3.org/XML/1998/namespace"/>`,
      // Namespaces in XML 1.0, 3: "Other prefixes MUST NOT be bound to this namespace name" for the XML namespace, and no prefix may be bound to the xmlns one, nor the default namespace to either.
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:p="http://www.w3.org/2000/xmlns/"/>`,
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns="http://www.w3.org/XML/1998/namespace"/>`,
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns="http://www.w3.org/2000/xmlns/"/>`,
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}"><rdf:Description><p:x:y xmlns:p="urn:p"/></rdf:Description></rdf:RDF>`,
    ];
    expect(cases.map(value => refusal(value))).toStrictEqual(Array.from({ length: 7 }, () => 'not-well-formed'));
  });

  // Namespaces in XML 1.0, 6.3: no element may have two attributes with the same expanded name, and 6.2 puts an unprefixed attribute in no namespace.
  it('refuses two attributes with the same expanded name and accepts attributes whose expanded names differ', () => {
    const cases = [
      packet(`<rdf:Description xmlns:a="urn:x" xmlns:b="urn:x" a:p="1" b:p="2"/>`),
      packet(`<rdf:Description xmlns:a="urn:x"><a:q xmlns:b="urn:x" a:p="1" b:p="2"/></rdf:Description>`),
      packet(`<rdf:Description xmlns:a="urn:x" xmlns:b="urn:" a:p="1" b:xp="2"/>`),
      packet(`<rdf:Description xmlns:a="urn:x" xmlns:b="urn:y" a:p="1" b:p="2"/>`),
      packet(`<rdf:Description xmlns="urn:x" xmlns:a="urn:x" p="1" a:p="2"/>`),
    ];
    expect(cases.map(value => refusal(value))).toStrictEqual(['not-well-formed', 'not-well-formed', undefined, undefined, undefined]);
  });

  // 30,480 attributes in one 300 KiB namespace: a check whose work grows with the attributes times the length of their namespace name does not finish within the test timeout.
  it('checks many attributes in one long namespace for unique expanded names', () => {
    const uri = `urn:${'x'.repeat(300 * 1024)}`;
    const names = Array.from({ length: 254 }, (_, index) => `a:p${String(index)}="1"`).join(' ');
    const elements = Array.from({ length: 120 }, () => `<a:e ${names}/>`).join('');
    const list = (last: string): string => packet(`<rdf:Description xmlns:a="${uri}"><a:list>${elements}${last}</a:list></rdf:Description>`);
    expect([summary(list('')), refusal(list(`<a:e xmlns:b="${uri}" ${names} b:p0="2"/>`))]).toStrictEqual([
      [[`${uri}list`, 'element', { kind: 'opaque' }]],
      'not-well-formed',
    ]);
  });

  // 1,000 properties, each with its own local name, in one namespace whose name is 10,004 characters long, then the first again: hashing the namespace with each local name would cost about 10,000,000 steps.
  it('hashes a long namespace name once, not once per property', () => {
    const uri = `urn:${'u'.repeat(10_000)}`;
    const names = Array.from({ length: 1000 }, (_, index) => `a${String(index)}`);
    const { result, steps } = work(packet(`<rdf:Description xmlns:p="${uri}">${names.map(name => `<p:${name}/>`).join('')}<p:a0/></rdf:Description>`));
    const localCharacters = [...names, 'a0'].reduce((sum, name) => sum + name.length, 0);
    expect({
      // Each namespace is compared with the URI rather than joined to its local name, so that the assertion builds no long strings.
      properties: result.ok ? result.packet.properties.map(property => [property.namespace === uri, property.localName]) : result.reason,
      findings: result.ok ? result.packet.findings : [],
      // x:xmpmeta, rdf:RDF and rdf:Description each bind one prefix; the namespace name is hashed once and every local name once.
      steps,
    }).toStrictEqual({
      properties: [...names, 'a0'].map(name => [true, name]),
      findings: [{ code: 'duplicate-property', detail: `${uri.slice(0, 256)}… occurs more than once` }],
      steps: 3 + uri.length + localCharacters,
    });
  });

  // 60 wrapping elements that each declare 256 namespaces, and 1,000 elements inside them that each declare one more: copying the bindings in scope for every element that declares one would cost about 15,000,000 steps.
  it('stores each namespace binding once, however wide the scope around it', () => {
    let open = '';
    let close = '';
    for (let level = 0; level < 60; level++) {
      open += `<w${String(level)} ${Array.from({ length: 256 }, (_, index) => `xmlns:n${String(level)}_${String(index)}="urn:${String(level)}_${String(index)}"`).join(' ')}>`;
      close = `</w${String(level)}>${close}`;
    }
    const leaves = '<z:q xmlns:z="urn:z"/>'.repeat(1000);
    const { result, steps } = work(
      `${open}<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p" xmlns:n0_0="urn:inner"><p:v>${leaves}</p:v><n0_0:x/><n59_255:y/></rdf:Description></rdf:RDF>${close}`,
    );
    expect({
      properties: result.ok ? result.packet.properties.map(property => [`${property.namespace}${property.localName}`, property.value]) : result.reason,
      // 60 × 256 wrapper bindings, rdf, p and the inner n0_0, and one per leaf; then the three namespace names and three local names hashed.
      steps,
    }).toStrictEqual({
      properties: [
        ['urn:pv', { kind: 'opaque' }],
        ['urn:innerx', { kind: 'text', text: '', language: undefined }],
        ['urn:59_255y', { kind: 'text', text: '', language: undefined }],
      ],
      steps: 60 * 256 + 3 + 1000 + 'urn:p'.length + 'urn:inner'.length + 'urn:59_255'.length + 3,
    });
  });

  it.each([
    ['UTF-16BE', [0xfe, 0xff], utf16be],
    ['UTF-32BE', [0x00, 0x00, 0xfe, 0xff], utf32be],
  ])('gives spans in the bytes of a %s packet with an astral character', (_name, mark, encode) => {
    const bytes = Uint8Array.from([
      ...mark,
      ...encode(packet(`<rdf:Description rdf:about="" ${PDF} pdf:Producer="\u{20BB7}"><pdf:Keywords>\u{20BB7}山</pdf:Keywords></rdf:Description>`)),
    ]);
    const result = parseXmp(bytes);
    const spans = result.ok ? result.packet.properties.map(property => [...bytes.subarray(property.span.start, property.span.end)]) : [];
    expect(spans).toStrictEqual([encode('pdf:Producer="\u{20BB7}"'), encode('<pdf:Keywords>\u{20BB7}山</pdf:Keywords>')]);
  });

  it('gives an attribute property the language of its rdf:Description and reads a bag', () => {
    const text = packet(
      `<rdf:Description rdf:about="" ${PDF} ${DC} xml:lang="fr" pdf:Producer="P"><dc:subject><rdf:Bag><rdf:li>a</rdf:li></rdf:Bag></dc:subject></rdf:Description>`,
    );
    expect(summary(text)).toStrictEqual([
      ['http://ns.adobe.com/pdf/1.3/Producer', 'attribute', { kind: 'text', text: 'P', language: 'fr' }],
      ['http://purl.org/dc/elements/1.1/subject', 'element', { kind: 'array', type: 'Bag', items: [{ text: 'a', language: 'fr' }] }],
    ]);
  });

  // XMP Part 1 7.5 and 7.7: only an array of rdf:li items with simple values, or a URI given by rdf:resource alone on an empty element, is read; anything else is kept as opaque.
  it.each([
    ['an array with an item that is not rdf:li', '<dc:subject><rdf:Bag><dc:x>a</dc:x></rdf:Bag></dc:subject>'],
    ['an array item with nested elements', '<dc:subject><rdf:Bag><rdf:li><dc:x>a</dc:x></rdf:li></rdf:Bag></dc:subject>'],
    ['an array beside text', '<dc:subject>text<rdf:Bag><rdf:li>a</rdf:li></rdf:Bag></dc:subject>'],
    ['a resource with text', '<dc:subject rdf:resource="urn:x">text</dc:subject>'],
    ['a resource with another attribute', '<dc:subject rdf:resource="urn:x" dc:other="y"/>'],
  ])('keeps %s as opaque', (_name, property) => {
    expect(summary(packet(`<rdf:Description rdf:about="" ${DC}>${property}</rdf:Description>`))).toStrictEqual([
      ['http://purl.org/dc/elements/1.1/subject', 'element', { kind: 'opaque' }],
    ]);
  });
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

// What readXmp returns for `text` under `options`, or the reason of the ResourceLimitError it throws.
const limitReason = (text: string, options?: ReadXmpOptions): XmpReadResult | ResourceLimitReason => {
  try {
    return readXmp(encode(text), options);
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

describe('readXmp', () => {
  it('returns the packet with its properties, wrapper, subject and findings, and none of the text an edit needs', () => {
    const text = packet(
      `<rdf:Description rdf:about="uuid:a" ${PDF} ${DC} pdf:Producer="P"><dc:format>application/pdf</dc:format><dc:format>x</dc:format></rdf:Description>`,
    );
    // Spans are byte offsets, and the wrapper's byte-order mark is three bytes in UTF-8.
    const byteOffset = (index: number): number => encode(text.slice(0, index)).length;
    const producer = byteOffset(text.indexOf('pdf:Producer="P"'));
    const first = byteOffset(text.indexOf('<dc:format>'));
    const second = byteOffset(text.lastIndexOf('<dc:format>'));
    expect(readXmp(encode(text))).toStrictEqual({
      ok: true,
      packet: {
        encoding: 'utf8',
        wrapper: { begin: true, end: 'w' },
        subject: 'uuid:a',
        properties: [
          {
            namespace: 'http://ns.adobe.com/pdf/1.3/',
            localName: 'Producer',
            form: 'attribute',
            span: { start: producer, end: producer + 'pdf:Producer="P"'.length },
            value: { kind: 'text', text: 'P', language: undefined },
          },
          {
            namespace: 'http://purl.org/dc/elements/1.1/',
            localName: 'format',
            form: 'element',
            span: { start: first, end: first + '<dc:format>application/pdf</dc:format>'.length },
            value: { kind: 'text', text: 'application/pdf', language: undefined },
          },
          {
            namespace: 'http://purl.org/dc/elements/1.1/',
            localName: 'format',
            form: 'element',
            span: { start: second, end: second + '<dc:format>x</dc:format>'.length },
            value: { kind: 'text', text: 'x', language: undefined },
          },
        ],
        findings: [{ code: 'duplicate-property', detail: 'http://purl.org/dc/elements/1.1/format occurs more than once' }],
      },
    });
  });

  it('returns why a packet is not XMP rather than throwing', () => {
    expect([readXmp(encode('<!DOCTYPE x><x/>')), readXmp(encode('<a/>')), readXmp(Uint8Array.of(0x3c, 0xff))]).toStrictEqual([
      { ok: false, reason: 'doctype' },
      { ok: false, reason: 'no-rdf' },
      { ok: false, reason: 'undecodable' },
    ]);
  });

  // Seven tokens: the rdf:RDF, rdf:Description and dc:format start tags, the text "a", and the three end tags.
  const sevenTokens = `<rdf:RDF ${RDF}><rdf:Description ${DC}><dc:format>a</dc:format></rdf:Description></rdf:RDF>`;

  const sevenTokensRead = unwrapped([
    {
      namespace: 'http://purl.org/dc/elements/1.1/',
      localName: 'format',
      form: 'element',
      span: { start: sevenTokens.indexOf('<dc:format>'), end: sevenTokens.indexOf('</rdf:Description>') },
      value: { kind: 'text', text: 'a', language: undefined },
    },
  ]);

  it('reads a packet of exactly maxXmpTokens tokens and throws ResourceLimitError one token past it', () => {
    expect([limitReason(sevenTokens, { maxXmpTokens: 7 }), limitReason(sevenTokens, { maxXmpTokens: 6 })]).toStrictEqual([sevenTokensRead, 'max-xmp-tokens']);
  });

  // Four tokens around the items: the rdf:RDF and rdf:Description start and end tags; each empty-element item is one token.
  const items = (count: number): string => `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p">${'<p:x/>'.repeat(count)}</rdf:Description></rdf:RDF>`;

  it('reads 160,000 tokens by default and throws ResourceLimitError at 160,001', () => {
    const first = items(0).indexOf('</rdf:Description>');
    const read = unwrapped(
      Array.from({ length: 159_996 }, (_, index) => ({
        namespace: 'urn:p',
        localName: 'x',
        form: 'element' as const,
        span: { start: first + 6 * index, end: first + 6 * index + 6 },
        value: { kind: 'text' as const, text: '', language: undefined },
      })),
      [{ code: 'duplicate-property', detail: 'urn:px occurs more than once' }],
    );
    expect([limitReason(items(159_996)), limitReason(items(159_997))]).toStrictEqual([read, 'max-xmp-tokens']);
  }, 60_000);

  // rdf:RDF and rdf:Description are the first two levels.
  const nested = (depth: number): string =>
    `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p">${'<p:a>'.repeat(depth - 2)}${'</p:a>'.repeat(depth - 2)}</rdf:Description></rdf:RDF>`;

  // The limit counts elements with start and end tags, so an empty-element tag inside the 64th level reads.
  const emptyInside = `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p">${'<p:a>'.repeat(62)}<p:b/>${'</p:a>'.repeat(62)}</rdf:Description></rdf:RDF>`;

  // The one property, p:a, holds the levels below it and so is opaque.
  const outerLevel = (text: string): XmpReadResult =>
    unwrapped([
      {
        namespace: 'urn:p',
        localName: 'a',
        form: 'element',
        span: { start: text.indexOf('<p:a>'), end: text.indexOf('</rdf:Description>') },
        value: { kind: 'opaque' },
      },
    ]);

  it('reads 64 nested elements and throws ResourceLimitError at 65', () => {
    expect([limitReason(nested(64)), limitReason(emptyInside), limitReason(nested(65))]).toStrictEqual([
      outerLevel(nested(64)),
      outerLevel(emptyInside),
      'xmp-depth',
    ]);
  });

  // The namespace declaration is one of the element's attributes.
  const attributes = (count: number): string =>
    `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p" ${Array.from({ length: count - 1 }, (_, index) => `p:a${String(index)}="1"`).join(' ')}/></rdf:RDF>`;

  it('reads 256 attributes on one element and throws ResourceLimitError at 257', () => {
    const text = attributes(256);
    const read = unwrapped(
      Array.from({ length: 255 }, (_, index) => {
        const attribute = `p:a${String(index)}="1"`;
        const start = text.indexOf(` ${attribute}`) + 1;
        return {
          namespace: 'urn:p',
          localName: `a${String(index)}`,
          form: 'attribute' as const,
          span: { start, end: start + attribute.length },
          value: { kind: 'text' as const, text: '1', language: undefined },
        };
      }),
    );
    expect([limitReason(text), limitReason(attributes(257))]).toStrictEqual([read, 'xmp-attributes']);
  });

  // Levels of p:a around one more element, which is the 65th level when `around` is 62.
  const nestedAround = (around: number, inner: string): string =>
    `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p">${'<p:a>'.repeat(around)}${inner}${'</p:a>'.repeat(around)}</rdf:Description></rdf:RDF>`;
  // 256 attributes, the namespace declaration among them, then `rest` inside the same start tag, and `content` inside the element.
  const attributesThen = (rest: string, content: string): string =>
    `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p" ${Array.from({ length: 255 }, (_, index) => `p:a${String(index)}="1"`).join(' ')} ${rest}>${content}</rdf:Description></rdf:RDF>`;

  // Each limit is checked before the token, level or attribute past it is read, so neither that item nor what follows it can turn the refusal into another one.
  it.each([
    ['a token past the limit, before an unbound prefix', '<a><z:b/></a>', 1, 'max-xmp-tokens'],
    ['a token past the limit that is itself malformed', '<a><b x="&bad;"/></a>', 1, 'max-xmp-tokens'],
    ['character data past the limit with an undefined entity', '<a>&bad;</a>', 1, 'max-xmp-tokens'],
    ['an invalid character where the token past the limit starts', '<a>\u0001</a>', 1, 'max-xmp-tokens'],
    ['a 65th level whose prefix is unbound', nestedAround(62, '<z:a></z:a>'), undefined, 'xmp-depth'],
    ['a 65th level holding an undefined entity', nestedAround(62, '<p:a>&bad;</p:a>'), undefined, 'xmp-depth'],
    ['a 65th level whose start tag holds an undefined entity', nestedAround(62, '<p:a x="&bad;"></p:a>'), undefined, 'xmp-depth'],
    ['a 257th attribute with an undefined entity', attributesThen('p:b="&bad;"', ''), undefined, 'xmp-attributes'],
    ['a 257th attribute without a value', attributesThen('p:b', ''), undefined, 'xmp-attributes'],
    ['a 257th attribute before an unbound prefix', attributesThen('p:b="1"', '<z:c/>'), undefined, 'xmp-attributes'],
  ] as const)('throws ResourceLimitError for %s', (_name, text, maxXmpTokens, reason) => {
    expect(limitReason(text, maxXmpTokens === undefined ? {} : { maxXmpTokens })).toBe(reason);
  });

  // An empty-element tag opens no level, so one at the 65th level is read, and its own error is the one reported.
  it('reports the error of an empty-element tag at the 65th level rather than the depth limit', () => {
    expect(limitReason(nestedAround(62, '<p:a x="&bad;"/>'))).toStrictEqual({ ok: false, reason: 'undefined-entity' });
  });

  it('reads a packet of exactly maxXmpBytes bytes and throws ResourceLimitError one byte past it, before decoding', () => {
    const bytes = encode(sevenTokens);
    // An undecodable byte after the packet: refused for its length, not for its encoding.
    const undecodable = Uint8Array.from([...bytes, 0xff]);
    expect([
      limitReason(sevenTokens, { maxXmpBytes: bytes.length }),
      limitReason(sevenTokens, { maxXmpBytes: bytes.length - 1 }),
      readXmp(undecodable, { maxXmpBytes: bytes.length + 1 }),
    ]).toStrictEqual([sevenTokensRead, 'max-xmp-bytes', { ok: false, reason: 'undecodable' }]);
    expect(() => readXmp(undecodable, { maxXmpBytes: bytes.length })).toThrow(
      expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-xmp-bytes' }),
    );
  });

  // White space after the root element is read without making a token.
  const padded = (length: number): string => `${sevenTokens}${' '.repeat(length - sevenTokens.length)}`;

  it('reads 16 MiB by default and throws ResourceLimitError at one byte more', () => {
    expect([limitReason(padded(16 * 1024 * 1024)), limitReason(padded(16 * 1024 * 1024 + 1))]).toStrictEqual([sevenTokensRead, 'max-xmp-bytes']);
  }, 60_000);

  it.each([0, -1, 1.5, Number.NaN, 536_870_889])('refuses maxXmpBytes %d before reading', maxXmpBytes => {
    expect(() => readXmp(encode(sevenTokens), { maxXmpBytes })).toThrow(InvalidArgumentError);
  });

  it('refuses a null limit rather than reading it as absent', () => {
    // @ts-expect-error A caller without type checking can pass null.
    expect(() => readXmp(encode(sevenTokens), { maxXmpTokens: null })).toThrow(InvalidArgumentError);
    // @ts-expect-error A caller without type checking can pass null.
    expect(() => readXmp(encode(sevenTokens), { maxXmpBytes: null })).toThrow(InvalidArgumentError);
  });

  it('accepts maxXmpBytes up to 536,870,888, the longest string every runtime holds', () => {
    expect(readXmp(encode(sevenTokens), { maxXmpBytes: 536_870_888 })).toStrictEqual(sevenTokensRead);
  });

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NaN])('refuses maxXmpTokens %d before reading', maxXmpTokens => {
    expect(() => readXmp(encode(sevenTokens), { maxXmpTokens })).toThrow(InvalidArgumentError);
  });
});
