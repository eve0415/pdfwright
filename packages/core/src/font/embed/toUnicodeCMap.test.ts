import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { toUnicodeCMap } from './toUnicodeCMap.ts';

const text = (units: ReadonlyArray<string>): string => new TextDecoder().decode(toUnicodeCMap(units));

// The lines between the codespace range and endcmap.
const body = (units: ReadonlyArray<string>): Array<string> => {
  const lines = text(units).split('\n');
  return lines.slice(lines.indexOf('endcodespacerange') + 1, lines.indexOf('endcmap'));
};

describe('toUnicodeCMap', () => {
  it('writes a CMap named Adobe-Identity-UCS with a two-byte codespace and a range for consecutive code points', () => {
    expect(text(['A', 'B', 'C'])).toBe(
      [
        '/CIDInit /ProcSet findresource begin',
        '12 dict begin',
        'begincmap',
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
        '/CMapName /Adobe-Identity-UCS def',
        '/CMapType 2 def',
        '1 begincodespacerange',
        '<0000> <FFFF>',
        'endcodespacerange',
        '1 beginbfrange',
        '<0001> <0003> <0041>',
        'endbfrange',
        'endcmap',
        'CMapName currentdict /CMap defineresource pop',
        'end',
        'end',
        '',
      ].join('\n'),
    );
  });

  it('keeps entries in CID order, switching between ranges and single mappings', () => {
    expect(body(['A', 'B', 'D', 'F', 'G', 'H'])).toStrictEqual([
      '1 beginbfrange',
      '<0001> <0002> <0041>',
      'endbfrange',
      '1 beginbfchar',
      '<0003> <0044>',
      'endbfchar',
      '1 beginbfrange',
      '<0004> <0006> <0046>',
      'endbfrange',
    ]);
  });

  it("cuts a range so that the destination's last byte stays within 255 − (srcCode2 − srcCode1)", () => {
    // ISO 32000-1:2008, 9.10.3: U+00FD to U+00FF can share a range, and U+0100 cannot join it.
    expect(body(['ý', 'þ', 'ÿ', 'Ā', 'ā'])).toStrictEqual(['2 beginbfrange', '<0001> <0003> <00FD>', '<0004> <0005> <0100>', 'endbfrange']);
  });

  it('cuts a range where the CIDs change their high byte', () => {
    // CID c maps to U+3010 + c: the destination's low byte wraps after CID 239, and the source's high byte changes after CID 255.
    const units = Array.from({ length: 300 }, (_, index) => String.fromCodePoint(0x30_10 + index + 1));
    expect(body(units)).toStrictEqual(['3 beginbfrange', '<0001> <00EF> <3011>', '<00F0> <00FF> <3100>', '<0100> <012C> <3110>', 'endbfrange']);
  });

  it('writes at most 100 entries in a block', () => {
    const units = Array.from({ length: 250 }, (_, index) => String.fromCodePoint(0x41 + 2 * index));
    const lines = body(units);
    expect(lines.filter(line => line.endsWith('beginbfchar'))).toStrictEqual(['100 beginbfchar', '100 beginbfchar', '50 beginbfchar']);
    expect(lines.filter(line => line.startsWith('<'))).toHaveLength(250);
    expect(lines[1]).toBe('<0001> <0041>');
    expect(lines.at(-2)).toBe('<00FA> <0233>');
  });

  it('writes astral code points as surrogate pairs and variation sequences as their UTF-16 units', () => {
    expect(body(['\u{20BB7}', '葛\u{E0100}', '葛', '葜'])).toStrictEqual([
      '2 beginbfchar',
      '<0001> <D842DFB7>',
      '<0002> <845BDB40DD00>',
      'endbfchar',
      '1 beginbfrange',
      '<0003> <0004> <845B>',
      'endbfrange',
    ]);
  });

  it('writes a 512-byte destination and rejects one more UTF-16 code unit', () => {
    const source = '𠮷'.repeat(128);
    expect(body([source])).toStrictEqual(['1 beginbfchar', `<0001> <${'D842DFB7'.repeat(128)}>`, 'endbfchar']);
    const write = () => toUnicodeCMap([source + 'A']);
    expect(write).toThrow(ResourceLimitError);
    expect(write).toThrow(expect.objectContaining({ reason: 'glyph-cluster-text' }));
  });

  it('writes no mappings for no CIDs', () => {
    expect(body([])).toStrictEqual([]);
  });
});
