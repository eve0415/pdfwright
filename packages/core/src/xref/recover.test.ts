import type { LoadWarning } from '../parse/loadWarning.ts';
import type { TestSection } from '../testing/pdfBuilder.ts';
import type { Reconstruction } from './recover.ts';

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { currentMeter, withOperation } from '../document/operation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfName } from '../object/pdfObject.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { locateStartxref as locateStartxrefRaw } from './locate.ts';
import { ABSENT, COMPRESSED, IN_FILE, ObjectIndex } from './objectIndex.ts';
import { extendsCycles, reconstructIndex as reconstructIndexRaw } from './recover.ts';
import { readSectionChain as readSectionChainRaw, searchOrder } from './sectionChain.ts';

const reconstructIndex = inOperationOf(reconstructIndexRaw);
const locateStartxref = inOperationOf(locateStartxrefRaw);
const readSectionChain = inOperationOf(readSectionChainRaw);

interface Result {
  reconstruction: Reconstruction;
  warnings: Array<LoadWarning>;
}

const contextOf = (warnings: Array<LoadWarning>, maxObjectStreamMembers = 100, maxDecodedBytes = 1_048_576): Parameters<typeof reconstructIndexRaw>[1] => ({
  warn: warning => {
    warnings.push(warning);
  },
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  names: new Map(),
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  maxDecodedBytes,
  maxObjectStreamMembers,
});

const reconstruct = (text: string, maxObjectStreamMembers = 100, maxDecodedBytes = 1_048_576): Result => {
  const warnings: Array<LoadWarning> = [];
  return { reconstruction: reconstructIndex(new ByteSource(latin1Bytes(text)), contextOf(warnings, maxObjectStreamMembers, maxDecodedBytes)), warnings };
};

// The bytes a reconstruction of `text` charges to the operation it runs in.
const chargedBy = (text: string): number =>
  withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    reconstructIndexRaw(new ByteSource(latin1Bytes(text)), contextOf([]));
    return currentMeter().used;
  });

// Two top-level copies of object 1, a string of 1000 a's and then `later`.
const copies = (later: string): string => `%PDF-1.4\n1 0 obj (${'a'.repeat(1000)}) endobj\n1 0 obj (${later}) endobj\n`;

// Object stream `number`, holding object 11 with the value `data`.
const oneMemberStream = (number: number, data: string): string =>
  `${String(number)} 0 obj\n${streamBody('/Type/ObjStm/N 1/First 5', `11 0 ${data}`)}\nendobj\n`;

// Object stream `number`, whose header lists `count` members in `header`, padded with spaces to 16 bytes so that files with different headers have the same length.
const paddedStreamObject = (number: number, count: number, header: string, data: string): string =>
  `${String(number)} 0 obj\n${streamBody(`/Type/ObjStm/N ${String(count)}/First 16`, header.padEnd(16) + data)}\nendobj\n`;

// A file holding only object stream 3, as paddedStreamObject writes it.
const paddedObjectStream = (count: number, header: string, data: string): string => `%PDF-1.5\n${paddedStreamObject(3, count, header, data)}`;

// One hundred integers 1, each followed by a space.
const HUNDRED_ONES = '1 '.repeat(100);

// Object streams 3 and 4 listing `header` with `count` members, the first over an array of HUNDRED_ONES and the second over `later`.
const twoObjectStreams = (count: number, header: string, later: string): string =>
  `%PDF-1.5\n${paddedStreamObject(3, count, header, `[${HUNDRED_ONES}]`)}${paddedStreamObject(4, count, header, later)}`;

// The object numbers of the streams reported for an Extends cycle, failing on any other warning.
const cycleWarnings = (text: string): Array<number | string | undefined> =>
  reconstruct(text).warnings.map(warning => (warning.code === 'objstm-extends-cycle' ? warning.objectNumber : warning.code));

// Counts the lookups made through it, the steps of a walk along the links it holds.
class CountingMap extends Map<number, number | undefined> {
  lookups = 0;

  override get(key: number): number | undefined {
    this.lookups++;
    return super.get(key);
  }
}

const located = (reconstruction: Reconstruction): Array<Array<number | string>> =>
  [...reconstruction.index.inUse()].map(number => {
    const entry = reconstruction.index.get(number);
    return [number, entry.type === IN_FILE ? 'file' : 'compressed', entry.location];
  });

const rootOf = (reconstruction: Reconstruction): Array<string> =>
  reconstruction.trailers.map(trailer => {
    const root = trailer.get(pdfName('Root').bytes);
    return root?.kind === 'reference' ? `${String(root.objectNumber)} R` : '-';
  });

interface Summary {
  readonly located: Array<Array<number | string>>;
  readonly roots: Array<string>;
  readonly catalogs: ReadonlyArray<number>;
  readonly ambiguous: ReadonlyArray<number>;
  readonly unreadable: ReadonlyArray<number>;
  readonly objects: number;
  readonly objectStreams: number;
}

const summary = (reconstruction: Reconstruction): Summary => ({
  located: located(reconstruction),
  roots: rootOf(reconstruction),
  catalogs: reconstruction.catalogs,
  ambiguous: reconstruction.ambiguous,
  unreadable: reconstruction.unreadable,
  objects: reconstruction.objects,
  objectStreams: reconstruction.objectStreams,
});

// Objects 1 to 3, the last an object stream holding member 5 and a second member numbered `number` whose value is `body`.
const objectStream = (number: number, body: string): string => {
  const header = `5 0 ${String(number)} 3 `;
  return `%PDF-1.5\n1 0 obj (a) endobj\n2 0 obj (b) endobj\n3 0 obj\n${streamBody(`/Type/ObjStm/N 2/First ${String(header.length)}`, `${header}(m)${body}`)}\nendobj\n`;
};

class CountedBytes extends Uint8Array {
  searchedBytes = 0;

  override indexOf(searchElement: number, fromIndex = 0): number {
    const found = super.indexOf(searchElement, fromIndex);
    this.searchedBytes += (found === -1 ? this.length : found + 1) - Math.min(fromIndex, this.length);
    return found;
  }
}

describe('cross-reference reconstruction', () => {
  it('finds objects and trailers without any cross-reference section', () => {
    const text = '%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj <</Type/Pages/Kids[]/Count 0>> endobj\ntrailer\n<</Root 1 0 R>>\n%%EOF';
    const { reconstruction } = reconstruct(text);
    expect(located(reconstruction)).toStrictEqual([
      [1, 'file', 9],
      [2, 'file', 54],
    ]);
    expect([rootOf(reconstruction), reconstruction.catalogs, reconstruction.ambiguous, reconstruction.objects]).toStrictEqual([['1 R'], [1], [], 2]);
  });

  it('does not mistake bytes inside stream data for objects', () => {
    const text = `%PDF-1.4\n1 0 obj\n${streamBody('', '5 0 obj (inside) endobj trailer <</Root 5 0 R>>')}\nendobj\n`;
    const { reconstruction } = reconstruct(text);
    expect([located(reconstruction).map(([number]) => number), reconstruction.trailers]).toStrictEqual([[1], []]);
  });

  it('bounds searched bytes when streams lack their own endstream', () => {
    for (const count of [128, 256, 512]) {
      const fragments = Array.from({ length: count }, (_, index) => `${String(index + 1)} 0 obj<<>>stream\neeee\n`);
      const bytes = new CountedBytes(latin1Bytes(`%PDF-1.7\n${fragments.join('')}endstream X\n`));
      const reconstruction = reconstructIndex(new ByteSource(bytes), {
        warn: () => {
          // Only reconstruction and its search cost are under test.
        },
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        names: new Map(),
        maxNesting: 256,
        maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
        maxDecodedBytes: 1_048_576,
        maxObjectStreamMembers: 100,
      });
      expect(reconstruction.unreadable).toHaveLength(count);
      expect(bytes.searchedBytes).toBeLessThanOrEqual(8 * bytes.length);
    }
  });

  it('preserves the first-two-candidate rule for recovered stream extents', () => {
    const preferred = reconstruct('1 0 obj<<>>stream\nx endstream y\n2 0 obj (data) endobj\nendstream endobj\n3 0 obj 5 endobj');
    expect(located(preferred.reconstruction).map(([number]) => number)).toStrictEqual([1, 3]);
    const fallback = reconstruct('1 0 obj<<>>stream\nx\nendstream\n2 0 obj (next) endobj\nendstream X\nendstream endobj');
    expect(located(fallback.reconstruction).map(([number]) => number)).toStrictEqual([1, 2]);
  });

  it('prefers the later copy and reports copies that differ', () => {
    const same = reconstruct('%PDF-1.4\n3 0 obj (a) endobj\n3 0 obj (a) endobj\n').reconstruction;
    expect([located(same), same.ambiguous]).toStrictEqual([[[3, 'file', 28]], []]);
    const different = reconstruct('%PDF-1.4\n3 0 obj (a) endobj\n3 0 obj (b) endobj\n').reconstruction;
    expect([located(different), different.ambiguous]).toStrictEqual([[[3, 'file', 28]], [3]]);
  });

  it('compares copies by value and reports unreadable copies', () => {
    const spacing = reconstruct('%PDF-1.4\n3 0 obj <</A 1>> endobj\n3 0 obj << /A 1 >> endobj\n').reconstruction;
    const broken = reconstruct('%PDF-1.4\n3 0 obj (a) endobj\n3 0 obj <zz> endobj\n4 0 obj <zz> endobj\n').reconstruction;
    expect([spacing.ambiguous, broken.ambiguous, broken.unreadable, located(broken)]).toStrictEqual([[], [3], [4], [[3, 'file', 9]]]);
  });

  it.each([
    ['/N 1/First 4/Filter/UnknownDecode', '9 0 null'],
    ['/N 1/First 4/Filter/FlateDecode', 'invalid'],
    ['/First 4', '9 0 null'],
    ['/N 1', '9 0 null'],
    ['/N 1/First 4', 'xxxxnull'],
    ['/N 1/First 4', '9 9 null'],
  ])('records an unreadable object stream with dictionary %s', (dictionary, data) => {
    const text = `1 0 obj (readable) endobj\n3 0 obj\n${streamBody(`/Type/ObjStm${dictionary}`, data)}\nendobj\n`;
    const { reconstruction } = reconstruct(text);
    expect([reconstruction.unreadable, reconstruction.ambiguous, reconstruction.objectStreams]).toStrictEqual([[3], [], 0]);
    expect(located(reconstruction).map(([number]) => number)).toStrictEqual([1]);
  });

  it('keeps readable copies when another copy is an unreadable object stream', () => {
    const bad = `3 0 obj\n${streamBody('/Type/ObjStm/N 1/First 4/Filter/UnknownDecode', '9 0 null')}\nendobj\n`;
    const good = '3 0 obj (readable) endobj\n';
    for (const text of [good + bad, bad + good]) {
      const { reconstruction } = reconstruct(text);
      expect([reconstruction.unreadable, reconstruction.ambiguous]).toStrictEqual([[], [3]]);
      expect(located(reconstruction)).toStrictEqual([[3, 'file', text.indexOf(good)]]);
    }
  });

  it.each([
    { objects: [], unreadable: [9], ambiguous: [], type: ABSENT },
    { objects: [{ number: 9, body: '(readable)' }], unreadable: [], ambiguous: [9], type: IN_FILE },
  ])('records malformed object-stream members with readable copies $objects', ({ objects, unreadable, ambiguous, type }) => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects,
        objectStreams: [
          {
            number: 3,
            members: [
              { number: 9, body: '<zz>' },
              { number: 10, body: '(valid)' },
            ],
          },
        ],
      },
    ]);
    const { reconstruction } = reconstruct(pdf.text);
    expect([reconstruction.unreadable, reconstruction.ambiguous]).toStrictEqual([unreadable, ambiguous]);
    expect([reconstruction.index.get(9).type, reconstruction.index.get(10).type]).toStrictEqual([type, COMPRESSED]);
  });

  it('propagates decoded object-stream size limits', () => {
    const text = `3 0 obj\n${streamBody('/Type/ObjStm/N 1/First 4', '9 0 null')}\nendobj\n`;
    expect(() => reconstruct(text, 100, 4)).toThrow(ResourceLimitError);
    expect(() => reconstruct(text, 100, 4)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it.each([
    ['three objects', '11 0 12 0 13 0 ', [11, 12, 13]],
    ['one object three times', '11 0 11 0 11 0 ', [11]],
  ])('parses and compares the span that members of %s share once', (_, header, numbers) => {
    const data = `[${'1 '.repeat(100)}]`;
    const shared = paddedObjectStream(3, header, data);
    // The files differ only in their headers: the shared one scans 10 more header bytes and charges nothing for its second and third members.
    expect(chargedBy(shared) - chargedBy(paddedObjectStream(1, '11 0', data))).toBe(10);
    const { reconstruction, warnings } = reconstruct(shared);
    expect([located(reconstruction), reconstruction.ambiguous, reconstruction.unreadable, warnings]).toStrictEqual([
      [[3, 'file', 9], ...numbers.map(number => [number, 'compressed', 3])],
      [],
      [],
      [],
    ]);
  });

  it.each([
    ['three objects', '11 0 12 0 13 0 '],
    ['one object three times', '11 0 11 0 11 0 '],
  ])('compares a span that members of %s share with a later copy of it once', (_, header) => {
    // The later stream spells the same array with one more space, so its copies differ in bytes and are compared by value.
    const later = `[ ${HUNDRED_ONES}]`;
    // The files differ only in their headers: each shared one scans 10 more header bytes, and the copies are compared once whichever members share them.
    expect(chargedBy(twoObjectStreams(3, header, later)) - chargedBy(twoObjectStreams(1, '11 0', later))).toBe(20);
    const { reconstruction } = reconstruct(twoObjectStreams(3, header, later));
    expect([reconstruction.ambiguous, reconstruction.index.get(11)]).toStrictEqual([[], { type: COMPRESSED, location: 4, generation: 0 }]);
  });

  it('compares a large dictionary that members share with earlier copies without walking its entries', () => {
    const keys = Array.from({ length: 1000 }, (_, index) => `/K${String(index)} 1`).join('');
    // Objects 11 to 13 have their own empty dictionaries in stream 3 and share one dictionary of 1000 entries in the later stream 4.
    const text = `%PDF-1.5\n${paddedStreamObject(3, 3, '11 0 12 5 13 10 ', '<<>> <<>> <<>>')}${paddedStreamObject(4, 3, '11 0 12 0 13 0 ', `<<${keys}>>`)}`;
    const walks = vi.spyOn(Map.prototype, 'values');
    try {
      expect(reconstruct(text).reconstruction.ambiguous).toStrictEqual([11, 12, 13]);
      expect(walks.mock.contexts.filter(map => typeof map === 'object' && map !== null && 'size' in map && map.size === 1000)).toHaveLength(0);
    } finally {
      walks.mockRestore();
    }
  });

  it('compares each copy with the latest copy of its own object, even when the copy shares its span with another object', () => {
    // Objects 11 and 12 share `(a)` in stream 3; in the later stream 4, 11 is `(a)` again and 12 is `(b)`.
    const text = `%PDF-1.5\n${paddedStreamObject(3, 2, '11 0 12 0 ', '(a)')}${paddedStreamObject(4, 2, '11 0 12 4 ', '(a) (b)')}`;
    expect(reconstruct(text).reconstruction.ambiguous).toStrictEqual([12]);
  });

  it('charges the bytes it compares between two copies up to the first byte that differs', () => {
    // Copies differing in their last string byte compare 1001 bytes; copies differing in the first compare 2. Everything else they cost is the same.
    expect(chargedBy(copies(`${'a'.repeat(999)}b`)) - chargedBy(copies(`b${'a'.repeat(999)}`))).toBe(999);
  });

  it('charges the values it visits when it compares copies by value', () => {
    const equal = twoObjectStreams(1, '11 0', `[ ${HUNDRED_ONES}]`);
    const different = twoObjectStreams(1, '11 0', `[ 2${HUNDRED_ONES.slice(1)}]`);
    // An equal copy is visited whole, the array and its 100 integers; one whose first integer differs stops after the array and that integer.
    expect(chargedBy(equal) - chargedBy(different)).toBe(99);
    expect([reconstruct(equal).reconstruction.ambiguous, reconstruct(different).reconstruction.ambiguous]).toStrictEqual([[], [11]]);
  });

  it('reports the warnings of a shared member span with each member number at that member, and charges each repeat', () => {
    // Members 11 and 13 share a name with a malformed escape; member 12, listed between them, has a name with a null byte.
    const warned = paddedObjectStream(3, '11 0 12 6 13 0 ', '/A#zz /B#00');
    expect(reconstruct(warned).warnings.map(warning => [warning.code, warning.objectNumber])).toStrictEqual([
      ['objstm-offsets-unsorted', 3],
      ['malformed-name-escape', 11],
      ['name-contains-null', 12],
      ['malformed-name-escape', 13],
    ]);
  });

  it.each([
    // One warning, charged 128, less than the 133 its parse cost: one value and 5 bytes.
    ['/A#zz', 128],
    // Four warnings, which would be charged 512, charged the 133 their parse cost.
    ['/####', 133],
  ])('charges member 13 repeating the warnings of %s the smaller of 128 per warning and what the shared parse cost', (name, charge) => {
    // The control spells the name with a well-formed escape, so member 13 repeats no warning.
    expect(chargedBy(paddedObjectStream(3, '11 0 12 6 13 0 ', `${name} /B#00`)) - chargedBy(paddedObjectStream(3, '11 0 12 6 13 0 ', '/A#41 /B#00'))).toBe(
      charge,
    );
  });

  it('charges a repeated duplicate-key warning the bytes of the key it copies', () => {
    const key = 'K'.repeat(100);
    // The control's second key differs in its last byte, so it gives no warning; member 12 repeating the warning is charged 128 plus the 100 bytes of the copied key.
    expect(
      chargedBy(paddedObjectStream(2, '11 0 12 0 ', `<</${key} 1/${key} 2>>`)) -
        chargedBy(paddedObjectStream(2, '11 0 12 0 ', `<</${key} 1/${key.slice(1)}L 2>>`)),
    ).toBe(228);
  });

  it('gives each member sharing a span its own copy of a repeated key', () => {
    const keys = reconstruct(paddedObjectStream(2, '11 0 12 0 ', '<</K 1/K 2>>')).warnings.map(warning => [warning.objectNumber, warning.key]);
    expect(keys).toStrictEqual([
      [11, latin1Bytes('K')],
      [12, latin1Bytes('K')],
    ]);
    expect(keys[0]?.[1]).not.toBe(keys[1]?.[1]);
  });

  it('records every member of an unreadable shared span as unreadable', () => {
    const { reconstruction } = reconstruct(paddedObjectStream(3, '11 0 12 0 13 4 ', '1 2 (c)'));
    expect([located(reconstruction), reconstruction.unreadable, reconstruction.ambiguous]).toStrictEqual([
      [
        [3, 'file', 9],
        [13, 'compressed', 3],
      ],
      [11, 12],
      [],
    ]);
  });

  it.each([
    ['(b)', [11]],
    ['(a)', []],
  ])('compares members at the same offset of two object streams by their own values, %s after (a)', (later, ambiguous) => {
    const { reconstruction } = reconstruct(`%PDF-1.5\n${oneMemberStream(3, '(a)')}\n${oneMemberStream(4, later)}\n`);
    expect([reconstruction.index.get(11), reconstruction.ambiguous]).toStrictEqual([{ type: COMPRESSED, location: 4, generation: 0 }, ambiguous]);
  });

  it('ranks object-stream members at their stream position against top-level copies', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }],
        objectStreams: [{ number: 4, members: [{ number: 2, body: '(member)' }] }],
        trailer: '/Root 1 0 R',
      },
      { xref: 'classic', objects: [{ number: 2, body: '(later)' }], trailer: '/Root 1 0 R' },
    ]);
    const { reconstruction } = reconstruct(pdf.text);
    const entry = reconstruction.index.get(2);
    expect([entry.type, entry.location, reconstruction.ambiguous, reconstruction.objectStreams]).toStrictEqual([IN_FILE, pdf.offsets.get(2), [2], 1]);
    expect(rootOf(reconstruction)).toStrictEqual(['1 R', '1 R']);
    const earlier = buildPdf([
      { xref: 'stream', objects: [{ number: 2, body: '(early)' }], objectStreams: [{ number: 4, members: [{ number: 2, body: '(member)' }] }] },
    ]);
    expect(reconstruct(earlier.text).reconstruction.index.get(2).type).toBe(COMPRESSED);
  });

  it('reports cycles in Extends links and propagates resource limits', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [],
        objectStreams: [
          { number: 4, members: [{ number: 2, body: '1' }], dictionary: '/Extends 5 0 R' },
          { number: 5, members: [{ number: 3, body: '2' }], dictionary: '/Extends 4 0 R' },
        ],
      },
    ]);
    expect(cycleWarnings(pdf.text)).toStrictEqual([4, 5]);
    expect(() => reconstruct(pdf.text, 0)).toThrow(ResourceLimitError);
    expect(() => reconstruct(pdf.text, 0)).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
  });

  // ISO 32000-1:2008, 7.5.7, Table 16, Extends: the links "form a directed acyclic graph". Only a stream on a cycle is reported, not one whose links lead into it.
  it.each([
    ['an acyclic chain', '/Extends 5 0 R', '', '', []],
    ['a stream that extends itself', '/Extends 4 0 R', '', '', [4]],
    ['a stream that extends one that was never decoded', '/Extends 9 0 R', '', '', []],
    ['a second stream that extends itself', '', '/Extends 5 0 R', '', [5]],
    ['a stream that leads into one that extends itself', '/Extends 5 0 R', '/Extends 5 0 R', '', [5]],
    ['a stream that leads into a cycle of two', '/Extends 5 0 R', '/Extends 4 0 R', '/Extends 4 0 R', [4, 5]],
  ])('reports Extends cycles as expected for %s', (_, first, second, third, numbers) => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [],
        objectStreams: [
          { number: 4, members: [{ number: 2, body: '1' }], dictionary: first },
          { number: 5, members: [{ number: 3, body: '2' }], dictionary: second },
          { number: 6, members: [{ number: 7, body: '3' }], dictionary: third },
        ],
      },
    ]);
    expect(cycleWarnings(pdf.text)).toStrictEqual(numbers);
  });

  // Each stream is followed once however many streams lead through it, so a long chain costs one lookup per stream rather than one per pair.
  it('finds the cycle at the end of a long Extends chain with one lookup per stream', () => {
    const length = 2000;
    const links = new CountingMap([
      ...Array.from({ length }, (_, index) => [index + 1, index + 2] as const),
      [length + 1, length + 2],
      [length + 2, length + 1],
      ...Array.from({ length }, (_, index) => [length + 3 + index, 1] as const),
    ]);
    expect([...extendsCycles(links)]).toStrictEqual([length + 1, length + 2]);
    expect(links.lookups).toBeLessThanOrEqual(links.size);
  });

  it.each([
    ['a regular byte before the object number', 'x1 0 obj (a) endobj'],
    ['a regular byte after obj', '1 0 objx (a) endobj'],
    ['no white space before obj', '1 0obj (a) endobj'],
    ['an object number of 11 digits, leading zeros included', '00000000001 0 obj (a) endobj'],
    ['an object number above 2^31 - 1', '2147483648 0 obj (a) endobj'],
    ['a generation above 2^32 - 1', '1 4294967296 obj (a) endobj'],
  ])('does not read a header with %s', (_, candidate) => {
    const { reconstruction } = reconstruct(`%PDF-1.4\n${candidate}\n7 0 obj (b) endobj\n`);
    expect([located(reconstruction).map(([number]) => number), reconstruction.unreadable]).toStrictEqual([[7], []]);
  });

  it('reads a ten-digit object number and headers at the highest object number and generation', () => {
    expect(located(reconstruct('%PDF-1.4\n0000000003 0 obj (a) endobj\n').reconstruction)).toStrictEqual([[3, 'file', 9]]);
    const { reconstruction } = reconstruct('%PDF-1.4\n2147483647 0 obj (a) endobj\n1 4294967295 obj (b) endobj\n');
    expect([reconstruction.index.get(2_147_483_647).type, reconstruction.index.get(1)]).toStrictEqual([
      IN_FILE,
      { type: IN_FILE, location: 37, generation: 4_294_967_295 },
    ]);
  });

  // A member above 2^31 - 1 is skipped whether or not its value parses; 2^32 + 1 would otherwise wrap to object 1.
  it.each([
    [2_147_483_647, [2_147_483_647]],
    [2_147_483_648, []],
    [4_294_967_297, []],
  ])('reads an object-stream member numbered %i only up to 2^31 - 1', (number, kept) => {
    const readable = reconstruct(objectStream(number, '(n)')).reconstruction;
    const unreadable = reconstruct(objectStream(number, '<zz>')).reconstruction;
    expect([located(readable).map(([objectNumber, type]) => [objectNumber, type]), readable.objects, unreadable.unreadable]).toStrictEqual([
      [[1, 'file'], [2, 'file'], [3, 'file'], [5, 'compressed'], ...kept.map(objectNumber => [objectNumber, 'compressed'])],
      4 + kept.length,
      kept,
    ]);
  });

  // A member nested past the limit raises ResourceLimitError when it is parsed, so one above 2^31 - 1 must be skipped before parsing for the other objects to be recovered.
  it('skips an object-stream member numbered above 2^31 - 1 without parsing it', () => {
    const deep = '['.repeat(257);
    expect(() => reconstruct(objectStream(2_147_483_647, deep))).toThrow(ResourceLimitError);
    expect(() => reconstruct(objectStream(2_147_483_647, deep))).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    expect(
      [2_147_483_648, 4_294_967_297].map(number =>
        located(reconstruct(objectStream(number, deep)).reconstruction).map(([objectNumber, type]) => [objectNumber, type]),
      ),
    ).toStrictEqual([
      [
        [1, 'file'],
        [2, 'file'],
        [3, 'file'],
        [5, 'compressed'],
      ],
      [
        [1, 'file'],
        [2, 'file'],
        [3, 'file'],
        [5, 'compressed'],
      ],
    ]);
  });

  it('reads only trailer keywords that stand alone and hold a dictionary, and scans on past a broken one', () => {
    const text = '%PDF-1.4\nxtrailer<</Root 8 0 R>>\ntrailer 5\ntrailer <</A [>>\n1 0 obj (a) endobj\ntrailer <</Root 1 0 R>>\n';
    const { reconstruction } = reconstruct(text);
    expect([rootOf(reconstruction), located(reconstruction).map(([number]) => number)]).toStrictEqual([['1 R'], [1]]);
  });

  it('lists as catalogs only dictionaries with Type Catalog and a Pages entry', () => {
    const text = `%PDF-1.4\n1 0 obj <</Type/Catalog>> endobj\n2 0 obj\n${streamBody('/Type/Catalog/Pages 4 0 R', 'x')}\nendobj\n3 0 obj <</Type/Catalog/Pages 4 0 R>> endobj\n`;
    expect(reconstruct(text).reconstruction.catalogs).toStrictEqual([3]);
  });

  it('reconstructs a file held as several segments as it reconstructs one buffer', () => {
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [{ number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' }],
        objectStreams: [{ number: 4, members: [{ number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' }] }],
        trailer: '/Root 1 0 R',
      },
      { xref: 'classic', objects: [{ number: 3, body: '(later)' }], trailer: '/Root 1 0 R' },
    ]);
    const chunks = Array.from({ length: Math.ceil(pdf.bytes.length / 7) }, (_, index) => pdf.bytes.subarray(index * 7, index * 7 + 7));
    const context = {
      warn: () => undefined,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      names: new Map(),
      maxNesting: 256,
      maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
      maxDecodedBytes: 1_048_576,
      maxObjectStreamMembers: 100,
    };
    const whole = reconstructIndex(new ByteSource(pdf.bytes), context);
    expect(summary(reconstructIndex(new ByteSource(chunks), context))).toStrictEqual(summary(whole));
    expect(located(whole)).toStrictEqual([
      [1, 'file', pdf.offsets.get(1)],
      [2, 'compressed', 4],
      [3, 'file', pdf.offsets.get(3)],
      [4, 'file', pdf.offsets.get(4)],
      [5, 'file', pdf.sections[0]],
    ]);
  });

  it('propagates the nesting limit from an object it scans', () => {
    // loadDocument documents that limits raise ResourceLimitError; only malformed objects are skipped.
    const text = '%PDF-1.4\n1 0 obj [[[1]]] endobj\n';
    const nested = (maxNesting: number): Reconstruction =>
      reconstructIndex(new ByteSource(latin1Bytes(text)), {
        warn: () => undefined,
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        names: new Map(),
        maxNesting,
        maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
        maxDecodedBytes: 1_048_576,
        maxObjectStreamMembers: 100,
      });
    expect(located(nested(3))).toStrictEqual([[1, 'file', 9]]);
    expect(() => nested(2)).toThrow(ResourceLimitError);
    expect(() => nested(2)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });
});

describe('properties', () => {
  const body = fc.constantFrom('5', '(text)', '<</A 1>>', '[1 2 3]', 'null');
  const objects = fc.uniqueArray(fc.record({ number: fc.integer({ min: 1, max: 8 }), body }), { selector: object => object.number, maxLength: 5 });
  const section = fc.oneof(
    fc.record({ xref: fc.constant('classic' as const), objects }),
    fc.record({
      xref: fc.constant('stream' as const),
      objects,
      members: fc.uniqueArray(fc.record({ number: fc.integer({ min: 9, max: 12 }), body }), { selector: object => object.number, maxLength: 3 }),
    }),
  );

  const files = fc
    .array(section, { minLength: 1, maxLength: 3 })
    .map(drawn =>
      buildPdf(
        drawn.map((item, index): TestSection =>
          item.xref === 'stream' && item.members.length > 0
            ? { xref: 'stream', objects: item.objects, objectStreams: [{ number: 20 + index, members: item.members }] }
            : { xref: item.xref, objects: item.objects },
        ),
      ),
    );
  const context = {
    warn: () => undefined,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    names: new Map(),
    maxNesting: 256,
    maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
    maxDecodedBytes: 1_048_576,
    maxObjectStreamMembers: 100,
  };

  it('rebuilds the index the cross-reference chain of an intact file gives', () => {
    fc.assert(
      fc.property(files, pdf => {
        const source = new ByteSource(pdf.bytes);
        const chain = readSectionChain(source, { startxref: locateStartxref(source)?.offset ?? -1, shift: 0 }, context);
        const expected = ObjectIndex.fromSections(searchOrder(chain));
        const rebuilt = reconstructIndex(source, context).index;
        const numbers = [...expected.inUse()];
        expect([[...rebuilt.inUse()], numbers.map(number => rebuilt.get(number))]).toStrictEqual([numbers, numbers.map(number => expected.get(number))]);
      }),
    );
  });

  it('reconstructs the same index whatever the segment sizes', () => {
    fc.assert(
      fc.property(files, fc.integer({ min: 1, max: 64 }), (pdf, size) => {
        const chunks = Array.from({ length: Math.ceil(pdf.bytes.length / size) }, (_, index) => pdf.bytes.subarray(index * size, index * size + size));
        expect(summary(reconstructIndex(new ByteSource(chunks), context))).toStrictEqual(summary(reconstructIndex(new ByteSource(pdf.bytes), context)));
      }),
    );
  });
});
