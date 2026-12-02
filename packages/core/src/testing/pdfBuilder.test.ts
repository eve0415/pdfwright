import type { BuildPdfOptions, TestObjectStream, TestSection } from './pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { pdfReference, pdfString } from '../object/pdfObject.ts';

import { BuildPdfError } from './buildPdfError.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from './pdfBuilder.ts';

const CATALOG = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };
const PAGES = { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' };

describe('Latin-1 text and bytes', () => {
  it('maps every byte to the character of the same code and back', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, index) => 255 - index);
    const text = latin1Text(bytes);
    expect([text.length, text.codePointAt(0), text.codePointAt(255)]).toStrictEqual([256, 0xff, 0]);
    expect(latin1Bytes(text)).toStrictEqual(bytes);
  });

  it.each([
    ['the first character above Latin-1', 'Ā'],
    ['an en dash', 'a–b'],
    ['an astral character', 'x\u{1F600}'],
  ])('refuses %s', (_, text) => {
    expect(() => latin1Bytes(text)).toThrow(BuildPdfError);
    expect(() => latin1Bytes(text)).toThrow(expect.objectContaining({ buildReason: 'not-latin1' }));
  });

  it('writes a Latin-1 stream body with a Length that counts its bytes, and refuses a body it cannot write', () => {
    const pdf = buildPdf([{ xref: 'classic', objects: [CATALOG, PAGES, { number: 3, body: streamBody('', 'été') }], trailer: '/Root 1 0 R' }]);
    expect([pdf.bytes.length, pdf.text.includes('/Length 3>>\nstream\nété\nendstream')]).toStrictEqual([pdf.text.length, true]);
    const unwritable = () => buildPdf([{ xref: 'classic', objects: [CATALOG, PAGES, { number: 3, body: streamBody('', '–') }] }]);
    expect(unwritable).toThrow(BuildPdfError);
    expect(unwritable).toThrow(expect.objectContaining({ buildReason: 'not-latin1' }));
  });
});

// An original hybrid section whose highest object number is `highest`.
const hybridUpTo = (highest: number): TestSection => ({ xref: 'hybrid', objects: [CATALOG, { number: highest, body: 'null' }], xrefStreamNumber: 2 });

describe('sections the builder refuses', () => {
  const member = { number: 4, body: '(member)' };
  it.each([
    [
      'object streams under a classic table',
      { xref: 'classic', objects: [CATALOG], objectStreams: [{ number: 3, members: [member] }] },
      'classic-object-streams',
    ],
    ['object number 0', { xref: 'classic', objects: [{ number: 0, body: 'null' }] }, 'cross-reference-entry'],
    ['a fractional object number', { xref: 'classic', objects: [{ number: 1.5, body: 'null' }] }, 'cross-reference-entry'],
    ['a generation above 65535', { xref: 'classic', objects: [{ number: 1, generation: 65_536, body: 'null' }] }, 'cross-reference-entry'],
    ['a negative generation', { xref: 'stream', objects: [{ number: 1, generation: -1, body: 'null' }] }, 'cross-reference-entry'],
    [
      'an object-stream member numbered 0',
      { xref: 'stream', objects: [CATALOG], objectStreams: [{ number: 3, members: [{ number: 0, body: 'null' }] }] },
      'cross-reference-entry',
    ],
    ['a cross-reference stream numbered like an object', { xref: 'stream', objects: [CATALOG, PAGES], xrefStreamNumber: 2 }, 'xref-stream-number'],
    [
      'a cross-reference stream numbered like an object-stream member',
      { xref: 'stream', objects: [CATALOG], objectStreams: [{ number: 3, members: [member] }], xrefStreamNumber: 4 },
      'xref-stream-number',
    ],
    ['a cross-reference stream number on a classic section', { xref: 'classic', objects: [CATALOG], xrefStreamNumber: 9 }, 'xref-stream-number'],
    [
      'a cross-reference stream encoding on a classic section',
      { xref: 'classic', objects: [CATALOG], xrefStreamEncoding: 'none' },
      'classic-xref-stream-encoding',
    ],
    ['a cross-reference stream numbered 0', { xref: 'stream', objects: [CATALOG], xrefStreamNumber: 0 }, 'xref-stream-number'],
    ['an object numbered above 4294967295', { xref: 'stream', objects: [{ number: 2 ** 32, body: 'null' }] }, 'cross-reference-entry'],
    [
      'an object stream numbered above 4294967295',
      { xref: 'stream', objects: [CATALOG], objectStreams: [{ number: 2 ** 32, members: [member] }] },
      'cross-reference-entry',
    ],
    [
      'an object stream of 65537 members',
      {
        xref: 'stream',
        objects: [CATALOG],
        objectStreams: [{ number: 3, members: Array.from({ length: 65_537 }, (_, index) => ({ number: 4 + index, body: 'null' })) }],
      },
      'cross-reference-entry',
    ],
    ['a cross-reference stream numbered above 4294967295', { xref: 'stream', objects: [CATALOG], xrefStreamNumber: 2 ** 32 }, 'xref-stream-number'],
    [
      'a default cross-reference stream number above 4294967295',
      { xref: 'stream', objects: [CATALOG, { number: 2 ** 32 - 1, body: 'null' }] },
      'xref-stream-number',
    ],
  ] as const)('refuses %s', (_, section, reason) => {
    expect(() => buildPdf([section])).toThrow(BuildPdfError);
    expect(() => buildPdf([section])).toThrow(expect.objectContaining({ buildReason: reason }));
  });

  it('accepts generation 65535, a number repeated within a section, and a later section reusing the stream number', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [CATALOG, { number: 9, generation: 65_535, body: '(free soon)' }],
        objectStreams: [{ number: 3, members: [{ number: 9, body: '(member)' }] }],
        xrefStreamNumber: 10,
      },
      { xref: 'stream', objects: [{ number: 10, body: '(reused)' }], xrefStreamNumber: 11 },
    ]);
    expect(pdf.text.includes('9 65535 obj\n(free soon)\nendobj')).toBe(true);
    expect(pdf.offsets.get(10)).toBe(pdf.text.lastIndexOf('10 0 obj\n(reused)'));
  });

  it('indexes object stream 4294967295 and its member 65535, the largest a W[1 4 2] entry holds', () => {
    const members = Array.from({ length: 65_536 }, (_, index) => ({ number: 3 + index, body: 'null' }));
    const pdf = buildPdf([{ xref: 'stream', objects: [CATALOG], objectStreams: [{ number: 2 ** 32 - 1, members }], xrefStreamNumber: 2 }]);
    const section = pdf.sections[0] ?? 0;
    expect(rows(streamData(pdf.text, section))).toStrictEqual([
      [0, 0, 65_535],
      [1, pdf.offsets.get(1), 0],
      [1, section, 0],
      ...members.map((_, index) => [2, 2 ** 32 - 1, index]),
      [1, pdf.offsets.get(2 ** 32 - 1), 0],
    ]);
    expect(pdf.size).toBe(2 ** 32);
  });

  it.each([
    ['above the objects', 3, [PAGES], 4],
    ['below a later object', 3, [PAGES, { number: 4, body: '(four)' }], 5],
    ['far above the objects', 50, [PAGES], 51],
  ])('numbers a default cross-reference stream one above every number in the file, an explicit one %s included', (_, explicit, later, numbered) => {
    const pdf = buildPdf([
      { xref: 'stream', objects: [CATALOG], xrefStreamNumber: explicit, trailer: '/Root 1 0 R' },
      { xref: 'stream', objects: later, trailer: '/Root 1 0 R' },
    ]);
    expect([pdf.text.indexOf(`${String(numbered)} 0 obj\n<</Type/XRef`), pdf.size]).toStrictEqual([pdf.sections[1], numbered + 1]);
  });

  it('writes an original classic table of 65536 rows, one per number below its Size, and refuses one of 65537 before writing it', () => {
    const pdf = buildPdf([{ xref: 'classic', objects: [CATALOG, { number: 65_535, body: 'null' }], trailer: '/Root 1 0 R' }]);
    const lines = xrefLines(pdf.text, pdf.sections[0] ?? 0);
    expect([lines.slice(0, 2), lines.length - 2, pdf.size]).toStrictEqual([['xref', '0 65536'], 65_536, 65_536]);
    const refused = { xref: 'classic', objects: [CATALOG, { number: 65_536, body: 'null' }] } as const;
    expect(() => buildPdf([refused])).toThrow(BuildPdfError);
    expect(() => buildPdf([refused])).toThrow(expect.objectContaining({ buildReason: 'table-rows' }));
  });

  it('bounds the rows of an original hybrid table as of a classic one', () => {
    const pdf = buildPdf([hybridUpTo(65_535)], ORIGINAL_HYBRID);
    expect(xrefLines(pdf.text, pdf.sections[0] ?? 0).slice(0, 2)).toStrictEqual(['xref', '0 65536']);
    expect(() => buildPdf([hybridUpTo(65_536)], ORIGINAL_HYBRID)).toThrow(expect.objectContaining({ buildReason: 'table-rows' }));
  });

  it('leaves a sparse cross-reference stream unbounded, since it writes rows only for the numbers it uses', () => {
    const pdf = buildPdf([{ xref: 'stream', objects: [CATALOG, { number: 8_000_000, body: '(high)' }], trailer: '/Root 1 0 R' }]);
    const section = pdf.sections[0] ?? 0;
    expect(pdf.text.slice(section, pdf.text.indexOf('/Length', section))).toBe(
      '8000001 0 obj\n<</Type/XRef/Size 8000002/W[1 4 2]/Index[0 2 8000000 2]/Root 1 0 R',
    );
  });

  it('refuses an original hybrid section unless the options ask for that non-conforming shape', () => {
    const section = { xref: 'hybrid', objects: [CATALOG], trailer: '/Root 1 0 R' } as const;
    expect(() => buildPdf([section])).toThrow(BuildPdfError);
    expect(() => buildPdf([section])).toThrow(expect.objectContaining({ buildReason: 'original-hybrid' }));
    expect(buildPdf([section], ORIGINAL_HYBRID).text).toContain('/XRefStm ');
  });

  it('writes each section the Size of the numbers it and the sections before it use, and lists in an update only its own entries', () => {
    const pdf = buildPdf([
      { xref: 'classic', objects: [CATALOG, PAGES], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [{ number: 9, body: '(nine)' }], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [{ number: 4, body: '(four)' }], trailer: '/Root 1 0 R' },
    ]);
    expect([...pdf.text.matchAll(/\/Size (\d+)/gu)].map(match => match[1])).toStrictEqual(['3', '10', '10']);
    expect(pdf.sections.slice(1).map(section => xrefLines(pdf.text, section))).toStrictEqual([
      ['xref', '9 1', `${String(pdf.offsets.get(9)).padStart(10, '0')} 00000 n `],
      ['xref', '4 1', `${String(pdf.offsets.get(4)).padStart(10, '0')} 00000 n `],
    ]);
  });
});

// Counts reads of the free entries' numbers while building a section that lists `count` of them, so a check that compares each entry with every other shows as a count that grows faster than the list.
const freeNumberReads = (count: number): number => {
  let total = 0;
  const free = Array.from({ length: count }, (_, index) => ({
    get number(): number {
      total++;
      return 3 + index;
    },
    generation: 1,
  }));
  buildPdf([{ xref: 'stream', objects: [CATALOG, PAGES], free, trailer: '/Root 1 0 R' }]);
  return total;
};

describe('free list checks', () => {
  it('writes free generation 65535 and refuses 65536', () => {
    // ISO 32000-1:2008, 7.5.4: a free entry with generation 65535 cannot be reused.
    const section = { xref: 'classic', objects: [], free: [{ number: 1, generation: 65_535 }] } as const;
    expect(buildPdf([section]).text).toBe('%PDF-1.7\n%âãÏÓ\nxref\n0 2\n0000000001 65535 f \n0000000000 65535 f \ntrailer\n<</Size 2>>\nstartxref\n15\n%%EOF\n');
    const overLimit = () => buildPdf([{ ...section, free: [{ number: 1, generation: 65_536 }] }]);
    expect(overLimit).toThrow(BuildPdfError);
    expect(overLimit).toThrow(expect.objectContaining({ buildReason: 'free-entry' }));
  });

  it('reads each free entry a fixed number of times, so checking a list is linear in its length', () => {
    const [one = 0, two = 0, three = 0] = [256, 512, 768].map(freeNumberReads);
    expect(three - two).toBe(two - one);
  });
});

// An original classic section, a stream update with an object stream, and a hybrid update whose stream indexes a member the classic table omits.
const ORIGINAL = { xref: 'classic', objects: [CATALOG, PAGES, { number: 3, body: '(three)' }], trailer: '/Root 1 0 R' } as const satisfies TestSection;
const STREAM_UPDATE = {
  xref: 'stream',
  objects: [{ number: 3, generation: 1, body: '(three again)' }],
  objectStreams: [
    {
      number: 5,
      members: [
        { number: 4, body: '(four)' },
        { number: 6, body: '[6]' },
      ],
    },
  ],
  trailer: '/Root 1 0 R',
} as const satisfies TestSection;
// The option that lets a test write the original section as hybrid, a shape ISO 32000-1 does not allow but readers meet.
const ORIGINAL_HYBRID = { nonConforming: ['original-hybrid'] } as const satisfies BuildPdfOptions;

const HYBRID_UPDATE = {
  xref: 'hybrid',
  objects: [{ number: 7, body: '(seven)' }],
  objectStreams: [{ number: 8, members: [{ number: 9, body: '(nine)' }] }],
  trailer: '/Root 1 0 R',
} as const satisfies TestSection;
const CHAIN = [ORIGINAL, STREAM_UPDATE, HYBRID_UPDATE];

describe('built files', () => {
  const pdf = buildPdf(CHAIN, { prefix: 'JUNK', header: '%PDF-1.5' });

  it('records the offset of the newest copy of each top-level object', () => {
    expect([...pdf.offsets.keys()].toSorted((left, right) => left - right)).toStrictEqual([1, 2, 3, 5, 7, 8]);
    const headers = [...pdf.offsets].map(([number, offset]) => [number, pdf.text.slice(offset, pdf.text.indexOf('\n', offset))]);
    expect(headers.toSorted(([left], [right]) => Number(left) - Number(right))).toStrictEqual([
      [1, '1 0 obj'],
      [2, '2 0 obj'],
      [3, '3 1 obj'],
      [5, '5 0 obj'],
      [7, '7 0 obj'],
      [8, '8 0 obj'],
    ]);
  });

  it('records each section offset, links each to the one before and ends with a startxref to the newest', () => {
    const [classic, stream, hybrid] = pdf.sections;
    expect(pdf.sections).toHaveLength(3);
    expect([
      pdf.text.startsWith('xref\n', classic),
      /^\d+ 0 obj\n<<\/Type\/XRef\//u.test(pdf.text.slice(stream)),
      pdf.text.startsWith('xref\n', hybrid),
    ]).toStrictEqual([true, true, true]);
    const trailers = [...pdf.text.matchAll(/\/Prev (\d+)/gu)].map(match => Number(match[1]));
    expect(trailers).toStrictEqual([classic, stream]);
    const startxrefs = [...pdf.text.matchAll(/startxref\n(\d+)\n%%EOF\n/gu)].map(match => Number(match[1]));
    expect(startxrefs).toStrictEqual([classic, stream, hybrid]);
    expect(pdf.text.endsWith(`startxref\n${String(hybrid)}\n%%EOF\n`)).toBe(true);
  });

  // The library tolerates a Prev chain that switches between classic and stream sections only with a warning, so each chain stays on one side.
  it.each([
    [
      'a classic section and a hybrid update',
      [ORIGINAL, HYBRID_UPDATE],
      ['classic', 'classic'],
      [
        [3, 0, 'string'],
        [7, 0, 'string'],
        [9, 0, 'string'],
      ],
      11,
    ],
    [
      'a stream section and a stream update with an object stream',
      [{ ...ORIGINAL, xref: 'stream' }, STREAM_UPDATE],
      ['stream', 'stream'],
      [
        [3, 1, 'string'],
        [4, 0, 'string'],
        [6, 0, 'array'],
      ],
      9,
    ],
  ] as const)('loads %s intact, members included, with Size one above the highest number, its streams included', (_, sections, kinds, references, size) => {
    const built = buildPdf(sections);
    const document = loadDocument(built.bytes);
    expect([document.structure.status, document.warnings, document.structure.sections.map(section => section.kind), built.size]).toStrictEqual([
      'intact',
      [],
      kinds,
      size,
    ]);
    expect(references.map(([number, generation]) => [number, generation, document.get(pdfReference(number, generation)).kind])).toStrictEqual(references);
  });
});

const xrefLines = (text: string, from: number): Array<string> => text.slice(from, text.indexOf('trailer', from)).replace(/\n$/u, '').split('\n');

// The rows of an unfiltered W[1 4 2] cross-reference stream, as [type, field 2, field 3].
const streamRows = (text: string, from: number): Array<readonly [number, number, number]> => {
  const start = text.indexOf('stream\n', from) + 'stream\n'.length;
  const data = latin1Bytes(text.slice(start, text.indexOf('\nendstream', start)));
  return Array.from({ length: data.length / 7 }, (_, row) => {
    const at = (index: number): number => data[row * 7 + index] ?? Number.NaN;
    return [at(0), ((at(1) * 256 + at(2)) * 256 + at(3)) * 256 + at(4), at(5) * 256 + at(6)] as const;
  });
};

describe('free lists', () => {
  const objects = [CATALOG, PAGES, { number: 4, body: '(four)' }];

  it('links the free entries of a classic table in ascending order from object 0', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects,
        free: [
          { number: 5, generation: 1 },
          { number: 3, generation: 2 },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const offset = (number: number): string => String(pdf.offsets.get(number)).padStart(10, '0');
    expect(xrefLines(pdf.text, pdf.sections[0] ?? 0)).toStrictEqual([
      'xref',
      '0 6',
      '0000000003 65535 f ',
      `${offset(1)} 00000 n `,
      `${offset(2)} 00000 n `,
      '0000000005 00002 f ',
      `${offset(4)} 00000 n `,
      '0000000000 00001 f ',
    ]);
    expect([pdf.size, loadDocument(pdf.bytes).structure.status]).toStrictEqual([6, 'intact']);
  });

  it('writes the free list of a cross-reference stream as type 0 entries', () => {
    const pdf = buildPdf([{ xref: 'stream', objects, free: [{ number: 3, generation: 7 }], trailer: '/Root 1 0 R' }]);
    const rows = streamRows(pdf.text, pdf.sections[0] ?? 0);
    expect(rows.filter(([type]) => type === 0)).toStrictEqual([
      [0, 3, 65_535],
      [0, 0, 7],
    ]);
    expect([rows.length, rows[3], loadDocument(pdf.bytes).structure.status]).toStrictEqual([6, [0, 0, 7], 'intact']);
  });

  it('updates the head at object 0 when an incremental section frees an object', () => {
    const pdf = buildPdf([
      { xref: 'classic', objects: [...objects, { number: 3, body: '(three)' }], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [], free: [{ number: 3, generation: 1 }], trailer: '/Root 1 0 R' },
    ]);
    expect(xrefLines(pdf.text, pdf.sections[1] ?? 0)).toStrictEqual(['xref', '0 1', '0000000003 65535 f ', '3 1', '0000000000 00001 f ']);
    const document = loadDocument(pdf.bytes);
    expect([document.structure.status, document.get(pdfReference(3, 0)).kind]).toStrictEqual(['intact', 'null']);
  });

  it('writes the free list of a hybrid section to its classic table', () => {
    const pdf = buildPdf([{ ...HYBRID_UPDATE, objects: [CATALOG, PAGES], free: [{ number: 3, generation: 4 }] }], ORIGINAL_HYBRID);
    expect(xrefLines(pdf.text, pdf.sections[0] ?? 0).slice(2, 6)).toStrictEqual([
      '0000000003 65535 f ',
      `${String(pdf.offsets.get(1)).padStart(10, '0')} 00000 n `,
      `${String(pdf.offsets.get(2)).padStart(10, '0')} 00000 n `,
      '0000000000 00004 f ',
    ]);
    expect(loadDocument(pdf.bytes).structure.status).toBe('intact');
  });

  it.each([
    ['an object in use', [{ number: 4, generation: 1 }]],
    ['object 0', [{ number: 0, generation: 1 }]],
    ['a generation above 65535', [{ number: 3, generation: 65_536 }]],
    ['an object numbered above 4294967295', [{ number: 2 ** 32, generation: 1 }]],
    [
      'the same object twice',
      [
        { number: 3, generation: 1 },
        { number: 3, generation: 2 },
      ],
    ],
  ])('refuses to list %s as free', (_, free) => {
    expect(() => buildPdf([{ xref: 'classic', objects, free }])).toThrow(BuildPdfError);
    expect(() => buildPdf([{ xref: 'classic', objects, free }])).toThrow(expect.objectContaining({ buildReason: 'free-entry' }));
  });

  it('refuses a cross-reference stream numbered like a free object', () => {
    const section = { xref: 'stream', objects, free: [{ number: 9, generation: 1 }], xrefStreamNumber: 9 } as const;
    expect(() => buildPdf([section])).toThrow(BuildPdfError);
    expect(() => buildPdf([section])).toThrow(expect.objectContaining({ buildReason: 'xref-stream-number' }));
  });

  it('leaves the members of an original hybrid section out of its classic table, so that its stream is consulted', () => {
    const pdf = buildPdf([{ ...HYBRID_UPDATE, objects: [CATALOG, PAGES, { number: 7, body: '(seven)' }] }], ORIGINAL_HYBRID);
    expect(xrefLines(pdf.text, pdf.sections[0] ?? 0)).toStrictEqual([
      'xref',
      '0 9',
      '0000000000 65535 f ',
      ...[1, 2].map(number => `${String(pdf.offsets.get(number)).padStart(10, '0')} 00000 n `),
      ...Array.from({ length: 4 }, () => '0000000000 65535 f '),
      ...[7, 8].map(number => `${String(pdf.offsets.get(number)).padStart(10, '0')} 00000 n `),
      '10 1',
      `${String(pdf.text.indexOf('10 0 obj\n<</Type/XRef')).padStart(10, '0')} 00000 n `,
    ]);
    const document = loadDocument(pdf.bytes);
    expect([document.structure.status, document.get(pdfReference(9, 0))]).toStrictEqual(['intact', pdfString(latin1Bytes('nine'))]);
  });
});

// The data of the stream object that starts at `from`, as bytes.
const streamData = (text: string, from: number): Uint8Array => {
  const start = text.indexOf('stream\n', from) + 'stream\n'.length;
  return latin1Bytes(text.slice(start, text.indexOf('\nendstream', start)));
};

// W[1 4 2] rows as [type, field 2, field 3].
const rows = (data: Uint8Array): Array<readonly [number, number, number]> =>
  Array.from({ length: data.length / 7 }, (_, row) => {
    const at = (index: number): number => data[row * 7 + index] ?? Number.NaN;
    return [at(0), ((at(1) * 256 + at(2)) * 256 + at(3)) * 256 + at(4), at(5) * 256 + at(6)] as const;
  });

// Reverses PNG Up over rows of 1 + 7 bytes (ISO 32000-1:2008, 7.4.4.4), written apart from the builder's encoder.
const undoUp = (data: Uint8Array): Uint8Array => {
  const decoded: Array<number> = [];
  for (let start = 0; start < data.length; start += 8) {
    expect(data[start]).toBe(2);
    for (let column = 0; column < 7; column++) {
      decoded.push(((data[start + 1 + column] ?? 0) + (decoded.at(-7) ?? 0)) % 256);
    }
  }
  return Uint8Array.from(decoded);
};

const streamSections = (encoding: NonNullable<TestSection['xrefStreamEncoding']>): ReadonlyArray<TestSection> => [
  { ...ORIGINAL, xref: 'stream', xrefStreamEncoding: encoding },
  { ...STREAM_UPDATE, xrefStreamEncoding: encoding },
];

describe('cross-reference stream encodings', () => {
  it.each([
    ['none', '', (data: Uint8Array): Uint8Array => data],
    ['flate', '/Filter/FlateDecode', (data: Uint8Array): Uint8Array => inflateZlib(data).data],
    ['flate-up', '/Filter/FlateDecode/DecodeParms<</Columns 7/Predictor 12>>', (data: Uint8Array): Uint8Array => undoUp(inflateZlib(data).data)],
  ] as const)('writes %s data whose rows give each object its offset, and loads intact', (encoding, filter, decode) => {
    const pdf = buildPdf(streamSections(encoding));
    const at = (header: string): number => pdf.text.indexOf(`${header} obj\n`);
    const [original = 0, update = 0] = pdf.sections;
    expect([original, update].map(offset => pdf.text.slice(offset, pdf.text.indexOf('/Length', offset)))).toStrictEqual([
      `7 0 obj\n<</Type/XRef/Size 8/W[1 4 2]/Index[0 4 7 1]${filter}/Root 1 0 R`,
      `8 0 obj\n<</Type/XRef/Size 9/W[1 4 2]/Index[3 4 8 1]${filter}/Prev ${String(original)}/Root 1 0 R`,
    ]);
    expect(rows(decode(streamData(pdf.text, original)))).toStrictEqual([
      [0, 0, 65_535],
      [1, at('1 0'), 0],
      [1, at('2 0'), 0],
      [1, at('3 0'), 0],
      [1, original, 0],
    ]);
    expect(rows(decode(streamData(pdf.text, update)))).toStrictEqual([
      [1, at('3 1'), 1],
      [2, 5, 0],
      [1, at('5 0'), 0],
      [2, 5, 1],
      [1, update, 0],
    ]);
    const document = loadDocument(pdf.bytes);
    expect([document.structure.status, document.warnings, document.get(pdfReference(6, 0)).kind]).toStrictEqual(['intact', [], 'array']);
  });

  it('encodes the cross-reference stream of a hybrid section too', () => {
    const pdf = buildPdf([ORIGINAL, { ...HYBRID_UPDATE, xrefStreamEncoding: 'flate-up' }]);
    const stream = pdf.text.indexOf('10 0 obj\n<</Type/XRef');
    expect(
      pdf.text.startsWith('10 0 obj\n<</Type/XRef/Size 11/W[1 4 2]/Index[9 1]/Filter/FlateDecode/DecodeParms<</Columns 7/Predictor 12>>/Length', stream),
    ).toBe(true);
    expect(rows(undoUp(inflateZlib(streamData(pdf.text, stream)).data))).toStrictEqual([[2, 8, 0]]);
    const document = loadDocument(pdf.bytes);
    expect([document.structure.status, document.get(pdfReference(9, 0)).kind]).toStrictEqual(['intact', 'string']);
  });

  it('leaves the stream unfiltered when no encoding is given', () => {
    const { xrefStreamEncoding: _, ...original } = { ...ORIGINAL, xref: 'stream', xrefStreamEncoding: 'none' } as const;
    expect(buildPdf([original]).text).toBe(buildPdf([{ ...original, xrefStreamEncoding: 'none' }]).text);
  });
});

// An object stream of two members of different lengths, so that a wrong second offset or a missing separator shows in the data.
const STREAM_MEMBERS = [
  { number: 4, body: '(four)' },
  { number: 5, body: '[5 55]' },
];

const objectStream = (encoding: TestObjectStream['encoding']): TestSection => ({
  xref: 'stream',
  objects: [CATALOG, PAGES],
  objectStreams: [encoding === undefined ? { number: 3, members: STREAM_MEMBERS } : { number: 3, members: STREAM_MEMBERS, encoding }],
  trailer: '/Root 1 0 R',
});

describe('hybrid updates', () => {
  it('indexes the cross-reference stream itself when the section has no object-stream member, rather than writing an empty Index', () => {
    const pdf = buildPdf([ORIGINAL, { xref: 'hybrid', objects: [{ number: 3, generation: 1, body: '(three again)' }], trailer: '/Root 1 0 R' }]);
    const stream = pdf.text.indexOf('4 0 obj\n<</Type/XRef');
    expect(pdf.text.startsWith('4 0 obj\n<</Type/XRef/Size 5/W[1 4 2]/Index[4 1]/Length 7>>', stream)).toBe(true);
    expect(rows(streamData(pdf.text, stream))).toStrictEqual([[1, stream, 0]]);
    expect(xrefLines(pdf.text, pdf.sections[1] ?? 0)).toStrictEqual([
      'xref',
      '3 2',
      `${String(pdf.offsets.get(3)).padStart(10, '0')} 00001 n `,
      `${String(stream).padStart(10, '0')} 00000 n `,
    ]);
    const document = loadDocument(pdf.bytes);
    expect([document.structure.status, document.warnings, document.get(pdfReference(3, 1))]).toStrictEqual([
      'intact',
      [],
      pdfString(latin1Bytes('three again')),
    ]);
  });
});

describe('object stream encodings', () => {
  const DATA = '4 0 5 7 \n(four)\n[5 55]\n';

  it.each([
    ['no encoding', undefined, '', (data: Uint8Array): Uint8Array => data],
    ['none', 'none', '', (data: Uint8Array): Uint8Array => data],
    ['flate', 'flate', '/Filter/FlateDecode', (data: Uint8Array): Uint8Array => inflateZlib(data).data],
  ] as const)('writes %s as data that decodes to the members, and loads them', (_, encoding, filter, decode) => {
    const pdf = buildPdf([objectStream(encoding)]);
    const stream = pdf.offsets.get(3) ?? 0;
    expect(pdf.text.slice(stream, pdf.text.indexOf('/Length', stream))).toBe(`3 0 obj\n<</Type/ObjStm/N 2/First 9${filter}`);
    expect(latin1Text(decode(streamData(pdf.text, stream)))).toBe(DATA);
    const document = loadDocument(pdf.bytes);
    expect([document.structure.status, document.get(pdfReference(4, 0)), document.get(pdfReference(5, 0)).kind]).toStrictEqual([
      'intact',
      pdfString(latin1Bytes('four')),
      'array',
    ]);
  });
});
