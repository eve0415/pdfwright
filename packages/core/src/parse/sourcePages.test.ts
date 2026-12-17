import type { RandomAccessSource } from './sourcePages.ts';

import { describe, expect, it } from 'vitest';

import { AllocationLengthError } from '../error/allocation.ts';
import { WorkBudget } from '../error/workBudget.ts';
import { isSourceStreamBytes, memoryStreamBytes } from '../object/streamBytes.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { ByteSource } from './byteSource.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from './lexer.ts';
import { chargeLexer, parseObject } from './parseObject.ts';
import { SourcePages } from './sourcePages.ts';

const sourceOf = (bytes: Uint8Array, reads: Array<readonly [number, number]> = []): RandomAccessSource => ({
  byteLength: bytes.length,
  read(offset, target) {
    reads.push([offset, target.length]);
    target.set(bytes.subarray(offset, offset + target.length));
    return target.length;
  },
});

const segmentsOf = (bytes: Uint8Array, size: number): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size));

// 9,000 bytes of `a` with `endstream` from 4,090, across offsets 4,096 and 4,097, white space and a comment from 8,186 to 8,195, across 8,192 and 8,194, and `x` from there to the end.
const file = latin1Bytes(`${'a'.repeat(4090)}endstream${'a'.repeat(4087)}   %ab\n   ${'x'.repeat(804)}`);

// The value a parse at 4,000 reads and what it charges.
const parsedAt4000 = (source: ByteSource) => {
  const meter = new WorkBudget(1_000_000, 'max-processed-bytes', 'test');
  const value = source.parseAt(
    4000,
    { warn: () => undefined, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
    meter,
    (window, local, context, parseMeter) => {
      const lexer = new Lexer(window, local, context);
      try {
        return parseObject(lexer, 64);
      } finally {
        chargeLexer(parseMeter, lexer);
      }
    },
  );
  return [value, meter.used];
};

// The bytes and end of the string token a parse at `offset` reads, and what it charges.
const stringAt = (source: ByteSource, offset: number) => {
  const meter = new WorkBudget(1_000_000, 'max-processed-bytes', 'test');
  const token = source.parseAt(
    offset,
    { warn: () => undefined, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
    meter,
    (window, local, context, parseMeter) => {
      const lexer = new Lexer(window, local, context);
      try {
        const next = lexer.next();
        return next.kind === 'string' ? [[...next.bytes], window.base + next.end] : [];
      } finally {
        chargeLexer(parseMeter, lexer);
      }
    },
  );
  return [token, meter.used];
};

describe('a source read in pages', () => {
  it.each([4096, 4097])('reads as the segment array of pages of %i bytes', size => {
    const paged = new ByteSource(sourceOf(file), { pageBytes: size, cacheBytes: 2 * size });
    const segmented = new ByteSource(segmentsOf(file, size));
    const endstream = Array.from(latin1Bytes('endstream'));
    const read = (source: ByteSource) => ({
      length: source.length,
      bytes: [size - 1, size, size + 1, 8999, 9000].map(offset => source.byteAt(offset)),
      indexOf: source.indexOf(endstream, 0),
      before: source.indexOf(endstream, 0, 4090),
      lastIndexOf: source.lastIndexOf(endstream),
      blank: source.blankRun(8186, true, 9000, false),
      spanned: [source.segmentsSpanned(0, size), source.segmentsSpanned(0, size + 1), source.segmentsSpanned(size - 1, 2 * size + 1)],
      window: (({ base, bytes, final }) => [base, bytes.length, final])(source.window(size)),
      last: (({ base, bytes, final }) => [base, bytes.length, final])(source.window(8999)),
      copy: Array.from(source.slice(4088, 4101)),
    });
    expect(read(paged)).toStrictEqual(read(segmented));
    expect(read(paged)).toStrictEqual({
      length: 9000,
      bytes: size === 4096 ? [0x72, 0x65, 0x61, 0x78, undefined] : [0x65, 0x61, 0x6d, 0x78, undefined],
      indexOf: 4090,
      before: -1,
      lastIndexOf: 4090,
      blank: { end: 8196, comment: false },
      spanned: [1, 2, 3],
      window: [size, size, false],
      last: [2 * size, 9000 - 2 * size, true],
      copy: Array.from(latin1Bytes('aaendstreamaa')),
    });
  });

  it('keeps the pages used last, dropping the one used least recently, and reads a copy past them', () => {
    const reads: Array<readonly [number, number]> = [];
    const source = new ByteSource(sourceOf(file, reads), { pageBytes: 4096, cacheBytes: 8192 });
    // Pages 0, 1, 0 again, then 2, which drops page 1, the one used least recently; reading page 1 again then drops page 0, and the copy is read past the cache.
    for (const offset of [0, 4096, 1, 8192, 4097, 2]) {
      source.byteAt(offset);
    }
    source.slice(100, 200);
    source.byteAt(3);
    expect(reads).toStrictEqual([
      [0, 4096],
      [4096, 4096],
      [8192, 808],
      [4096, 4096],
      [0, 4096],
      [100, 100],
    ]);
  });

  // A dictionary of three pages from 4,000, in a file of five pages, whose string ends in page 1: the attempt in page 0 reads it into the cache and runs out of it, and the parse over the view takes page 0 from the cache and reads pages 1 and 2 past it, each once, and no page after the one where the dictionary ends (ISO 32000-1:2008, 7.2).
  it('parses a value across pages reading each page it reaches once, in reads of at most a page, as a parse of the file in one array', () => {
    const text = `${' '.repeat(4000)}<</A (${'p'.repeat(3000)}) /B [${'1 '.repeat(2500)}]>>${' '.repeat(10_000)}`;
    const bytes = latin1Bytes(text);
    const reads: Array<readonly [number, number]> = [];
    const paged = parsedAt4000(new ByteSource(sourceOf(bytes, reads), { pageBytes: 4096, cacheBytes: 8192 }));
    expect([bytes.length > 4 * 4096, text.indexOf(')') < 2 * 4096, text.indexOf('>>') + 2 < 3 * 4096, paged, reads]).toStrictEqual([
      true,
      true,
      true,
      parsedAt4000(new ByteSource(bytes)),
      [
        [0, 4096],
        [4096, 4096],
        [8192, 4096],
      ],
    ]);
  });

  // ISO 32000-1:2008, 7.3.4.2, Table 3: an escape, an octal code, a REVERSE SOLIDUS before an end-of-line marker and an end-of-line marker alone each decode the same when a page ends inside them, each page read once.
  it.each([
    { name: 'a REVERSE SOLIDUS as the last byte of a page before n', head: '(ab\\', tail: 'ncd)', decoded: 'ab\ncd' },
    { name: 'an octal code split after its first digit', head: String.raw`(a\1`, tail: '01b)', decoded: 'aAb' },
    { name: 'a REVERSE SOLIDUS as the last byte of a page before CR LF', head: '(a\\', tail: '\r\nb)', decoded: 'ab' },
    { name: 'a CR ending a page after a REVERSE SOLIDUS before LF', head: '(a\\\r', tail: '\nb)', decoded: 'ab' },
    { name: 'a CR ending a page before LF', head: '(a\r', tail: '\nb)', decoded: 'a\nb' },
  ])('decodes a literal string across pages on $name, as in one array', ({ head, tail, decoded }) => {
    const start = 4096 - head.length;
    const bytes = latin1Bytes(`${' '.repeat(start)}${head}${tail}${' '.repeat(5000)}`);
    const reads: Array<readonly [number, number]> = [];
    const paged = stringAt(new ByteSource(sourceOf(bytes, reads), { pageBytes: 4096, cacheBytes: 8192 }), start);
    expect([paged, reads]).toStrictEqual([
      [[[...latin1Bytes(decoded)], 4096 + tail.length], stringAt(new ByteSource(bytes), start)[1]],
      [
        [0, 4096],
        [4096, 4096],
      ],
    ]);
  });

  it('charges stream data as the views a segment array gives: nothing within a page, a wrapper and a view per page across pages', () => {
    const source = new ByteSource(sourceOf(file), { pageBytes: 4096, cacheBytes: 8192 });
    const segmented = new ByteSource(segmentsOf(file, 4096));
    const meter = new WorkBudget(1_000_000, 'max-processed-bytes', 'test');
    const inside = source.streamBytes(10, 4096, meter);
    const charged = meter.used;
    const across = source.streamBytes(4000, 8200, meter);
    const reference = new WorkBudget(1_000_000, 'max-processed-bytes', 'test');
    const views = [segmented.streamBytes(10, 4096, reference), segmented.streamBytes(4000, 8200, reference)];
    expect([isSourceStreamBytes(inside), isSourceStreamBytes(across), charged, meter.used, reference.used]).toStrictEqual([
      true,
      true,
      0,
      128 + 256 * 3,
      128 + 256 * 3,
    ]);
    expect([memoryStreamBytes(inside), memoryStreamBytes(across)]).toStrictEqual(views);
  });
});

describe('a range read of the source', () => {
  it.each([
    ['a negative', 10, 5],
    ['a fractional', 0, 1.5],
  ])('throws AllocationLengthError for %s length before charging it or asking the source', (_, start, end) => {
    const reads: Array<readonly [number, number]> = [];
    const charges: Array<number> = [];
    const pages = new SourcePages(sourceOf(file, reads), { pageBytes: 4096, cacheBytes: 8192, chargeRead: length => charges.push(length) });
    const read = () => pages.readRange(start, end, false);
    expect(read).toThrow(AllocationLengthError);
    expect(read).toThrow(expect.objectContaining({ length: end - start }));
    expect(Array.from(pages.readRange(4, 8, false))).toStrictEqual(Array.from(file.subarray(4, 8)));
    expect({ reads, charges }).toStrictEqual({ reads: [[4, 4]], charges: [4] });
  });
});
