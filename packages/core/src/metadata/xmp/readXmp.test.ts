import type { ResourceLimitReason } from '../../error/resourceLimitError.ts';
import type { ReadXmp, ReadXmpOptions, XmpFinding, XmpProperty, XmpReadResult, XmpStructField, XmpValue } from './readXmp.ts';
import type { XmlSpan } from './xmlTokenizer.ts';

import { describe, expect, it, onTestFinished } from 'vitest';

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

// What lexing `text` and building its tree charges: its bytes, 128 for each token and each attribute, and 384 for each element.
const lexed = (text: string, counts: { readonly tokens: number; readonly attributes: number; readonly elements: number }): number =>
  new TextEncoder().encode(text).length + 128 * (counts.tokens + counts.attributes) + 384 * counts.elements;

// The work parseXmp charges: what `lexed` counts, one step per namespace binding it stores in a scope, and one per character of a key it hashes to find duplicate properties.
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

// A structure field holding simple text.
const textField = (namespace: string, localName: string, text: string, language?: string): XmpStructField => ({
  namespace,
  localName,
  value: { kind: 'text', text, language },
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
            { kind: 'text', text: 'Title', language: 'x-default' },
            { kind: 'text', text: '題', language: 'ja' },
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
            { kind: 'text', text: 'A', language: undefined },
            { kind: 'text', text: 'B', language: undefined },
          ],
        },
      ],
      ['http://ns.adobe.com/xap/1.0/CreateDate', 'element', { kind: 'text', text: '2024-01-01T00:00:00Z', language: undefined }],
      [
        'http://ns.adobe.com/xap/1.0/Thumbnails',
        'element',
        {
          kind: 'array',
          type: 'Alt',
          items: [
            {
              kind: 'struct',
              fields: [{ namespace: 'http://ns.adobe.com/xap/1.0/', localName: 'width', value: { kind: 'text', text: '1', language: undefined } }],
              language: undefined,
            },
          ],
        },
      ],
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

  it('reports anything after the packet trailer other than white space or NUL padding, at its byte offset', () => {
    // é and the byte-order mark in the header take more bytes in UTF-8 than code units in the decoded text, so a text offset would differ.
    const first = packet(`<rdf:Description rdf:about="" ${PDF} pdf:Producer="é"/>`);
    const trailerEnd = new TextEncoder().encode(first).length;
    const trailing = (residue: string): ReadonlyArray<readonly [string, ReadonlyArray<string> | null]> | string => {
      const result = read(`${first}${residue}`);
      return result.ok ? result.packet.findings.map(finding => [finding.code, finding.detail.match(/\d+/gu)] as const) : result.reason;
    };
    const bare = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF ${RDF}><rdf:Description rdf:about="" ${PDF} pdf:Producer="B"/></rdf:RDF></x:xmpmeta>`;
    expect([trailing(''), trailing(' \t\r\n\u{0}\u{0}'), trailing('\u{C}'), trailing('\u{A0}'), trailing(' \u{0}\nx'), trailing(`\n${bare}`)]).toStrictEqual([
      [],
      [],
      [['extra-xmp-packet', [String(trailerEnd)]]],
      [['extra-xmp-packet', [String(trailerEnd)]]],
      [['extra-xmp-packet', [String(trailerEnd + 3)]]],
      [['extra-xmp-packet', [String(trailerEnd + 1)]]],
    ]);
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
    const text = packet(`<rdf:Description xmlns:p="${uri}">${names.map(name => `<p:${name}/>`).join('')}<p:a0/></rdf:Description>`);
    const { result, steps } = work(text);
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
      // The wrapper's two processing instructions, and start and end tags of three elements around the properties.
      steps: lexed(text, { tokens: 2 + 6 + 1001, attributes: 3, elements: 3 + 1001 }) + 3 + uri.length + localCharacters,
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
    const text = `${open}<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p" xmlns:n0_0="urn:inner"><p:v>${leaves}</p:v><n0_0:x/><n59_255:y/></rdf:Description></rdf:RDF>${close}`;
    const { result, steps } = work(text);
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
      steps:
        lexed(text, { tokens: 2 * 63 + 1002, attributes: 60 * 256 + 3 + 1000, elements: 63 + 1002 }) +
        60 * 256 +
        3 +
        1000 +
        'urn:p'.length +
        'urn:inner'.length +
        'urn:59_255'.length +
        3,
    });
  });

  it('charges a token, an attribute and an element before reading or building them', () => {
    const text = '<a b="1"><c/></a>';
    // The bytes, then for the start tag its token, its attribute and its element, then the token and the element of the empty tag, and the token of the end tag; the packet is refused then, since it has no rdf:RDF.
    const charges = [text.length, 128, 128, 384, 128, 384, 128];
    const totals = charges.map((_, index) => charges.slice(0, index + 1).reduce((sum, charge) => sum + charge, 0));
    // The work counted when a budget one step short of each total refuses.
    const refusedAt = totals.map(total => {
      const budget = new WorkBudget(total - 1, 'max-processed-bytes', 'exhausted');
      expect(() => parseXmp(new TextEncoder().encode(text), DEFAULT_XML_LIMITS.maxTokens, budget)).toThrow(ResourceLimitError);
      return budget.used;
    });
    expect(refusedAt).toStrictEqual(totals);
    expect(work(text)).toStrictEqual({ result: { ok: false, reason: 'no-rdf' }, steps: totals.at(-1) });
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
      ['http://purl.org/dc/elements/1.1/subject', 'element', { kind: 'array', type: 'Bag', items: [{ kind: 'text', text: 'a', language: 'fr' }] }],
    ]);
  });

  // XMP Part 1 7.6: a structure as a nested rdf:Description holding its fields as attributes and elements, as rdf:parseType="Resource" (RDF/XML Syntax 2.11), and as attributes of an empty property element (RDF/XML Syntax 2.12); fields of one local name in two namespaces stay apart.
  it('reads each form of a structure with its fields in document order, and an empty one', () => {
    const text = packet(
      '<rdf:Description rdf:about="" xmlns:p="urn:p" xmlns:q="urn:q">' +
        '<p:described><rdf:Description q:f="1" p:f="2"><q:f>3</q:f><p:g>4</p:g></rdf:Description></p:described>' +
        '<p:resource rdf:parseType="Resource"><q:f>1</q:f><p:f>2</p:f></p:resource>' +
        '<p:attributes q:f="1" p:f="2"/>' +
        '<p:emptyResource rdf:parseType="Resource"/>' +
        '<p:emptyDescription><rdf:Description/></p:emptyDescription>' +
        '<p:empty/>' +
        '</rdf:Description>',
    );
    expect(summary(text)).toStrictEqual([
      [
        'urn:pdescribed',
        'element',
        {
          kind: 'struct',
          fields: [textField('urn:q', 'f', '1'), textField('urn:p', 'f', '2'), textField('urn:q', 'f', '3'), textField('urn:p', 'g', '4')],
          language: undefined,
        },
      ],
      ['urn:presource', 'element', { kind: 'struct', fields: [textField('urn:q', 'f', '1'), textField('urn:p', 'f', '2')], language: undefined }],
      ['urn:pattributes', 'element', { kind: 'struct', fields: [textField('urn:q', 'f', '1'), textField('urn:p', 'f', '2')], language: undefined }],
      ['urn:pemptyResource', 'element', { kind: 'struct', fields: [], language: undefined }],
      ['urn:pemptyDescription', 'element', { kind: 'struct', fields: [], language: undefined }],
      ['urn:pempty', 'element', { kind: 'text', text: '', language: undefined }],
    ]);
  });

  // XMP Part 1 6: an array item and a field may hold a value of any kind.
  // An empty rdf:li whose attributes are all fields is a structure, as an empty property element is (RDF/XML Syntax 2.12).
  it('reads arrays and structures nested in each other, URI items and items of attribute fields', () => {
    const text = packet(
      '<rdf:Description rdf:about="" xmlns:p="urn:p">' +
        '<p:nested rdf:parseType="Resource"><p:list><rdf:Seq><rdf:li>a</rdf:li><rdf:li rdf:resource="urn:b"/></rdf:Seq></p:list><p:inner p:f="c"/></p:nested>' +
        '<p:matrix><rdf:Seq><rdf:li><rdf:Seq><rdf:li>1</rdf:li><rdf:li>2</rdf:li></rdf:Seq></rdf:li><rdf:li><rdf:Bag/></rdf:li></rdf:Seq></p:matrix>' +
        '<p:fieldItems><rdf:Bag><rdf:li p:q="x"/></rdf:Bag></p:fieldItems>' +
        '</rdf:Description>',
    );
    expect(summary(text)).toStrictEqual([
      [
        'urn:pnested',
        'element',
        {
          kind: 'struct',
          fields: [
            {
              namespace: 'urn:p',
              localName: 'list',
              value: {
                kind: 'array',
                type: 'Seq',
                items: [
                  { kind: 'text', text: 'a', language: undefined },
                  { kind: 'uri', uri: 'urn:b' },
                ],
              },
            },
            { namespace: 'urn:p', localName: 'inner', value: { kind: 'struct', fields: [textField('urn:p', 'f', 'c')], language: undefined } },
          ],
          language: undefined,
        },
      ],
      [
        'urn:pmatrix',
        'element',
        {
          kind: 'array',
          type: 'Seq',
          items: [
            {
              kind: 'array',
              type: 'Seq',
              items: [
                { kind: 'text', text: '1', language: undefined },
                { kind: 'text', text: '2', language: undefined },
              ],
            },
            { kind: 'array', type: 'Bag', items: [] },
          ],
        },
      ],
      ['urn:pfieldItems', 'element', { kind: 'array', type: 'Bag', items: [{ kind: 'struct', fields: [textField('urn:p', 'q', 'x')], language: undefined }] }],
    ]);
  });

  it('gives a structure and each of its fields the xml:lang in effect for it', () => {
    const text = packet(
      '<rdf:Description rdf:about="" xmlns:p="urn:p" xml:lang="de">' +
        '<p:own xml:lang="en" rdf:parseType="Resource"><p:f>a</p:f><p:g xml:lang="fr">b</p:g></p:own>' +
        '<p:inherited p:f="c"/>' +
        '<p:described xml:lang="en"><rdf:Description xml:lang="fr" p:f="g"/></p:described>' +
        '<p:alt><rdf:Alt><rdf:li xml:lang="x-default" rdf:parseType="Resource"><p:f>d</p:f></rdf:li><rdf:li xml:lang="ja"><rdf:Description p:f="e"/></rdf:li></rdf:Alt></p:alt>' +
        '</rdf:Description>',
    );
    expect(summary(text)).toStrictEqual([
      ['urn:pown', 'element', { kind: 'struct', fields: [textField('urn:p', 'f', 'a', 'en'), textField('urn:p', 'g', 'b', 'fr')], language: 'en' }],
      ['urn:pinherited', 'element', { kind: 'struct', fields: [textField('urn:p', 'f', 'c', 'de')], language: 'de' }],
      ['urn:pdescribed', 'element', { kind: 'struct', fields: [textField('urn:p', 'f', 'g', 'fr')], language: 'en' }],
      [
        'urn:palt',
        'element',
        {
          kind: 'array',
          type: 'Alt',
          items: [
            { kind: 'struct', fields: [textField('urn:p', 'f', 'd', 'x-default')], language: 'x-default' },
            { kind: 'struct', fields: [textField('urn:p', 'f', 'e', 'ja')], language: 'ja' },
          ],
        },
      ],
    ]);
  });

  // XMP Part 1 7.5–7.8: only simple text, a URI given by rdf:resource alone on an empty element, an array of rdf:li items and a structure are read, and only when every item and field in them is; a qualified value and anything else is kept as opaque.
  it.each([
    ['an array with an item that is not rdf:li', '<dc:subject><rdf:Bag><dc:x>a</dc:x></rdf:Bag></dc:subject>'],
    ['an array item with nested elements', '<dc:subject><rdf:Bag><rdf:li><dc:x>a</dc:x></rdf:li></rdf:Bag></dc:subject>'],
    ['an array beside text', '<dc:subject>text<rdf:Bag><rdf:li>a</rdf:li></rdf:Bag></dc:subject>'],
    ['a resource with text', '<dc:subject rdf:resource="urn:x">text</dc:subject>'],
    ['a resource with another attribute', '<dc:subject rdf:resource="urn:x" dc:other="y"/>'],
    ['a qualified value', '<dc:subject rdf:parseType="Resource"><rdf:value>v</rdf:value><dc:q>x</dc:q></dc:subject>'],
    ['a qualified value in an rdf:Description', '<dc:subject><rdf:Description><rdf:value>v</rdf:value><dc:q>x</dc:q></rdf:Description></dc:subject>'],
    [
      'a structure with a qualified field',
      '<dc:subject rdf:parseType="Resource"><dc:x>a</dc:x><dc:y rdf:parseType="Resource"><rdf:value>b</rdf:value></dc:y></dc:subject>',
    ],
    [
      'an array of structures with one qualified item',
      '<dc:subject><rdf:Bag><rdf:li rdf:parseType="Resource"><dc:x>a</dc:x></rdf:li><rdf:li><rdf:Description><rdf:value>b</rdf:value><dc:q>x</dc:q></rdf:Description></rdf:li></rdf:Bag></dc:subject>',
    ],
    ['an array item with a qualifier and text', '<dc:subject><rdf:Bag><rdf:li dc:q="x">a</rdf:li></rdf:Bag></dc:subject>'],
    ['a nested rdf:Description with rdf:about', '<dc:subject><rdf:Description rdf:about="urn:x" dc:x="a"/></dc:subject>'],
    ['a nested rdf:Description with rdf:nodeID', '<dc:subject><rdf:Description rdf:nodeID="n" dc:x="a"/></dc:subject>'],
    ['a nested rdf:Description with text', '<dc:subject><rdf:Description>text<dc:x>a</dc:x></rdf:Description></dc:subject>'],
    ['two nested rdf:Description elements', '<dc:subject><rdf:Description dc:x="a"/><rdf:Description dc:y="b"/></dc:subject>'],
    ['a literal', '<dc:subject rdf:parseType="Literal"><dc:x>a</dc:x></dc:subject>'],
    ['a structure beside text', '<dc:subject rdf:parseType="Resource">text<dc:x>a</dc:x></dc:subject>'],
    ['a field attribute beside rdf:parseType', '<dc:subject rdf:parseType="Resource" dc:x="a"/>'],
    ['a field attribute on an element with text', '<dc:subject dc:x="a">text</dc:subject>'],
    ['a field in no namespace', '<dc:subject rdf:parseType="Resource"><x>a</x></dc:subject>'],
    ['an attribute in no namespace', '<dc:subject x="a"/>'],
    ['an array whose container carries an attribute', '<dc:subject><rdf:Bag dc:q="x"><rdf:li>a</rdf:li></rdf:Bag></dc:subject>'],
    [
      'an array item with a qualifier holding an array',
      '<dc:subject><rdf:Bag><rdf:li dc:q="x"><rdf:Seq><rdf:li>a</rdf:li></rdf:Seq></rdf:li></rdf:Bag></dc:subject>',
    ],
    [
      'a literal array item holding an array',
      '<dc:subject><rdf:Bag><rdf:li rdf:parseType="Literal"><rdf:Seq><rdf:li>a</rdf:li></rdf:Seq></rdf:li></rdf:Bag></dc:subject>',
    ],
    [
      'an array item with rdf:resource holding an array',
      '<dc:subject><rdf:Bag><rdf:li rdf:resource="urn:x"><rdf:Seq><rdf:li>a</rdf:li></rdf:Seq></rdf:li></rdf:Bag></dc:subject>',
    ],
    [
      'a structure field with a qualifier holding an array',
      '<dc:subject rdf:parseType="Resource"><dc:f dc:q="x"><rdf:Seq><rdf:li>a</rdf:li></rdf:Seq></dc:f></dc:subject>',
    ],
  ])('keeps %s as opaque', (_name, property) => {
    expect(summary(packet(`<rdf:Description rdf:about="" ${DC}>${property}</rdf:Description>`))).toStrictEqual([
      ['http://purl.org/dc/elements/1.1/subject', 'element', { kind: 'opaque' }],
    ]);
  });

  // RDF/XML Syntax 2.17: rdf:ID on a property element names the statement, and xml:space and xml:base describe the content, so the value is still the array.
  // rdf:parseType="Resource" and a field attribute beside element content are not RDF/XML an XMP writer produces; the array they hold is read, as the metadata mapping reads it.
  it.each([
    ['rdf:ID', 'rdf:ID="t1"'],
    ['rdf:parseType="Resource"', 'rdf:parseType="Resource"'],
    ['a field attribute', 'dc:q="x"'],
    ['xml:space', 'xml:space="preserve"'],
    ['xml:base', 'xml:base="urn:b"'],
  ])('reads an array whose property element carries %s', (_name, attribute) => {
    const property = `<dc:subject ${attribute}><rdf:Seq><rdf:li>a</rdf:li><rdf:li xml:lang="fr">b</rdf:li></rdf:Seq></dc:subject>`;
    expect(summary(packet(`<rdf:Description rdf:about="" ${DC}>${property}</rdf:Description>`))).toStrictEqual([
      [
        'http://purl.org/dc/elements/1.1/subject',
        'element',
        {
          kind: 'array',
          type: 'Seq',
          items: [
            { kind: 'text', text: 'a', language: undefined },
            { kind: 'text', text: 'b', language: 'fr' },
          ],
        },
      ],
    ]);
  });

  it('keeps a change a caller makes to an opaque value out of every later read', () => {
    const text = packet(`<rdf:Description rdf:about="" ${DC}><dc:subject rdf:parseType="Literal">a</dc:subject></rdf:Description>`);
    const value = properties(text)[0]?.value ?? {};
    // A shared value the change reached is put back, so that a failure here does not spread to other tests.
    onTestFinished(() => {
      Reflect.set(value, 'kind', 'opaque');
    });
    Reflect.set(value, 'kind', 'text');
    expect(summary(text)).toStrictEqual([['http://purl.org/dc/elements/1.1/subject', 'element', { kind: 'opaque' }]]);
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

  // Levels of structures written with rdf:parseType="Resource" below rdf:RDF and rdf:Description, around an empty-element structure one level deeper.
  const structChain = (levels: number): string =>
    `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p">${'<p:a rdf:parseType="Resource">'.repeat(levels)}<p:b p:c="1"/>${'</p:a>'.repeat(levels)}</rdf:Description></rdf:RDF>`;

  it('reads structures nested to the 64th level and throws ResourceLimitError at 65', () => {
    const text = structChain(62);
    let value: XmpValue = {
      kind: 'struct',
      fields: [{ namespace: 'urn:p', localName: 'b', value: { kind: 'struct', fields: [textField('urn:p', 'c', '1')], language: undefined } }],
      language: undefined,
    };
    for (let level = 1; level < 62; level++) {
      value = { kind: 'struct', fields: [{ namespace: 'urn:p', localName: 'a', value }], language: undefined };
    }
    const read = unwrapped([
      { namespace: 'urn:p', localName: 'a', form: 'element', span: { start: text.indexOf('<p:a'), end: text.indexOf('</rdf:Description>') }, value },
    ]);
    expect([limitReason(text), limitReason(structChain(63))]).toStrictEqual([read, 'xmp-depth']);
  });

  // The namespace declaration is on rdf:Description, so every attribute of the structure is a field.
  const fieldAttributes = (count: number): string =>
    `<rdf:RDF ${RDF}><rdf:Description xmlns:p="urn:p"><p:s ${Array.from({ length: count }, (_, index) => `p:f${String(index)}="${String(index)}"`).join(' ')}/></rdf:Description></rdf:RDF>`;

  it('reads a structure of 256 attribute fields and throws ResourceLimitError at 257', () => {
    const text = fieldAttributes(256);
    const read = unwrapped([
      {
        namespace: 'urn:p',
        localName: 's',
        form: 'element',
        span: { start: text.indexOf('<p:s'), end: text.indexOf('</rdf:Description>') },
        value: {
          kind: 'struct',
          fields: Array.from({ length: 256 }, (_, index) => textField('urn:p', `f${String(index)}`, String(index))),
          language: undefined,
        },
      },
    ]);
    expect([limitReason(text), limitReason(fieldAttributes(257))]).toStrictEqual([read, 'xmp-attributes']);
  });

  // The shape Adobe Illustrator writes its thumbnail in (XMP Part 2, xmp:Thumbnails and the Thumbnail structure of xmpGImg), with the base64 image broken into lines of 76 characters by character references, as RFC 2045 6.8 has it.
  it('reads an Illustrator thumbnail and history as structures', () => {
    const lines = [
      '/9j/4AAQSkZJRgABAgEASABIAAD/7QAsUGhvdG9zaG9wIDMuMAA4QklNA+0AAAAAABAASAAAAAEA',
      'AQBIAAAAAQAB/+4ADkFkb2JlAGTAAAAAAf/bAIQABgQEBAUEBgUFBgkGBQYJCwgGBggLDAoKCwoK',
      'DBAMDAwMDAwQDA4PEA8ODBMTFBQTExwbGxscHx8fHx8fHx8fHwEHBwcNDA0YEBAYGhURFRofHx8f',
      'Hx8f',
    ];
    const text = [
      '<?xpacket begin="\u{FEFF}" id="W5M0MpCehiHzreSzNTczkc9d"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 9.1-c001">',
      `   <rdf:RDF ${RDF}>`,
      '      <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpGImg="http://ns.adobe.com/xap/1.0/g/img/">',
      '         <xmp:CreatorTool>Adobe Illustrator 28.0 (Macintosh)</xmp:CreatorTool>',
      '         <xmp:Thumbnails>',
      '            <rdf:Alt>',
      '               <rdf:li rdf:parseType="Resource">',
      '                  <xmpGImg:width>256</xmpGImg:width>',
      '                  <xmpGImg:height>140</xmpGImg:height>',
      '                  <xmpGImg:format>JPEG</xmpGImg:format>',
      `                  <xmpGImg:image>${lines.join('&#xA;')}</xmpGImg:image>`,
      '               </rdf:li>',
      '            </rdf:Alt>',
      '         </xmp:Thumbnails>',
      '      </rdf:Description>',
      '      <rdf:Description rdf:about="" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">',
      '         <xmpMM:History>',
      '            <rdf:Seq>',
      '               <rdf:li rdf:parseType="Resource">',
      '                  <stEvt:action>created</stEvt:action>',
      '                  <stEvt:instanceID>xmp.iid:1</stEvt:instanceID>',
      '               </rdf:li>',
      '               <rdf:li rdf:parseType="Resource">',
      '                  <stEvt:action>saved</stEvt:action>',
      '                  <stEvt:changed>/</stEvt:changed>',
      '               </rdf:li>',
      '            </rdf:Seq>',
      '         </xmpMM:History>',
      '      </rdf:Description>',
      '   </rdf:RDF>',
      '</x:xmpmeta>',
      '<?xpacket end="w"?>',
    ].join('\n');
    const IMG = 'http://ns.adobe.com/xap/1.0/g/img/';
    const EVT = 'http://ns.adobe.com/xap/1.0/sType/ResourceEvent#';
    // Spans are byte offsets, and the wrapper's byte-order mark is three bytes in UTF-8.
    const span = (name: string): XmlSpan => ({
      start: encode(text.slice(0, text.indexOf(`<${name}>`))).length,
      end: encode(text.slice(0, text.indexOf(`</${name}>`) + `</${name}>`.length)).length,
    });
    expect(readXmp(encode(text))).toStrictEqual({
      ok: true,
      packet: {
        encoding: 'utf8',
        wrapper: { begin: true, end: 'w' },
        subject: '',
        properties: [
          {
            namespace: 'http://ns.adobe.com/xap/1.0/',
            localName: 'CreatorTool',
            form: 'element',
            span: span('xmp:CreatorTool'),
            value: { kind: 'text', text: 'Adobe Illustrator 28.0 (Macintosh)', language: undefined },
          },
          {
            namespace: 'http://ns.adobe.com/xap/1.0/',
            localName: 'Thumbnails',
            form: 'element',
            span: span('xmp:Thumbnails'),
            value: {
              kind: 'array',
              type: 'Alt',
              items: [
                {
                  kind: 'struct',
                  fields: [
                    textField(IMG, 'width', '256'),
                    textField(IMG, 'height', '140'),
                    textField(IMG, 'format', 'JPEG'),
                    textField(IMG, 'image', lines.join('\n')),
                  ],
                  language: undefined,
                },
              ],
            },
          },
          {
            namespace: 'http://ns.adobe.com/xap/1.0/mm/',
            localName: 'History',
            form: 'element',
            span: span('xmpMM:History'),
            value: {
              kind: 'array',
              type: 'Seq',
              items: [
                { kind: 'struct', fields: [textField(EVT, 'action', 'created'), textField(EVT, 'instanceID', 'xmp.iid:1')], language: undefined },
                { kind: 'struct', fields: [textField(EVT, 'action', 'saved'), textField(EVT, 'changed', '/')], language: undefined },
              ],
            },
          },
        ],
        findings: [],
      },
    });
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
