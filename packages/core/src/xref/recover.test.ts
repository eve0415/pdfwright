import type { PdfObject } from '../object/pdfObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { TestSection } from '../testing/pdfBuilder.ts';
import type { Reconstruction } from './recover.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { EncryptedDocumentError } from '../error/encryptedDocumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { pdfDictionary, pdfName, pdfString } from '../object/pdfObject.ts';
import { valueDigest } from '../object/valueDigest.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { EndstreamIndex } from '../parse/endstreamIndex.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES, parseObject } from '../parse/parseObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { locateStartxref as locateStartxrefRaw } from './locate.ts';
import { ABSENT, COMPRESSED, IN_FILE, ObjectIndex } from './objectIndex.ts';
import { defaultMaxRecoveredObjects, extendsCycles, reconstructIndex as reconstructIndexRaw } from './recover.ts';
import { readSectionChain as readSectionChainRaw, searchOrder } from './sectionChain.ts';

const reconstructIndex = inOperationOf(reconstructIndexRaw);
const locateStartxref = inOperationOf(locateStartxrefRaw);
const readSectionChain = inOperationOf(readSectionChainRaw);

interface Result {
  reconstruction: Reconstruction;
  warnings: Array<LoadWarning>;
}

const contextOf = (
  warnings: Array<LoadWarning>,
  maxObjectStreamMembers = 100,
  maxDecodedBytes = 1_048_576,
  maxRecoveredObjects = defaultMaxRecoveredObjects(0),
): Parameters<typeof reconstructIndexRaw>[1] => ({
  warn: warning => {
    warnings.push(warning);
  },
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  names: new Map(),
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  maxDecodedBytes,
  maxObjectStreamMembers,
  maxRecoveredObjects,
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

// A reconstruction of `text` in an operation that may charge `maxProcessedBytes`.
const underAllowance = (text: string, maxProcessedBytes: number): Reconstruction =>
  withOperation([], { maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => reconstructIndexRaw(new ByteSource(latin1Bytes(text)), contextOf([])));

// Object stream 3, whose header, padded to 48 bytes, lists member 10 with a span of its own, members 11 to 10 + `shared` sharing the readable span of (b), members 20 and 21 sharing a span of two values, which cannot be read, and member 30 with a span of its own.
const sharedSpans = (shared: number): string => {
  const repeats = Array.from({ length: shared }, (_, index) => `${String(11 + index)} 4 `).join('');
  const header = `10 0 ${repeats}20 8 21 8 30 12 `.padEnd(48);
  return `%PDF-1.5\n3 0 obj\n${streamBody(`/Type/ObjStm/N ${String(shared + 4)}/First 48`, `${header}(a) (b) 1 2 (c)`)}\nendobj\n`;
};

// The stop checks a reconstruction of `text` asks, once when the operation starts and then as it charges, and the asks due: one when it starts and one for each multiple of 65,536 that its charges reach.
const asksDuring = (text: string): [number, number] => {
  let count = 0;
  const stops = [
    (): void => {
      count++;
    },
  ];
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER, stops }, () => {
    reconstructIndexRaw(new ByteSource(latin1Bytes(text)), contextOf([]));
    return [count, 1 + Math.floor(currentMeter().used / 65_536)];
  });
};

// Object 5, a stream whose Length, which holds, is object 4, which a reconstruction cannot resolve; the Length is written with six digits, so that only the data differs between files.
const indirectLength = (data: string): string =>
  `%PDF-1.7\n5 0 obj\n<</Length 4 0 R>>\nstream\n${data}\nendstream\nendobj\n4 0 obj\n${String(data.length).padStart(6, '0')}\nendobj\n`;

// Object stream 10, whose Length is object 11, so that a reconstruction searches for its end, with `spaces` spaces after its endstream; a reconstruction parses it twice, once to find it and once to read its members.
const searchedObjectStream = (spaces: number): string =>
  `%PDF-1.7\n10 0 obj\n<</Type/ObjStm/N 2/First 10/Length 11 0 R>>\nstream\n20 0 21 4 (a) (b)\nendstream${' '.repeat(spaces)}\nendobj\n11 0 obj\n17\nendobj\n`;

// The catalog, `padding` NUL bytes and a trailer, which a reconstruction finds by scanning the whole file.
const padded = (padding: number): string => `%PDF-1.7\n1 0 obj\n<</Type/Catalog>>\nendobj\n${'\0'.repeat(padding)}trailer\n<</Root 1 0 R>>\n`;

// A stray keyword obj after the catalog, with `walked` bytes of `before` between it and the endobj of the catalog, and 3 × 65,536 NUL bytes, which the scan charges, between it and the trailer.
const strayObj = (before: (walked: number) => string, walked: number): string =>
  `%PDF-1.7\n1 0 obj\n<</Type/Catalog>>\nendobj${before(walked)}obj\n${'\0'.repeat(3 * 65_536)}trailer\n<</Root 1 0 R>>\n`;
// White space only, which ends the walk back at the generation: no header.
const blankRun = (walked: number): string => '\0'.repeat(walked);
// A line feed, an object number of `walked` − 3 digits, too many for one, and ` 0 `, which ends the walk back at the object number.
const longNumber = (walked: number): string => `\n${'1'.repeat(walked - 3)} 0 `;

// Two top-level copies of object 1, a string of 1000 a's and then `later`.
const copies = (later: string): string => `%PDF-1.4\n1 0 obj (${'a'.repeat(1000)}) endobj\n1 0 obj (${later}) endobj\n`;

// Object stream `number`, holding object 11 with the value `data`.
const oneMemberStream = (number: number, data: string): string =>
  `${String(number)} 0 obj\n${streamBody('/Type/ObjStm/N 1/First 5', `11 0 ${data}`)}\nendobj\n`;

// Object stream `number`, whose header lists `count` members in `header`, padded with spaces to 16 bytes so that files with different headers have the same length.
const paddedStreamObject = (number: number, count: number, header: string, data: string): string =>
  `${String(number)} 0 obj\n${streamBody(`/Type/ObjStm/N ${String(count)}/First 16`, header.padEnd(16) + data)}\nendobj\n`;

// Object stream `number`, holding object `member` with the value `data`.
const oneMemberStreamOf = (number: number, member: number, data: string): string => paddedStreamObject(number, 1, `${String(member)} 0`, data);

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

  // Poppler 25.03 and qpdf 12.2 find object 2 in such a file too.
  it('finds an object whose header the endobj before it runs into', () => {
    const { reconstruction } = reconstruct(`%PDF-1.4\n1 0 obj\n${streamBody('', 'abc')}\nendobj2 0 obj (b) endobj\nxendob3 0 obj (c) endobj\n`);
    expect([located(reconstruction).map(([number]) => number), [...reconstruction.unreadable]]).toStrictEqual([[1, 2], []]);
  });

  it('does not mistake bytes inside stream data for objects', () => {
    const text = `%PDF-1.4\n1 0 obj\n${streamBody('', '5 0 obj (inside) endobj trailer <</Root 5 0 R>>')}\nendobj\n`;
    const { reconstruction } = reconstruct(text);
    expect([located(reconstruction).map(([number]) => number), reconstruction.trailers]).toStrictEqual([[1], []]);
  });

  it('bounds searched bytes when streams lack their own endstream', () => {
    for (const count of [128, 256, 512]) {
      // An object number no file can have is passed over once its stream is read, so the scan goes on into the stream and each one is searched for its end.
      const fragments = Array.from({ length: count }, (_, index) => `${String(2_147_483_648 + index)} 0 obj<<>>stream\neeee\n`);
      const bytes = new CountedBytes(latin1Bytes(`%PDF-1.7\n${fragments.join('')}endstream X\n`));
      const reconstruction = reconstructIndex(new ByteSource(bytes), {
        warn: () => {
          // Only reconstruction and its search cost are under test.
        },
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        maxObjectBytes: Number.POSITIVE_INFINITY,
        names: new Map(),
        maxNesting: 256,
        maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
        maxDecodedBytes: 1_048_576,
        maxObjectStreamMembers: 100,
        maxRecoveredObjects: defaultMaxRecoveredObjects(0),
      });
      expect(located(reconstruction)).toStrictEqual([]);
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

  // ISO 32000-1:2008, 7.6.1: the object streams of an encrypted file cannot be decoded without decrypting them.
  it('refuses a file with an Encrypt trailer before it decodes any object stream', () => {
    // Decoding object stream 3 would refuse its two members, more than the one allowed.
    const stream = paddedObjectStream(2, '11 0 12 2', '1 2');
    expect(() => reconstruct(`${stream}trailer\n<</Root 1 0 R>>\n`, 1)).toThrow(expect.objectContaining({ reason: 'max-object-stream-members' }));
    expect(() => reconstruct(`${stream}trailer\n<</Root 1 0 R/Encrypt 2 0 R>>\n`, 1)).toThrow(EncryptedDocumentError);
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
    // The files differ only in their headers: the shared one scans 10 more header bytes and parses nothing for its second and third members, each charged 72 for the row it keeps.
    expect(chargedBy(shared) - chargedBy(paddedObjectStream(1, '11 0', data))).toBe(154);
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
    // The files differ only in their headers: each shared one scans 10 more header bytes when the scan decodes it and again when the copies, whose digests are equal, are read again, its second and third members are each charged 72 for the row they keep, and the copies are compared once whichever members share them.
    expect(chargedBy(twoObjectStreams(3, header, later)) - chargedBy(twoObjectStreams(1, '11 0', later))).toBe(328);
    const { reconstruction } = reconstruct(twoObjectStreams(3, header, later));
    expect([reconstruction.ambiguous, reconstruction.index.get(11)]).toStrictEqual([[], { type: COMPRESSED, location: 4, generation: 0 }]);
  });

  it('walks a large dictionary that members share once, to digest it, and never to compare it with earlier copies', () => {
    const keys = Array.from({ length: 1000 }, (_, index) => `/K${String(index)} 1`).join('');
    // Objects 11 to 13 have their own empty dictionaries in stream 3 and share one dictionary of 1000 entries in the later stream 4.
    const text = `%PDF-1.5\n${paddedStreamObject(3, 3, '11 0 12 5 13 10 ', '<<>> <<>> <<>>')}${paddedStreamObject(4, 3, '11 0 12 0 13 0 ', `<<${keys}>>`)}`;
    const walks = vi.spyOn(Map.prototype, 'values');
    try {
      expect(reconstruct(text).reconstruction.ambiguous).toStrictEqual([11, 12, 13]);
      expect(walks.mock.contexts.filter(map => typeof map === 'object' && map !== null && 'size' in map && map.size === 1000)).toHaveLength(1);
    } finally {
      walks.mockRestore();
    }
  });

  it('compares each copy with the latest copy of its own object, even when the copy shares its span with another object', () => {
    // Objects 11 and 12 share `(a)` in stream 3; in the later stream 4, 11 is `(a)` again and 12 is `(b)`.
    const text = `%PDF-1.5\n${paddedStreamObject(3, 2, '11 0 12 0 ', '(a)')}${paddedStreamObject(4, 2, '11 0 12 4 ', '(a) (b)')}`;
    expect(reconstruct(text).reconstruction.ambiguous).toStrictEqual([12]);
  });

  it('asks the operation whether to stop each time its charges reach a multiple of 65,536 bytes, while it scans, parses an object and compares copies', () => {
    // A stream of 400,000 bytes whose end the parse that finds its object searches for, alone and with a second copy, which the ranking compares with it byte by byte.
    const stream = indirectLength(`q ${'1 '.repeat(200_000)}Q`);
    expect([asksDuring(padded(300_000)), asksDuring(stream), asksDuring(stream + stream.slice('%PDF-1.7\n'.length))]).toStrictEqual([
      [5, 5],
      [7, 7],
      [19, 19],
    ]);
  });

  it.each([
    ['white space', 3 * 65_536 - 1, 2, blankRun],
    ['white space', 3 * 65_536, 3, blankRun],
    ['white space and digits', 3 * 65_536 - 1, 2, longNumber],
    ['white space and digits', 3 * 65_536, 3, longNumber],
  ])('walking back over %s from a keyword obj, %i bytes of it, asks %i times besides the asks of its charges', (_, walked, asks, before) => {
    // The scan charged the bytes walked back over already, so the walk charges nothing and moves no ask of the 3 × 65,536 bytes charged after it.
    const text = strayObj(before, walked);
    const [count, due] = asksDuring(text);
    expect([count - due, reconstruct(text).reconstruction.objects]).toStrictEqual([asks, 1]);
  });

  it('charges each block of the file its scan searches, once', () => {
    expect([chargedBy(padded(5 * 1024)) - chargedBy(padded(4 * 1024)), chargedBy(padded(4 * 1024 + 1)) - chargedBy(padded(4 * 1024))]).toStrictEqual([1024, 1]);
  });

  it('charges each byte it reads finding where a stream whose Length it cannot resolve ends', () => {
    // Both streams run past the first block, which the scan charges whole before it finds the object.
    const short = indirectLength(`q ${'1 '.repeat(1000)}Q`);
    const long = indirectLength(`q ${'1 '.repeat(50_000)}Q`);
    // The search reads each block from the one that holds the data to the end of the file once: forward to the keyword, and backward from the end to it.
    expect([reconstruct(long).reconstruction.objects, chargedBy(long) - chargedBy(short)]).toStrictEqual([2, long.length - short.length]);
  });

  it('charges the white space after a searched endstream once however many times the object is parsed', () => {
    // The index reads the spaces once for white space, which the second parse finds kept, and the backward read for the last keyword reads them once for keywords. Both objects run past the first block, which the scan charges whole before it finds the object.
    expect(chargedBy(searchedObjectStream(6000)) - chargedBy(searchedObjectStream(1000))).toBe(2 * 5000);
  });

  it('charges the bytes it compares between two copies up to the first byte that differs', () => {
    // Copies differing in their last string byte compare 1001 bytes; copies differing in the first compare 2. Everything else they cost is the same.
    expect(chargedBy(copies(`${'a'.repeat(999)}b`)) - chargedBy(copies(`b${'a'.repeat(999)}`))).toBe(999);
  });

  it('charges the values it visits when it compares copies by value', () => {
    // The digests of the strings (egqcoofr) and (uezwcrgw) collide, so both later arrays have the digest of the earlier one and are compared by value.
    const earlier = paddedStreamObject(3, 1, '11 0', `[(egqcoofr) ${'1 '.repeat(99)}]`);
    const equal = `%PDF-1.5\n${earlier}${paddedStreamObject(4, 1, '11 0', `[ (egqcoofr) ${'1 '.repeat(99)}]`)}`;
    const different = `%PDF-1.5\n${earlier}${paddedStreamObject(4, 1, '11 0', `[ (uezwcrgw) ${'1 '.repeat(99)}]`)}`;
    // An equal copy is visited whole, the array, its string and its 99 integers; one whose string differs stops after the array and that string.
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

  it('charges a repeated duplicate-key warning the bytes of a key longer than a loaded document keeps', () => {
    const key = 'K'.repeat(300);
    // As above, with a key of 300 bytes: member 12 repeating the warning is charged 128 plus the 300 bytes of the key.
    expect(
      chargedBy(paddedObjectStream(2, '11 0 12 0 ', `<</${key} 1/${key} 2>>`)) -
        chargedBy(paddedObjectStream(2, '11 0 12 0 ', `<</${key} 1/${key.slice(1)}L 2>>`)),
    ).toBe(428);
  });

  it('repeats every warning of a shared span past its first 1,024 for the member that shares it, a duplicate key after them included', () => {
    const { warnings } = reconstruct(paddedObjectStream(2, '11 0 12 0 ', `<</X [${'/# '.repeat(1100)}] /A 1 /A 2>>`));
    const counts = (objectNumber: number): Partial<Record<string, number>> =>
      Object.fromEntries(
        Array.from(
          Map.groupBy(
            warnings.filter(warning => warning.objectNumber === objectNumber),
            warning => warning.code,
          ),
          ([code, list]) => [code, list.length],
        ),
      );
    expect([counts(11), counts(12)]).toStrictEqual([
      { 'malformed-name-escape': 1100, 'duplicate-key': 1 },
      { 'malformed-name-escape': 1100, 'duplicate-key': 1 },
    ]);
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

  // An object stream's member is entered by the number of its stream, which reaches the latest object of that number.
  it.each([
    ['a later object stream of the same number', oneMemberStreamOf(5, 7, '(new)'), [5, 6, 7]],
    ['a later object of the same number that is no stream', '5 0 obj (replaced) endobj\n', [5, 6]],
  ])('uses an earlier copy of a member whose stream is replaced by %s, and records a member without one as unreadable', (_, later, numbers) => {
    const older = '6 0 obj (older) endobj\n';
    const stream = `5 0 obj\n${streamBody('/Type/ObjStm/N 2/First 10', '6 0 8 4   (m) (only)')}\nendobj\n`;
    const text = `%PDF-1.5\n${older}${stream}${later}`;
    const { reconstruction } = reconstruct(text);
    expect([
      located(reconstruction).map(([number]) => number),
      reconstruction.index.get(6),
      reconstruction.objects,
      reconstruction.index.size,
      reconstruction.ambiguous,
      reconstruction.unreadable,
    ]).toStrictEqual([numbers, { type: IN_FILE, location: text.indexOf(older), generation: 0 }, numbers.length, numbers.length + 5, [5, 6], [8]]);
  });

  // ISO 32000-1:2008, 7.3.10: an object number is a positive integer, and 7.5.4 keeps entry 0 for the head of the free list.
  it.each([
    ['an object', '0 0 obj (zero) endobj\n', [1]],
    ['an object-stream member', oneMemberStreamOf(5, 0, '(member)'), [1, 5]],
  ])('records %s numbered 0 as unreadable', (_, zero, numbers) => {
    const { reconstruction } = reconstruct(`%PDF-1.5\n1 0 obj (one) endobj\n${zero}`);
    expect([located(reconstruction).map(([number]) => number), reconstruction.objects, reconstruction.ambiguous, reconstruction.unreadable]).toStrictEqual([
      numbers,
      numbers.length,
      [],
      [0],
    ]);
  });

  it('keeps the trailer entries of a cross-reference stream numbered 0', () => {
    const { reconstruction } = reconstruct(`%PDF-1.5\n1 0 obj (one) endobj\n0 0 obj\n${streamBody('/Type/XRef/Root 1 0 R', '')}\nendobj\n`);
    expect(reconstruction.trailers.map(trailer => trailer.get(pdfName('Root').bytes))).toStrictEqual([{ kind: 'reference', objectNumber: 1, generation: 0 }]);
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
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
      maxNesting: 256,
      maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
      maxDecodedBytes: 1_048_576,
      maxObjectStreamMembers: 100,
      maxRecoveredObjects: defaultMaxRecoveredObjects(0),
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
        maxObjectBytes: Number.POSITIVE_INFINITY,
        names: new Map(),
        maxNesting,
        maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
        maxDecodedBytes: 1_048_576,
        maxObjectStreamMembers: 100,
        maxRecoveredObjects: defaultMaxRecoveredObjects(0),
      });
    expect(located(nested(3))).toStrictEqual([[1, 'file', 9]]);
    expect(() => nested(2)).toThrow(ResourceLimitError);
    expect(() => nested(2)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });
});

// A value parsed from text.
const parsed = (text: string): PdfObject =>
  parseObject(
    new Lexer({ bytes: latin1Bytes(text), base: 0, final: true }, 0, {
      warn: () => undefined,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
    }),
    256,
  );

// Copies of object 1, a stream with an empty dictionary apart from its Length, holding each of `data` in turn.
const streamCopies = (...data: ReadonlyArray<string>): string => `%PDF-1.4\n${data.map(item => `1 0 obj\n${streamBody('', item)}\nendobj\n`).join('')}`;

// Two strings whose value digests collide.
const COLLIDING = ['(egqcoofr)', '(uezwcrgw)'] as const;

// Object stream `number` holding `members`, each an object number and the text of its value, followed by `padding` spaces, and Flate-encoded when `flate` is set.
const objectStreamText = (number: number, members: ReadonlyArray<readonly [number, string]>, { flate = false, padding = 0 } = {}): string => {
  const pairs: Array<string> = [];
  let body = '';
  for (const [member, text] of members) {
    pairs.push(`${String(member)} ${String(body.length)}`);
    body += `${text} `;
  }
  const header = `${pairs.join(' ')} `;
  const data = header + body + ' '.repeat(padding);
  const dictionary = `/Type/ObjStm/N ${String(members.length)}/First ${String(header.length)}${flate ? '/Filter/FlateDecode' : ''}`;
  return `${String(number)} 0 obj\n${streamBody(dictionary, flate ? latin1Text(deflateZlib(latin1Bytes(data))) : data)}\nendobj\n`;
};

describe('copies compared by digest', () => {
  it('reports copies whose digests collide as differing', () => {
    const [left, right] = COLLIDING.map(text => valueDigest(pdfString(latin1Bytes(text.slice(1, -1)))));
    expect(left).toBe(right);
    const topLevel = `%PDF-1.4\n11 0 obj ${COLLIDING[0]} endobj\n11 0 obj ${COLLIDING[1]} endobj\n`;
    const members = `%PDF-1.5\n${objectStreamText(3, [[11, COLLIDING[0]]])}${objectStreamText(4, [[11, COLLIDING[1]]])}`;
    const mixed = `%PDF-1.5\n11 0 obj ${COLLIDING[0]} endobj\n${objectStreamText(4, [[11, COLLIDING[1]]])}`;
    expect([topLevel, members, mixed].map(text => reconstruct(text).reconstruction.ambiguous)).toStrictEqual([[11], [11], [11]]);
  });

  it.each([8, 16])('decodes each object stream once more to compare %i objects whose copies have equal digests', count => {
    const padding = 1_000_000;
    // Objects 11 onwards have a top-level copy each, then a member copy in stream 3 or 4 by turns, then the latest copy in stream 5, which spells the name differently; the digests of all copies are equal, so each pair is read again.
    const numbers = Array.from({ length: count }, (_, index) => 11 + index);
    const text = [
      '%PDF-1.5\n',
      ...numbers.map(number => `${String(number)} 0 obj /A endobj\n`),
      objectStreamText(
        3,
        numbers.filter(number => number % 2 === 1).map(number => [number, '/A'] as const),
        { flate: true, padding },
      ),
      objectStreamText(
        4,
        numbers.filter(number => number % 2 === 0).map(number => [number, '/A'] as const),
        { flate: true, padding },
      ),
      objectStreamText(
        5,
        numbers.map(number => [number, '/#41'] as const),
        { flate: true, padding },
      ),
    ].join('');
    // Each decode charges more than `padding`, and everything else the reconstruction charges is far less: the scan decodes the three streams once, and the comparisons decode each once more.
    expect(Math.floor(chargedBy(text) / padding)).toBe(6);
    expect(reconstruct(text).reconstruction.ambiguous).toStrictEqual([]);
  });

  it.each([4, 8])('decodes two streams once more when each of %i later streams holds a copy of one object of each', count => {
    const padding = 1_000_000;
    // Streams 3 and 4 hold objects 11 onwards; each later stream holds the latest copies of one object of each, spelled differently, so every later stream pairs with both.
    const numbers = Array.from({ length: count }, (_, index) => 11 + index * 2);
    const text = [
      '%PDF-1.5\n',
      objectStreamText(
        3,
        numbers.map(number => [number, '/A'] as const),
        { flate: true, padding },
      ),
      objectStreamText(
        4,
        numbers.map(number => [number + 1, '/A'] as const),
        { flate: true, padding },
      ),
      ...numbers.map((number, index) =>
        objectStreamText(100 + index, [
          [number, '/#41'],
          [number + 1, '/#41'],
        ]),
      ),
    ].join('');
    // Each decode of stream 3 or 4 charges more than `padding`, and everything else the reconstruction charges is far less: the scan decodes them once, and the comparisons once more.
    expect(Math.floor(chargedBy(text) / padding)).toBe(4);
    expect(reconstruct(text).reconstruction.ambiguous).toStrictEqual([]);
  });

  it.each([
    ['equal', '<</L 2/K 1>>', []],
    ['different', '<</L 2/K 3>>', [12]],
  ])('compares copies kept from earlier streams whose spans together exceed maxDecodedBytes, with %s values', (_, second, ambiguous) => {
    // Streams 3, 4 and 5 hold objects 11 to 13, each a span of 12 bytes; stream 6 holds their latest copies, spelled with the keys in the other order. At a maxDecodedBytes of 60, the spans of streams 3 to 6 total 72 bytes, more than one stream may decode to.
    const text = [
      '%PDF-1.5\n',
      objectStreamText(3, [[11, '<</K 1/L 2>>']]),
      objectStreamText(4, [[12, '<</K 1/L 2>>']]),
      objectStreamText(5, [[13, '<</K 1/L 2>>']]),
      objectStreamText(6, [
        [11, '<</L 2/K 1>>'],
        [12, second],
        [13, '<</L 2/K 1>>'],
      ]),
    ].join('');
    const results = [1_048_576, 60].map(maxDecodedBytes => {
      const { reconstruction, warnings } = reconstruct(text, 100, maxDecodedBytes);
      return [located(reconstruction), reconstruction.ambiguous, warnings];
    });
    const expected = [
      [
        [3, 'file', text.indexOf('3 0 obj')],
        [4, 'file', text.indexOf('4 0 obj')],
        [5, 'file', text.indexOf('5 0 obj')],
        [6, 'file', text.indexOf('6 0 obj')],
        [11, 'compressed', 6],
        [12, 'compressed', 6],
        [13, 'compressed', 6],
      ],
      ambiguous,
      [],
    ];
    expect(results).toStrictEqual([expected, expected]);
  });

  it('groups copies by their whole object number, apart from numbers that agree in their low 16 bits', () => {
    // 65541 is 5 + 65536: between the two copies of object 5, which differ.
    const text = '%PDF-1.4\n5 0 obj (a) endobj\n65541 0 obj (b) endobj\n5 0 obj (c) endobj\n';
    const { reconstruction } = reconstruct(text);
    expect([located(reconstruction), reconstruction.ambiguous]).toStrictEqual([
      [
        [5, 'file', text.lastIndexOf('5 0 obj')],
        [65_541, 'file', text.indexOf('65541')],
      ],
      [5],
    ]);
  });

  it('charges nothing for the data of a stream with one copy', () => {
    // The files differ only in the length of one stream's data, and their Length entries have as many digits.
    expect(chargedBy(streamCopies('x'.repeat(2_000_000))) - chargedBy(streamCopies('x'.repeat(1_000_000)))).toBe(0);
  });

  it('compares copies of a stream whose data differs only in its bytes by that data', () => {
    expect(['abcd', 'abce', 'abc'].map(later => reconstruct(streamCopies('abcd', later)).reconstruction.ambiguous)).toStrictEqual([[], [1], [1]]);
  });

  it.each([4, 8])('decodes each of %i object streams once more when every pair of them shares an object of 100 KB', count => {
    const text = 'a'.repeat(100_000);
    // Each pair of streams shares one object, spelled with its keys in one order in the earlier stream and the other in the later, so each pair is read again. The first pair's values hold strings whose digests collide, so that object differs.
    const spelling = (earlier: boolean, first: boolean): string => {
      const other = first ? (earlier ? COLLIDING[0] : COLLIDING[1]) : '1';
      return earlier ? `<</A (${text})/B ${other}>>` : `<</B ${other}/A (${text})>>`;
    };
    const pairs = Array.from({ length: count }, (_, left) =>
      Array.from({ length: count - left - 1 }, (__, offset) => [left, left + 1 + offset] as const),
    ).flat();
    const file = (padding: number): string =>
      `%PDF-1.5\n${Array.from({ length: count }, (_, stream) =>
        objectStreamText(
          100 + stream,
          pairs.flatMap(([left, right], index) => (left === stream || right === stream ? [[11 + index, spelling(left === stream, index === 0)] as const] : [])),
          { padding },
        ),
      ).join('')}`;
    // The spans total more than maxDecodedBytes. Only the padding after the last member differs between the files, and each decode charges it once: the scan decodes each stream once, and the comparisons once more.
    expect((chargedBy(file(100_000)) - chargedBy(file(0))) / 100_000).toBe(count * 2);
    expect(reconstruct(file(0)).reconstruction.ambiguous).toStrictEqual([11]);
  });

  it('compares copies of a stream whose Length is indirect by the data the scan found before endstream', () => {
    // Read to endstream, both copies hold A; read at the Length that object 9 gives, they would hold A and a line feed, and A and a carriage return.
    const text = '%PDF-1.4\n9 0 obj 2 endobj\n1 0 obj <</Length 9 0 R>>stream\nA\nendstream endobj\n1 0 obj <</Length 9 0 R>>stream\nA\r\nendstream endobj\n';
    const { reconstruction } = reconstruct(text);
    expect([located(reconstruction), reconstruction.ambiguous]).toStrictEqual([
      [
        [1, 'file', text.lastIndexOf('1 0 obj')],
        [9, 'file', 9],
      ],
      [],
    ]);
  });

  it('defaults maxRecoveredObjects to 1,000,000 or one copy per 9 bytes of the file, whichever is larger', () => {
    // 9,000,009 bytes hold 1,000,001 copies of the shortest readable object, 1 0 obj() with no endobj.
    expect([0, 9_000_008, 9_000_009, 90_000_000].map(defaultMaxRecoveredObjects)).toStrictEqual([1_000_000, 1_000_000, 1_000_001, 10_000_000]);
    const shortest = '1 0 obj()'.repeat(3);
    expect(reconstructIndex(new ByteSource(latin1Bytes(shortest)), contextOf([], 100, 1_048_576, 3)).objects).toBe(1);
    expect(() => reconstructIndex(new ByteSource(latin1Bytes(shortest)), contextOf([], 100, 1_048_576, 2))).toThrow(
      expect.objectContaining({ reason: 'max-recovered-objects' }),
    );
  });

  it('records as many readable copies as maxRecoveredObjects and refuses one more', () => {
    // Object 1 twice, object 2, and object stream 3 holding object 11: five readable copies of four objects. Object stream 7 does not decode, so it is not one.
    const undecodable = `7 0 obj\n${streamBody('/Type/ObjStm/N 1/First 4/Filter/UnknownDecode', '9 0 null')}\nendobj\n`;
    const text = `%PDF-1.5\n1 0 obj (a) endobj\n1 0 obj (b) endobj\n2 0 obj (c) endobj\n${objectStreamText(3, [[11, '(d)']])}${undecodable}`;
    const recovered = (maxRecoveredObjects: number): Reconstruction =>
      reconstructIndex(new ByteSource(latin1Bytes(text)), contextOf([], 100, 1_048_576, maxRecoveredObjects));
    expect([recovered(5).ambiguous, recovered(5).unreadable]).toStrictEqual([[1], [7]]);
    expect(() => recovered(4)).toThrow(ResourceLimitError);
    expect(() => recovered(4)).toThrow(expect.objectContaining({ reason: 'max-recovered-objects' }));
  });

  it.each([
    // Members 12 onward share the span member 11 parsed and are each charged 72 for the row they keep, and the member the second case adds also lexes 5 more header bytes. Members 20 and 21 keep no row, and members 10 and 30 parse spans of their own.
    [3, 3337],
    [4, 3414],
  ])(
    'charges the row of each member past the first of %i that share a readable span, and reconstructs at that charge but not one byte under it',
    (shared, charge) => {
      const text = sharedSpans(shared);
      expect(chargedBy(text)).toBe(charge);
      const reconstruction = underAllowance(text, charge);
      expect([located(reconstruction), reconstruction.unreadable]).toStrictEqual([
        [[3, 'file', 9], [10, 'compressed', 3], ...Array.from({ length: shared }, (_, index) => [11 + index, 'compressed', 3]), [30, 'compressed', 3]],
        [20, 21],
      ]);
      expect(() => underAllowance(text, charge - 1)).toThrow(ResourceLimitError);
      expect(() => underAllowance(text, charge - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    },
  );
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
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
    maxNesting: 256,
    maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
    maxDecodedBytes: 1_048_576,
    maxObjectStreamMembers: 100,
    maxRecoveredObjects: defaultMaxRecoveredObjects(0),
  };

  // Damaged files of top-level objects and object streams holding copies of objects 1 to 4 and 20, often equal in other spellings; half the values are one of the two whose digests collide.
  const spelling = fc.oneof(
    fc.constantFrom('1', ' 1', '1.0', '1.00', '(a)', '<61>', '<6 1>', '/A', '/#41', '<</A 1/B 2>>', '<</B 2/A 1>>', '<</A 2/B 1>>', '[1 2]', '[2 1]'),
    fc.constantFrom(...COLLIDING),
  );
  const unit = fc.oneof(
    fc.record({ kind: fc.constant('object' as const), number: fc.integer({ min: 1, max: 4 }), spelling }),
    fc.record({
      kind: fc.constant('stream' as const),
      number: fc.integer({ min: 20, max: 21 }),
      members: fc.array(fc.tuple(fc.constantFrom(1, 2, 3, 4, 20), spelling), { minLength: 1, maxLength: 4 }),
      flate: fc.boolean(),
    }),
  );

  interface ExpectedCopy {
    readonly number: number;
    readonly position: number;
    readonly located: Array<number | string>;
    readonly value: PdfObject;
    /** The copy of the object stream that holds a member. */
    readonly stream?: ExpectedCopy;
  }

  // Whether a cross-reference entry can name `copy`: a member's entry names its stream by number, which reaches the latest copy of that object that an entry can name.
  const nameable = (copies: ReadonlyArray<ExpectedCopy>, { stream }: ExpectedCopy): boolean =>
    stream === undefined || !copies.some(other => other.number === stream.number && other.position > stream.position && nameable(copies, other));

  it('locates the latest copy of each object that an entry can name and reports exactly the objects with a copy whose value differs from it', async () => {
    await fc.assert(
      fc.property(fc.array(unit, { minLength: 1, maxLength: 6 }), units => {
        let text = '%PDF-1.5\n';
        const topLevel: Array<ExpectedCopy> = [];
        const streams: Array<ExpectedCopy> = [];
        for (const item of units) {
          const position = text.length;
          if (item.kind === 'object') {
            text += `${String(item.number)} 0 obj ${item.spelling} endobj\n`;
            topLevel.push({ number: item.number, position, located: [item.number, 'file', position], value: parsed(item.spelling) });
          } else {
            text += objectStreamText(item.number, item.members, { flate: item.flate });
            // An object stream is a copy of its own object, recorded before its members, and equal to another copy only when it holds the same members.
            const stream = {
              number: item.number,
              position,
              located: [item.number, 'file', position],
              value: { kind: 'stream', dictionary: pdfDictionary().entries, data: latin1Bytes(JSON.stringify(item)) },
            } satisfies ExpectedCopy;
            streams.push(stream);
            for (const [number, member] of item.members) {
              streams.push({ number, position, located: [number, 'compressed', item.number], value: parsed(member), stream });
            }
          }
        }
        // Top-level objects are recorded before object streams and their members; among copies at the greatest position, the one recorded first is the latest.
        const copies = [...topLevel, ...streams];
        const numbers = [...new Set(copies.map(copy => copy.number))].toSorted((left, right) => left - right);
        const latest = numbers.map(number =>
          copies
            .filter(copy => copy.number === number && nameable(copies, copy))
            .reduce<ExpectedCopy | undefined>((best, copy) => (best === undefined || copy.position > best.position ? copy : best), undefined),
        );
        const ambiguous = numbers.filter((number, index) =>
          copies.some(copy => copy.number === number && !deepEqual(copy.value, latest[index]?.value ?? copy.value, 'strict')),
        );
        const { reconstruction, warnings } = reconstruct(text);
        expect([located(reconstruction), reconstruction.ambiguous, reconstruction.unreadable, warnings]).toStrictEqual([
          latest.flatMap(copy => (copy === undefined ? [] : [copy.located])),
          ambiguous,
          numbers.filter((_, index) => latest[index] === undefined),
          [],
        ]);
      }),
    );
  });

  it('rebuilds the index the cross-reference chain of an intact file gives', async () => {
    await fc.assert(
      fc.property(files, pdf => {
        const source = new ByteSource(pdf.bytes);
        const startxref = locateStartxref(source)?.offset ?? -1;
        const chain = readSectionChain(source, { startxref, shift: 0 }, { ...context, endstreams: new EndstreamIndex(source) });
        const expected = ObjectIndex.fromSections(searchOrder(chain));
        const rebuilt = reconstructIndex(source, context).index;
        const numbers = [...expected.inUse()];
        expect([[...rebuilt.inUse()], numbers.map(number => rebuilt.get(number))]).toStrictEqual([numbers, numbers.map(number => expected.get(number))]);
      }),
    );
  });

  it('reconstructs the same index whatever the segment sizes', async () => {
    await fc.assert(
      fc.property(files, fc.integer({ min: 1, max: 64 }), (pdf, size) => {
        const chunks = Array.from({ length: Math.ceil(pdf.bytes.length / size) }, (_, index) => pdf.bytes.subarray(index * size, index * size + size));
        expect(summary(reconstructIndex(new ByteSource(chunks), context))).toStrictEqual(summary(reconstructIndex(new ByteSource(pdf.bytes), context)));
      }),
    );
  });
});
