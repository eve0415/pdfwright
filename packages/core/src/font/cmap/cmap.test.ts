import type { CMapCode } from './mappingTable.ts';
import type { CidMapping, CodespaceRange } from './parseCMap.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { latin1Bytes } from '../../testing/pdfBuilder.ts';

import { CMap } from './cmap.ts';
import { parseCMap } from './parseCMap.ts';

const cmapOf = (text: string, parent?: CMap): CMap => new CMap(parseCMap(latin1Bytes(text), 32), parent);

describe('CMaps', () => {
  it('reads each byte as an invalid 1-byte code when no codespace range is defined', () => {
    expect(cmapOf('').read(Uint8Array.of(0x41, 0x42), 0, { checks: 0 })).toStrictEqual({ code: { value: 0x41, length: 1 }, valid: false });
  });

  it('consumes an invalid code by the shortest codespace range of the CMap its usecmap names, when it defines none of its own', () => {
    const parent = cmapOf('1 begincodespacerange <8000> <80FF> endcodespacerange');
    const child = cmapOf('/Parent usecmap', parent);
    // 9.7.6.3 a): the first byte 90 matches the first byte of no range, so the range with the shortest codes, here 2 bytes, decides.
    expect([child.read(Uint8Array.of(0x90, 0x00, 0x41, 0x41), 0, { checks: 0 }), child.read(Uint8Array.of(0x80, 0x01), 0, { checks: 0 })]).toStrictEqual([
      { code: { value: 0x90_00, length: 2 }, valid: false },
      { code: { value: 0x80_01, length: 2 }, valid: true },
    ]);
  });

  it('takes the character collection, notdef mappings and text of the CMap its usecmap names', () => {
    const parent = cmapOf(
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginnotdefrange <00> <1F> 1 endnotdefrange 1 beginbfchar <41> <0042> endbfchar',
    );
    const child = cmapOf('/Parent usecmap 1 begincidchar <41> 7 endcidchar', parent);
    expect([
      child.cidSystemInfo,
      child.cid({ value: 0x05, length: 1 }),
      child.cid({ value: 0x41, length: 1 }),
      child.unicode({ value: 0x41, length: 1 }),
    ]).toStrictEqual([{ registry: latin1Bytes('Adobe'), ordering: latin1Bytes('Japan1'), supplement: 6 }, 1, 7, 'B']);
  });

  it('compares a valid code only with the codespace ranges of the lengths it tries, each counted as a check', () => {
    const wide = Array.from({ length: 100 }, (_, index) => `<${index.toString(16).padStart(8, '0')}> <${index.toString(16).padStart(8, '0')}>`);
    const parsed = parseCMap(latin1Bytes(`101 begincodespacerange ${wide.join(' ')} <00> <7F> endcodespacerange`), 32);
    // A range is compared with a code by reading its lower bound, so the ranges whose bound is read are the ranges compared.
    const compared = new Set<number>();
    const codespaces = parsed.codespaces.map(({ low, high }, index): CodespaceRange => ({
      get low(): Uint8Array {
        compared.add(index);
        return low;
      },
      high,
    }));
    const cmap = new CMap({ ...parsed, codespaces });
    compared.clear();
    const budget = { checks: 0 };
    const read = cmap.read(Uint8Array.of(0x41, 0x00, 0x00, 0x00), 0, budget);
    expect([read, [...compared], budget.checks]).toStrictEqual([{ code: { value: 0x41, length: 1 }, valid: true }, [100], 1]);
  });

  it('shares the codespace ranges a usecmap inherits instead of indexing them again, and still counts each comparison with them', () => {
    const wide = Array.from({ length: 100 }, (_, index) => `<${index.toString(16).padStart(8, '0')}> <${index.toString(16).padStart(8, '0')}>`);
    const parsed = parseCMap(latin1Bytes(`101 begincodespacerange ${wide.join(' ')} <00> <7F> endcodespacerange`), 32);
    // A range is compared or indexed by reading its lower bound, so the ranges whose bound is read are the ranges touched.
    const touched = new Set<number>();
    const codespaces = parsed.codespaces.map(({ low, high }, index): CodespaceRange => ({
      get low(): Uint8Array {
        touched.add(index);
        return low;
      },
      high,
    }));
    const parent = new CMap({ ...parsed, codespaces });
    touched.clear();
    const child = cmapOf('/Parent usecmap 1 begincodespacerange <8000> <80FF> endcodespacerange', parent);
    const built = [...touched];
    const budget = { checks: 0 };
    const reads = [child.read(Uint8Array.of(0x41, 0x00, 0x00, 0x00), 0, budget), child.read(Uint8Array.of(0x80, 0x01, 0x00, 0x00), 0, budget)];
    // The 1-byte code is compared with the inherited 1-byte range; the 2-byte code fails that range and then matches the child's own.
    expect([built, reads, [...touched], budget.checks]).toStrictEqual([
      [],
      [
        { code: { value: 0x41, length: 1 }, valid: true },
        { code: { value: 0x80_01, length: 2 }, valid: true },
      ],
      [100],
      3,
    ]);
  });

  it('gives U+FFFD where incrementing a bfrange destination passes U+FFFF', () => {
    // ISO 32000-1:2008, 9.10.3: a destination whose last byte passes 255 over the range gives a result that "is undefined"; a code unit past 0xFFFF is no UTF-16.
    const cmap = cmapOf('1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <00> <02> <FFFF> endbfrange');
    expect([0, 1, 2].map(value => cmap.unicode({ value, length: 1 }))).toStrictEqual(['\uFFFF', '\uFFFD', '\uFFFD']);
  });

  it('increments the last code unit of a destination that ends in a surrogate pair after other text', () => {
    const cmap = cmapOf('1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <00> <01> <0041D83DDE00> endbfrange');
    expect([0, 1].map(value => cmap.unicode({ value, length: 1 }))).toStrictEqual(['A\u{1F600}', 'A\u{1F601}']);
  });

  it('gives U+FFFD for the high surrogate an increment leaves unpaired by taking the last unit past the low surrogates', () => {
    const cmap = cmapOf('1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <00> <02> <0041D83DDFFF> endbfrange');
    expect([0, 1, 2].map(value => cmap.unicode({ value, length: 1 }))).toStrictEqual(['A\u{1F7FF}', 'A\uFFFD\uE000', 'A\uFFFD\uE001']);
  });

  it('pairs a second-to-last high surrogate with a last unit an increment takes into the low surrogates', () => {
    const cmap = cmapOf('1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <00> <01> <0041D83DDBFF> endbfrange');
    expect([0, 1].map(value => cmap.unicode({ value, length: 1 }))).toStrictEqual(['A\uFFFD\uFFFD', 'A\u{1F400}']);
  });

  it('gives U+FFFD where incrementing a destination after other text passes U+FFFF', () => {
    const cmap = cmapOf('1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <00> <01> <0041FFFF> endbfrange');
    expect([0, 1].map(value => cmap.unicode({ value, length: 1 }))).toStrictEqual(['A\uFFFF', 'A\uFFFD']);
  });
});

const hexOf = (bytes: ReadonlyArray<number>): string => `<${bytes.map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// Whether `bytes` from `offset` match `range` byte for byte over its whole length.
const matches = (range: CodespaceRange, bytes: Uint8Array, offset: number): boolean =>
  offset + range.low.length <= bytes.length &&
  [...range.low].every((low, index) => (bytes[offset + index] ?? -1) >= low && (bytes[offset + index] ?? 256) <= (range.high[index] ?? -1));

const codeHex = (value: number, length: number): string => `<${value.toString(16).padStart(length * 2, '0')}>`;

// A single-code mapping wins over any range. Among ranges, the highest lower bound wins; equal bounds and duplicate singles prefer the last definition.
const linearMapping = (mappings: ReadonlyArray<CidMapping>, { length, value }: CMapCode): CidMapping | undefined =>
  mappings.findLast(mapping => mapping.length === length && mapping.low === value && mapping.high === value) ??
  mappings.reduce<CidMapping | undefined>((best, mapping) => {
    if (mapping.length === length && mapping.low <= value && value <= mapping.high && (best === undefined || best.low <= mapping.low)) {
      return mapping;
    }
    return best;
  }, undefined);

describe('properties', () => {
  // Codespace ranges of 1 to 4 bytes over the byte values 0 to 7, so that random strings often match a range in part.
  const bound = fc.integer({ min: 0, max: 7 });
  const range = fc
    .integer({ min: 1, max: 4 })
    .chain(length => fc.array(fc.tuple(bound, bound), { minLength: length, maxLength: length }))
    .map((pairs): CodespaceRange => ({ low: Uint8Array.from(pairs, ([a, b]) => Math.min(a, b)), high: Uint8Array.from(pairs, ([a, b]) => Math.max(a, b)) }));

  const length = fc.integer({ min: 1, max: 4 });
  const value = fc.integer({ min: 0, max: 64 });
  const codeRange = fc.record({ length, low: value, high: value });

  it('agrees with a linear scan for sorted and unsorted CMaps with overlapping, nested, duplicate and reversed ranges', () => {
    fc.assert(
      fc.property(length, fc.integer({ min: 0, max: 40 }), fc.array(codeRange, { maxLength: 15 }), (size, base, extra) => {
        const local = (low: number, high: number) => ({ length: size, low: base + low, high: base + high });
        const mappings = [local(0, 16), local(7, 20), local(4, 6), local(7, 13), local(7, 13), local(10, 10), local(10, 10), local(15, 11), ...extra].map(
          (mapping, index): CidMapping => ({ ...mapping, cid: 0x40_00 + index * 256 }),
        );
        const codes = [1, 2, 3, 4].flatMap(length => Array.from({ length: 66 }, (_, value): CMapCode => ({ length, value })));
        for (const input of [mappings, mappings.toSorted((left, right) => left.length - right.length || left.low - right.low)]) {
          const rows = input.map(({ length, low, high, cid }) => [`${codeHex(low, length)} ${codeHex(high, length)}`, cid] as const);
          const cids = rows.map(([bounds, cid]) => `${bounds} ${String(cid)}`).join(' ');
          const unicode = rows.map(([bounds, cid]) => `${bounds} ${codeHex(cid, 2)}`).join(' ');
          const count = String(rows.length);
          const cmap = cmapOf(
            `${count} begincidrange ${cids} endcidrange ${count} beginnotdefrange ${cids} endnotdefrange ${count} beginbfrange ${unicode} endbfrange`,
          );
          expect(codes.map(code => [cmap.mapped(code), cmap.notdef(code), cmap.unicode(code)])).toStrictEqual(
            codes.map(code => {
              const mapping = linearMapping(input, code);
              if (mapping === undefined) {
                return [undefined, undefined, undefined];
              }
              const mapped = mapping.cid + code.value - mapping.low;
              return [mapped, mapping.cid, String.fromCodePoint(mapped)];
            }),
          );
        }
      }),
    );
  });

  it('splits any string into codes that consume it exactly, each valid one matching a range and each invalid one matching none', () => {
    fc.assert(
      fc.property(fc.array(range, { maxLength: 6 }), fc.uint8Array({ max: 7, maxLength: 24 }), (ranges, bytes) => {
        const text = `${String(ranges.length)} begincodespacerange ${ranges.map(({ low, high }) => `${hexOf([...low])} ${hexOf([...high])}`).join(' ')} endcodespacerange`;
        const cmap = cmapOf(text);
        const budget = { checks: 0 };
        let consumed = 0;
        while (consumed < bytes.length) {
          const { code, valid } = cmap.read(bytes, consumed, budget);
          const remaining = bytes.length - consumed;
          // 9.7.6.2: a valid code is the shortest one that matches a range of its length; 9.7.6.3: an invalid code matches no range.
          const matching = ranges.filter(candidate => matches(candidate, bytes, consumed)).map(candidate => candidate.low.length);
          expect([code.length >= 1 && code.length <= Math.min(4, remaining), valid ? Math.min(...matching) : matching.length]).toStrictEqual([
            true,
            valid ? code.length : 0,
          ]);
          consumed += code.length;
        }
        expect(consumed).toBe(bytes.length);
      }),
    );
  });
});
