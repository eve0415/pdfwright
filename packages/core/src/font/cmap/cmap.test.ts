import type { CMapCode } from './mappingTable.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { currentMeter } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes } from '../../testing/pdfBuilder.ts';

import { CMap } from './cmap.ts';
import { parseCMap } from './parseCMap.ts';

// A CMap built inside an operation, which charges the search of a parent's codespace ranges.
const cmapOf = (text: string, parent?: CMap): CMap => inOperation(() => new CMap(parseCMap(latin1Bytes(text), 32), parent));

const readWithChecks = (cmap: CMap, ...bytes: Array<number>) => {
  const budget = { checks: 0 };
  const result = cmap.read(Uint8Array.of(...bytes), 0, budget);
  return [result, budget.checks];
};

// What `run` returns and the processed bytes it charges, run inside an operation.
const charged = <T>(run: () => T): readonly [T, number] =>
  inOperation(() => {
    const meter = currentMeter();
    const before = meter.used;
    const result = run();
    return [result, meter.used - before];
  });

// A CMap built inside an operation, with the processed bytes building it charged.
const built = (text: string, parent?: CMap): readonly [CMap, number] => charged(() => new CMap(parseCMap(latin1Bytes(text), 32), parent));

// A CMap file defining the one-byte codespace range of `code` alone.
const range = (code: number): string =>
  `1 begincodespacerange <${code.toString(16).padStart(2, '0')}> <${code.toString(16).padStart(2, '0')}> endcodespacerange`;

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

  it('consumes an invalid code by the shortest codespace range of a usecmap chain, its own range shorter than the one it inherits', () => {
    const parent = cmapOf('1 begincodespacerange <8000> <80FF> endcodespacerange');
    const child = cmapOf('/Parent usecmap 1 begincodespacerange <00> <7F> endcodespacerange', parent);
    // 9.7.6.3 a): the first byte FF matches the first byte of no range, so the range with the shortest codes, the child's 1-byte range, decides, not the parent's 2-byte one.
    expect([child.read(Uint8Array.of(0xff, 0xff), 0, { checks: 0 }), child.read(Uint8Array.of(0x80, 0x01), 0, { checks: 0 })]).toStrictEqual([
      { code: { value: 0xff, length: 1 }, valid: false },
      { code: { value: 0x80_01, length: 2 }, valid: true },
    ]);
  });

  it('takes the character collection, notdef mappings and text of the CMap its usecmap names', () => {
    const parent = cmapOf(
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginnotdefrange <00> <1F> 1 endnotdefrange 1 beginbfchar <41> <0042> endbfchar',
    );
    const child = cmapOf('/Parent usecmap 1 begincidchar <41> 7 endcidchar', parent);
    expect(
      inOperation(() => [
        child.cidSystemInfo,
        child.notdef({ value: 0x05, length: 1 }),
        child.mapped({ value: 0x41, length: 1 }),
        child.unicode({ value: 0x41, length: 1 }),
      ]),
    ).toStrictEqual([{ registry: latin1Bytes('Adobe'), ordering: latin1Bytes('Japan1'), supplement: 6 }, 1, 7, 'B']);
  });

  it('charges 16 processed bytes for each CMap of the usecmap chain a lookup searches past the one it is asked', () => {
    // Codes 1 to 4 are mapped by the root, the first and second child and the CMap asked, three CMaps of the chain apart; code 5 by none.
    const root = cmapOf('1 begincidchar <01> 1 endcidchar 1 beginnotdefchar <01> 11 endnotdefchar 1 beginbfchar <01> <0031> endbfchar');
    const first = cmapOf('/Root usecmap 1 begincidchar <02> 2 endcidchar 1 beginnotdefchar <02> 12 endnotdefchar 1 beginbfchar <02> <0032> endbfchar', root);
    const second = cmapOf('/First usecmap 1 begincidchar <03> 3 endcidchar 1 beginnotdefchar <03> 13 endnotdefchar 1 beginbfchar <03> <0033> endbfchar', first);
    const asked = cmapOf(
      '/Second usecmap 1 begincidchar <04> 4 endcidchar 1 beginnotdefchar <04> 14 endnotdefchar 1 beginbfchar <04> <0034> endbfchar',
      second,
    );
    const codes = [4, 3, 2, 1, 5].map(value => ({ value, length: 1 }));
    expect(codes.map(code => [charged(() => asked.mapped(code)), charged(() => asked.notdef(code)), charged(() => asked.unicode(code))])).toStrictEqual([
      [
        [4, 0],
        [14, 0],
        ['4', 0],
      ],
      [
        [3, 16],
        [13, 16],
        ['3', 16],
      ],
      [
        [2, 32],
        [12, 32],
        ['2', 32],
      ],
      [
        [1, 48],
        [11, 48],
        ['1', 48],
      ],
      [
        [undefined, 48],
        [undefined, 48],
        [undefined, 48],
      ],
    ]);
  });

  it('compares a valid code only with the codespace ranges of the lengths it tries, each counted as a check', () => {
    const wide = Array.from({ length: 100 }, (_, index) => `<${index.toString(16).padStart(8, '0')}> <${index.toString(16).padStart(8, '0')}>`);
    const cmap = cmapOf(`101 begincodespacerange ${wide.join(' ')} <00> <7F> endcodespacerange`);
    const budget = { checks: 0 };
    const read = cmap.read(Uint8Array.of(0x41, 0x00, 0x00, 0x00), 0, budget);
    // The 1-byte range is read last, so a read that compared any 4-byte range first would count more than one check.
    expect([read, budget.checks]).toStrictEqual([{ code: { value: 0x41, length: 1 }, valid: true }, 1]);
  });

  it('compares a code with the codespace ranges a usecmap inherits, and counts each comparison with them', () => {
    const wide = Array.from({ length: 100 }, (_, index) => `<${index.toString(16).padStart(8, '0')}> <${index.toString(16).padStart(8, '0')}>`);
    const parent = cmapOf(`101 begincodespacerange ${wide.join(' ')} <00> <7F> endcodespacerange`);
    const child = cmapOf('/Parent usecmap 1 begincodespacerange <8000> <80FF> endcodespacerange', parent);
    const budget = { checks: 0 };
    const reads = [child.read(Uint8Array.of(0x41, 0x00, 0x00, 0x00), 0, budget), child.read(Uint8Array.of(0x80, 0x01, 0x00, 0x00), 0, budget)];
    // The 1-byte code is compared with the inherited 1-byte range; the 2-byte code fails that range and then matches the child's own.
    expect([reads, budget.checks]).toStrictEqual([
      [
        { code: { value: 0x41, length: 1 }, valid: true },
        { code: { value: 0x80_01, length: 2 }, valid: true },
      ],
      3,
    ]);
  });

  it('compares a range a usecmap chain defines twice once, and a range a file repeats once', () => {
    const parent = cmapOf('2 begincodespacerange <00> <7F> <8000> <80FF> endcodespacerange');
    const child = cmapOf('/Parent usecmap 3 begincodespacerange <8000> <80FF> <9000> <90FF> <9000> <90FF> endcodespacerange', parent);
    const budget = { checks: 0 };
    // A code that matches no range is compared with each range of its length, the one 1-byte and the two 2-byte ranges, and then with every range of the chain for its length as an invalid code, each once.
    const read = child.read(Uint8Array.of(0xa0, 0x00), 0, budget);
    expect([read, budget.checks]).toStrictEqual([{ code: { value: 0xa0, length: 1 }, valid: false }, 1 + 2 + 3]);
  });

  it('keeps codespace order and removes repeated ranges across three levels without sharing a sibling’s ranges', () => {
    const grandparent = cmapOf('2 begincodespacerange <00> <7F> <8000> <80FF> endcodespacerange');
    const parent = cmapOf('3 begincodespacerange <40> <5F> <8000> <80FF> <9000> <90FF> endcodespacerange', grandparent);
    const child = cmapOf('5 begincodespacerange <00> <7F> <9000> <90FF> <40> <5F> <20> <3F> <20> <3F> endcodespacerange', parent);
    const sibling = cmapOf('2 begincodespacerange <60> <6F> <20> <3F> endcodespacerange', parent);
    expect([
      readWithChecks(child, 0x30),
      readWithChecks(child, 0x41),
      readWithChecks(child, 0x70),
      readWithChecks(child, 0x90, 0x12),
      readWithChecks(child, 0x80, 0x12),
      readWithChecks(child, 0xff, 0xff),
      readWithChecks(sibling, 0x30),
      readWithChecks(sibling, 0x68),
      readWithChecks(parent, 0x30),
    ]).toStrictEqual([
      [{ code: { value: 0x30, length: 1 }, valid: true }, 1],
      [{ code: { value: 0x41, length: 1 }, valid: true }, 2],
      [{ code: { value: 0x70, length: 1 }, valid: true }, 3],
      [{ code: { value: 0x90_12, length: 2 }, valid: true }, 4],
      [{ code: { value: 0x80_12, length: 2 }, valid: true }, 5],
      [{ code: { value: 0xff, length: 1 }, valid: false }, 10],
      [{ code: { value: 0x30, length: 1 }, valid: true }, 2],
      [{ code: { value: 0x68, length: 1 }, valid: true }, 1],
      [{ code: { value: 0x30, length: 1 }, valid: true }, 2],
    ]);
  });

  it('charges 16 processed bytes for each inherited key it copies, copying the sets of keys no more than twice the size of the keys it adds', () => {
    const [three] = built('3 begincodespacerange <00> <00> <01> <01> <02> <02> endcodespacerange');
    // Over 3 inherited keys, 1 added key copies none, 2 copy all 3, and 2 ranges of which 1 is inherited add 1 and copy none.
    const over = [
      built(range(0x10), three)[1],
      built('2 begincodespacerange <10> <10> <11> <11> endcodespacerange', three)[1],
      built('2 begincodespacerange <10> <10> <00> <00> endcodespacerange', three)[1],
    ];
    // A chain of CMaps each adding one key holds sets of 1, 2, 3, then 3 and 1, then 5.
    let cmap = built(range(0x20))[0];
    const chain: Array<number> = [];
    for (const code of [0x21, 0x22, 0x23, 0x24]) {
      const [next, charge] = built(range(code), cmap);
      chain.push(charge);
      cmap = next;
    }
    expect([over, chain]).toStrictEqual([
      [0, 48, 0],
      [16, 32, 0, 64],
    ]);
  });

  it('looks a range up in its own keys and in fewer sets of inherited keys than log2 of their count, however the chain grew', () => {
    // CMaps adding 60, 59, …, 1 ranges, 1,830 keys.
    let cmap: CMap | undefined;
    let next = 0;
    for (let count = 60; count >= 1; count--) {
      const codes = Array.from({ length: count }, (_, index) => (next + index).toString(16).padStart(4, '0'));
      next += count;
      cmap = cmapOf(`${String(count)} begincodespacerange ${codes.map(code => `<${code}> <${code}>`).join(' ')} endcodespacerange`, cmap);
    }
    const parent = cmap;
    using has = vi.spyOn(Set.prototype, 'has');
    cmapOf('1 begincodespacerange <ffff> <ffff> endcodespacerange', parent);
    // One probe of the CMap's own keys and one of each of the 5 inherited sets; copying only sets no larger than the keys added left 60.
    expect(has.mock.calls.length).toBe(6);
  });

  it("still finds a range a grandparent defines once its parent has copied the grandparent's keys", () => {
    const grandparent = cmapOf('1 begincodespacerange <20> <20> endcodespacerange');
    const parent = cmapOf('1 begincodespacerange <40> <40> endcodespacerange', grandparent);
    const child = cmapOf('2 begincodespacerange <60> <60> <20> <20> endcodespacerange', parent);
    expect([0x60, 0x40, 0x20].map(byte => readWithChecks(child, byte))).toStrictEqual([
      [{ code: { value: 0x60, length: 1 }, valid: true }, 1],
      [{ code: { value: 0x40, length: 1 }, valid: true }, 2],
      [{ code: { value: 0x20, length: 1 }, valid: true }, 3],
    ]);
  });

  it.each([0xff_ff, 0x1_00_00, 0xff_ff_ff_ff, 0x1_00_00_00_00])('maps a code to CID %i and the codes of a range from it upward', cid => {
    const cmap = cmapOf(`1 begincidchar <01> ${String(cid)} endcidchar 1 begincidrange <10> <12> ${String(cid)} endcidrange`);
    expect([1, 0x10, 0x12].map(value => cmap.mapped({ value, length: 1 }))).toStrictEqual([cid, cid, cid + 2]);
  });

  it('keeps the text of each destination it cut apart from the others', () => {
    const cmap = cmapOf(`1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfchar <00> <${'0041'.repeat(600)}> <01> <${'0042'.repeat(600)}> endbfchar`);
    expect([cmap.unicode({ value: 1, length: 1 }), cmap.unicode({ value: 0, length: 1 })]).toStrictEqual(['B'.repeat(512), 'A'.repeat(512)]);
  });

  it('gives no text for a code whose bfrange array has no string for it, rather than the text of the CMap its usecmap names', () => {
    const parent = cmapOf('1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <01> <0062> endbfchar');
    const child = cmapOf('/Parent usecmap 1 beginbfrange <00> <01> [<0041> /x] endbfrange', parent);
    expect(inOperation(() => [0, 1, 2].map(value => child.unicode({ value, length: 1 })))).toStrictEqual(['A', undefined, undefined]);
  });

  it('keeps codespace ranges that share a lower bound and differ in their upper bound', () => {
    const cmap = cmapOf('2 begincodespacerange <00> <7F> <00> <FF> endcodespacerange');
    expect(cmap.read(Uint8Array.of(0x90), 0, { checks: 0 })).toStrictEqual({ code: { value: 0x90, length: 1 }, valid: true });
  });

  it('compares a code with the ranges a usecmap chain defines once each, whatever their length', () => {
    const parent = cmapOf('2 begincodespacerange <0000> <1010> <2020> <3030> endcodespacerange');
    const child = cmapOf('/Parent usecmap 1 begincodespacerange <1010> <2020> endcodespacerange', parent);
    const budget = { checks: 0 };
    // The child's own range is compared first and holds the code.
    expect([child.read(Uint8Array.of(0x15, 0x15), 0, budget), budget.checks]).toStrictEqual([{ code: { value: 0x15_15, length: 2 }, valid: true }, 1]);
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

interface CodespaceRange {
  readonly low: Uint8Array;
  readonly high: Uint8Array;
}

interface CidMapping {
  readonly length: number;
  readonly low: number;
  readonly high: number;
  readonly cid: number;
}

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

  it('agrees with a linear scan for sorted and unsorted CMaps with overlapping, nested, duplicate and reversed ranges', async () => {
    await fc.assert(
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

  it('splits any string into codes that consume it exactly, each valid one matching a range and each invalid one matching none', async () => {
    await fc.assert(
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
