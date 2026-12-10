import type { CodespaceBudget } from './cmap.ts';
import type { CMapCode } from './mappingTable.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { latin1Bytes } from '../../testing/pdfBuilder.ts';

import { CMap } from './cmap.ts';
import { utf16Text } from './codeMappings.ts';
import { identityCMap } from './identityCMap.ts';
import { parseCMap } from './parseCMap.ts';

const parse = (text: string): ReturnType<typeof parseCMap> => parseCMap(latin1Bytes(text), 32);

const cmapOf = (text: string, parent?: CMap): CMap => new CMap(parse(text), parent);

const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../gu) ?? [], pair => Number.parseInt(pair, 16));

// The codes a CMap splits a string into, as hex, with a mark on each invalid one, counting its codespace checks in `budget`.
const split = (cmap: CMap, hex: string, budget: CodespaceBudget = { checks: 0 }): Array<string> => {
  const bytes = hexBytes(hex);
  const codes: Array<string> = [];
  for (let offset = 0; offset < bytes.length;) {
    const { code, valid } = cmap.read(bytes, offset, budget);
    codes.push(`${code.value.toString(16).padStart(code.length * 2, '0')}${valid ? '' : '!'}`);
    offset += code.length;
  }
  return codes;
};

const code = (hex: string): CMapCode => ({ value: Number.parseInt(hex, 16), length: hex.length / 2 });

// Entries written as blocks of at most 100, the most a CMap file block holds (9.7.5.4).
const blocks = (operator: string, entries: ReadonlyArray<string>): string => {
  const written: Array<string> = [];
  for (let start = 0; start < entries.length; start += 100) {
    const block = entries.slice(start, start + 100);
    written.push(`${String(block.length)} begin${operator} ${block.join(' ')} end${operator}`);
  }
  return written.join('\n');
};

// One-code 2-byte codespace ranges for the codes 0 to count − 1 and then for `extra`, which a CMap checks in that order.
const codespaces = (count: number, extra: ReadonlyArray<string> = []): string =>
  blocks(
    'codespacerange',
    [...Array.from({ length: count }, (_, index) => index.toString(16).padStart(4, '0')), ...extra].map(hex => `<${hex}> <${hex}>`),
  );

// ISO 32000-1:2008, 9.7.5.4, the EXAMPLE's CMap, with the ranges it shows.
const SHIFT_JIS = `%!PS-Adobe-3.0 Resource-CMap
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo
3 dict dup begin
/Registry ( Adobe ) def
/Ordering ( Japan1 ) def
/Supplement 2 def
end def
/CMapName /90ms-RKSJ-H def
/CMapVersion 10.001 def
/CMapType 1 def
/UIDOffset 950 def
/XUID [ 1 10 25343 ] def
/WMode 0 def
4 begincodespacerange
< 00 >   < 80 >
< 8140 > < 9FFC >
< A0 >   < DF >
< E040 > < FCFC >
endcodespacerange
1 beginnotdefrange
< 00 >    < 1F >   231
endnotdefrange
3 begincidrange
< 20 >    < 7D >     231
< 7E >    < 7E >     631
< 8140 > < 817E > 633
endcidrange
endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;

// ISO 32000-1:2008, 9.10.3, EXAMPLE 2, verbatim.
const TO_UNICODE = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo
<< /Registry ( Adobe )
/Ordering ( UCS )
/Supplement 0
>> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
< 0000 > < FFFF >
endcodespacerange
2 beginbfrange
< 0000 > < 005E >        < 0020 >
< 005F > < 0061 >        [ < 00660066 > < 00660069 > < 00660066006C > ]
endbfrange
1 beginbfchar
<3A51> <D840DC3E>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;

const CODESPACE = '1 begincodespacerange <0000> <FFFF> endcodespacerange';

const toUnicode = (body: string): string => `begincmap\n1 begincodespacerange <00> <FF> endcodespacerange\n${body}\nendcmap`;

// cidchar blocks of at most 8,000 entries, so that no block passes the content operand budget before the entry count is reached.
const cidChars = (count: number): string => {
  const blocks: Array<string> = [];
  for (let start = 0; start < count; start += 8000) {
    const size = Math.min(8000, count - start);
    const entries = Array.from({ length: size }, (_, index) => `<${(start + index).toString(16).padStart(6, '0')}> 1`);
    blocks.push(`${String(size)} begincidchar\n${entries.join('\n')}\nendcidchar`);
  }
  return blocks.join('\n');
};

// `count` bfchar entries mapping codes 0000 onwards to B, in blocks of 100 (9.7.5.4).
const bfchars = (count: number): string =>
  Array.from({ length: Math.ceil(count / 100) }, (_, block) => {
    const size = Math.min(100, count - block * 100);
    const entries = Array.from({ length: size }, (_, index) => `<${(block * 100 + index).toString(16).padStart(4, '0')}> <0042>`).join(' ');
    return `${String(size)} beginbfchar ${entries} endbfchar`;
  }).join(' ');

// A bfrange mapping the 8,000 codes from `start` × 8,000 to strings of A, one array string each.
const arrayRange = (start: number): string =>
  `<${(start * 8000).toString(16).padStart(4, '0')}> <${(start * 8000 + 7999).toString(16).padStart(4, '0')}> [${'<0041>'.repeat(8000)}]`;

describe('embedded and ToUnicode CMaps', () => {
  it('reads the name, writing mode and character collection of the specification example', () => {
    const parsed = parse(SHIFT_JIS);
    expect(parsed.name).toBe('90ms-RKSJ-H');
    expect(parsed.writingMode).toBe(0);
    expect(parsed.cidSystemInfo).toStrictEqual({ registry: latin1Bytes(' Adobe '), ordering: latin1Bytes(' Japan1 '), supplement: 2 });
    expect([...parsed.problems]).toStrictEqual([]);
  });

  it('reads a CIDSystemInfo dictionary and a vertical writing mode', () => {
    const parsed = parse('/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> def /WMode 1 def /UniJIS-UCS2-H usecmap');
    expect(parsed.cidSystemInfo).toStrictEqual({ registry: latin1Bytes('Adobe'), ordering: latin1Bytes('Identity'), supplement: 0 });
    expect(parsed.writingMode).toBe(1);
    expect(parsed.useCMap).toBe('UniJIS-UCS2-H');
  });

  it('splits strings by codespace ranges of mixed lengths and maps codes to CIDs', () => {
    const cmap = cmapOf(SHIFT_JIS);
    expect(split(cmap, '41814181427e')).toStrictEqual(['41', '8141', '8142', '7e']);
    expect(cmap.cid(code('41'))).toBe(231 + 0x41 - 0x20);
    expect(cmap.cid(code('8141'))).toBe(634);
    expect(cmap.cid(code('7e'))).toBe(631);
  });

  it('uses notdef mappings for codes without a character mapping, and CID 0 without either', () => {
    const cmap = cmapOf(SHIFT_JIS);
    expect(cmap.cid(code('05'))).toBe(231);
    expect(cmap.cid(code('a1'))).toBe(0);
    expect(cmap.cid(code('9000'))).toBe(0);
  });

  it('matches every byte of a code against its range, not the code as one number', () => {
    // 0x9020 lies numerically between 0x8140 and 0x9FFC, but its second byte is below 0x40.
    expect(split(cmapOf(SHIFT_JIS), '9020')).toStrictEqual(['9020!']);
  });

  it('consumes an invalid code by the partial-match rules of 9.7.6.3', () => {
    const cmap = cmapOf('3 begincodespacerange <00> <7F> <8000> <80FF> <A00000> <A07FFF> endcodespacerange');
    // Rule (a): the first byte matches the first byte of no range, so the range with the shortest codes decides.
    expect(split(cmap, 'f041')).toStrictEqual(['f0!', '41']);
    expect(split(cmap, 'a1014141')).toStrictEqual(['a1!', '01', '41', '41']);
    // Rule (b): A0 matches the first byte of the 3-byte range only, so A0 80 41 is consumed as one invalid code.
    expect(split(cmap, 'a0804141')).toStrictEqual(['a08041!', '41']);
    expect(split(cmap, 'ff')).toStrictEqual(['ff!']);
  });

  it('prefers the shorter of two ranges that match an invalid code equally far', () => {
    const cmap = cmapOf('3 begincodespacerange <00> <7F> <8000> <8010> <800000> <800FFF> endcodespacerange');
    // 80 20 matches no range, and both longer ranges match the first byte only, so the 2-byte range is chosen.
    expect(split(cmap, '80204141')).toStrictEqual(['8020!', '41', '41']);
  });

  it('keeps a code cut short by the end of the string as one invalid code', () => {
    expect(split(cmapOf(SHIFT_JIS), '4181')).toStrictEqual(['41', '81!']);
  });

  it('maps ToUnicode codes to text by bfrange strings, bfrange arrays and bfchar surrogate pairs', () => {
    const parsed = parse(TO_UNICODE);
    expect([...parsed.problems]).toStrictEqual([]);
    const cmap = new CMap(parsed);
    const codes = ['0000', '005e', '005f', '0060', '0061', '3a51', '3a52', '41'];
    expect(codes.map(hex => cmap.unicode(code(hex)))).toStrictEqual([' ', '~', 'ff', 'fi', 'ffl', '\u{2003E}', undefined, undefined]);
  });

  it('refuses a bfrange array that exceeds the content operand budget', () => {
    const cmap = `1 beginbfrange <00000000> <00004000> [${'<0041> '.repeat(16_385)}] endbfrange`;
    expect(() => parse(cmap)).toThrow(ResourceLimitError);
    expect(() => parse(cmap)).toThrow(expect.objectContaining({ reason: 'object-values' }));
  });

  it('limits definitions accumulated through usecmap parents', () => {
    const cmap = '5000 begincodespacerange '.concat('<00> <FF> '.repeat(5000), 'endcodespacerange ').repeat(4);
    const chain = (): void => {
      let parent = new CMap(parse(cmap));
      for (let index = 0; index < 3; index++) {
        parent = new CMap(parse(cmap), parent);
      }
    };
    expect(chain).toThrow(ResourceLimitError);
    expect(chain).toThrow(expect.objectContaining({ reason: 'cmap-chain-entries' }));
  });

  // 65,536 entries pass and 65,537 throw, counting the parent's codespace range, each string of its four bfrange arrays and each of the child's bfchar entries.
  it.each([
    { child: 33_535, thrown: undefined },
    { child: 33_536, thrown: 'cmap-chain-entries' },
  ])('counts each bfrange array string and each bfchar entry of a usecmap chain, with $child entries in the child', ({ child, thrown }) => {
    const parent = new CMap(
      parse(`1 begincodespacerange <0000> <ffff> endcodespacerange ${[0, 1, 2, 3].map(start => `1 beginbfrange ${arrayRange(start)} endbfrange`).join(' ')}`),
    );
    const read = (): string => {
      try {
        new CMap(parse(`/Parent usecmap ${bfchars(child)}`), parent);
        return 'read';
      } catch (error) {
        return error instanceof ResourceLimitError ? error.reason : String(error);
      }
    };
    expect(read()).toBe(thrown ?? 'read');
  });

  it.each([
    { child: 65_534, thrown: undefined },
    { child: 65_535, thrown: 'cmap-chain-entries' },
  ])('counts the codespace range and the cidrange of Identity-H in a chain over it, with $child entries in the child', ({ child, thrown }) => {
    const read = (): string => {
      try {
        new CMap(parse(`/Identity-H usecmap ${bfchars(child)}`), identityCMap('Identity-H'));
        return 'read';
      } catch (error) {
        return error instanceof ResourceLimitError ? error.reason : String(error);
      }
    };
    expect(read()).toBe(thrown ?? 'read');
  });

  it('shows the destination of an unpaired surrogate and of a bfrange past byte 255 in their details', () => {
    const parsed = parse('1 beginbfchar <01> <0041D800> endbfchar 1 beginbfrange <10> <12> <00FE> endbfrange');
    expect([...parsed.problems]).toStrictEqual([
      { kind: 'damaged', detail: 'the destination <0041d800> has an unpaired surrogate' },
      { kind: 'range-overflow', detail: 'the bfrange <00fe> passes byte 255 over 3 codes' },
    ]);
  });

  describe('the codespace check limit of 10,000,000', () => {
    const MISSES = Array.from({ length: 249 }, () => 'ffff!');
    // Over 2000 ranges the miss FFFF costs 4000 checks (2000 to read, 2000 to consume it as invalid), 07CF costs 2000 and 0000 costs 1, so AT_LIMIT costs 1,000,000.
    const WIDE_RANGES = codespaces(2000);
    const AT_LIMIT = `${'ffff'.repeat(249)}07cf07cf`;
    const PAST_LIMIT = `${AT_LIMIT}0000`;
    const PARENT_RANGES = codespaces(1998, ['07ce']);
    const CHILD_RANGES = `/Parent usecmap ${codespaces(1998, ['07cf'])}`;

    it('splits a string that takes the count exactly to its limit and refuses one that takes one check more', () => {
      expect(split(cmapOf(WIDE_RANGES), AT_LIMIT, { checks: 9_000_000 })).toStrictEqual([...MISSES, '07cf', '07cf']);
      expect(() => split(cmapOf(WIDE_RANGES), PAST_LIMIT, { checks: 9_000_000 })).toThrow(ResourceLimitError);
      expect(() => split(cmapOf(WIDE_RANGES), PAST_LIMIT, { checks: 9_000_000 })).toThrow(expect.objectContaining({ reason: 'codespace-checks' }));
    });

    it('counts every string it splits with one count against that count', () => {
      const cmap = cmapOf(WIDE_RANGES);
      const budget = { checks: 8_000_000 };
      const codes = [...MISSES, '07cf', '07cf'];
      expect([split(cmap, AT_LIMIT, budget), split(cmap, AT_LIMIT, budget), budget.checks]).toStrictEqual([codes, codes, 10_000_000]);
      expect(() => split(cmap, '0000', budget)).toThrow(ResourceLimitError);
      expect(() => split(cmap, '0000', budget)).toThrow(expect.objectContaining({ reason: 'codespace-checks' }));
    });

    it('checks the union of a usecmap child and its parent, each range once', () => {
      // Both define 0000 to 07CD; the parent adds 07CE and the child 07CF. The child checks its own 07CF first and then the 1999 ranges of its parent, so the miss FFFF costs 4000 checks, 07CE costs 2000, 07CD costs 1999 and 07CF costs 1.
      const atLimit = `${'ffff'.repeat(249)}07ce07cf07cd`;
      expect(split(cmapOf(CHILD_RANGES, cmapOf(PARENT_RANGES)), atLimit, { checks: 9_000_000 })).toStrictEqual([...MISSES, '07ce', '07cf', '07cd']);
      expect(() => split(cmapOf(CHILD_RANGES, cmapOf(PARENT_RANGES)), `${atLimit}07cf`, { checks: 9_000_000 })).toThrow(ResourceLimitError);
      expect(() => split(cmapOf(CHILD_RANGES, cmapOf(PARENT_RANGES)), `${atLimit}07cf`, { checks: 9_000_000 })).toThrow(
        expect.objectContaining({ reason: 'codespace-checks' }),
      );
    });
  });

  it('counts bfrange destinations across arrays', () => {
    const arrays = '<0000> <3ffe> ['.concat('<0041>'.repeat(16_383), '] ').repeat(4);
    const atLimit = parse(`4 beginbfrange ${arrays} endbfrange`);
    expect([atLimit.unicode.count, new CMap(atLimit).unicode(code('3ffe'))]).toStrictEqual([65_532, 'A']);
    const pastLimit = `5 beginbfrange ${arrays}<4000> <4000> [] endbfrange`;
    expect(() => parse(pastLimit)).toThrow(ResourceLimitError);
    expect(() => parse(pastLimit)).toThrow(expect.objectContaining({ reason: 'cmap-entries' }));
  });

  it('ignores array destinations beyond the last code in the bfrange', () => {
    const parsed = parse('1 beginbfrange <00> <00> [<41> <d800>] endbfrange');
    const cmap = new CMap(parsed);
    expect([parsed.unicode.count, [...parsed.problems], cmap.unicode(code('00')), cmap.unicode(code('01'))]).toStrictEqual([1, [], 'A', undefined]);
  });

  it('counts notdef mappings alongside character mappings in a usecmap chain', () => {
    const parent = cmapOf(cidChars(40_000).replaceAll('cidchar', 'notdefchar'));
    const child = (count: number): CMap => cmapOf(cidChars(count), parent);
    const atLimit = child(25_536);
    expect([atLimit.mapped(code('0063bf')), atLimit.notdef(code('009c3f'))]).toStrictEqual([1, 1]);
    expect(() => child(25_537)).toThrow(ResourceLimitError);
    expect(() => child(25_537)).toThrow(expect.objectContaining({ reason: 'cmap-chain-entries' }));
  });

  it('accepts a bfrange whose last destination byte stays within 255 and reports one that passes it', () => {
    const atBound = parse(toUnicode('1 beginbfrange <01> <03> <00FD> endbfrange'));
    expect([...atBound.problems]).toStrictEqual([]);
    expect(new CMap(atBound).unicode(code('03'))).toBe('ÿ');
    const beyond = parse(toUnicode('1 beginbfrange <01> <04> <00FD> endbfrange'));
    expect([...beyond.problems].map(problem => problem.kind)).toStrictEqual(['range-overflow']);
    // The last UTF-16 code unit is incremented as an integer.
    expect(new CMap(beyond).unicode(code('04'))).toBe('Ā');
  });

  it('leaves the codes of a short bfrange array unmapped and reports it', () => {
    const parsed = parse(toUnicode('1 beginbfrange <10> <12> [<0041> <0042>] endbfrange'));
    expect([...parsed.problems].map(problem => problem.kind)).toStrictEqual(['damaged']);
    const cmap = new CMap(parsed);
    expect([cmap.unicode(code('10')), cmap.unicode(code('11')), cmap.unicode(code('12'))]).toStrictEqual(['A', 'B', undefined]);
  });

  it('uses the parent outside a child bfrange but preserves empty and missing destinations inside it', () => {
    const parent = cmapOf('1 beginbfrange <00> <04> <0041> endbfrange');
    const child = cmapOf('1 beginbfrange <01> <03> [<> /missing] endbfrange', parent);
    expect(['00', '01', '02', '03', '04'].map(hex => child.unicode(code(hex)))).toStrictEqual(['A', '', undefined, undefined, 'E']);
  });

  it('decodes an unpaired surrogate as U+FFFD and reports it', () => {
    const parsed = parse(toUnicode('2 beginbfchar <01> <D83DDE00> <02> <0041D800> endbfchar'));
    expect([...parsed.problems].map(problem => problem.kind)).toStrictEqual(['damaged']);
    const cmap = new CMap(parsed);
    expect(cmap.unicode(code('01'))).toBe('\u{1F600}');
    expect(cmap.unicode(code('02'))).toBe('A\uFFFD');
  });

  it('reads multi-character bfchar destinations and lowercase hexadecimal', () => {
    const cmap = cmapOf(toUnicode('1 beginbfchar <1f> <00660066006c> endbfchar'));
    expect(cmap.unicode(code('1f'))).toBe('ffl');
  });

  it('keeps the entries read before a token it cannot lex, and reports the damage', () => {
    const parsed = parse(toUnicode('2 beginbfchar <01> <0041> endbfchar 1 beginbfchar <02> <00zz> endbfchar'));
    expect([...parsed.problems].map(problem => problem.kind)).toStrictEqual(['damaged']);
    const cmap = new CMap(parsed);
    expect(cmap.unicode(code('01'))).toBe('A');
    expect(cmap.unicode(code('02'))).toBeUndefined();
  });

  it('skips malformed entries and reports them', () => {
    const parsed = parse('2 begincodespacerange <00> <FFFF> <0000> <FFFF> endcodespacerange 1 begincidrange <0010> <0001> 5 endcidrange');
    expect(parsed.codespaces).toHaveLength(1);
    expect([...parsed.problems].map(problem => problem.kind)).toStrictEqual(['damaged', 'damaged']);
  });

  it('looks mappings up in the CMap a usecmap names after its own, and uses the codespace ranges of both', () => {
    const parent = cmapOf('1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidrange <0000> <00FF> 100 endcidrange');
    const child = cmapOf('/Parent usecmap 1 begincidchar <0041> 7 endcidchar', parent);
    expect(split(child, '00410042')).toStrictEqual(['0041', '0042']);
    expect(child.cid(code('0041'))).toBe(7);
    expect(child.cid(code('0042'))).toBe(166);
  });

  it('takes the writing mode from the CMap a usecmap names when its own has none', () => {
    const parent = cmapOf('/WMode 1 def');
    expect(cmapOf('/Parent usecmap', parent).writingMode).toBe(1);
    expect(cmapOf('/WMode 0 def /Parent usecmap', parent).writingMode).toBe(0);
    expect(cmapOf('').writingMode).toBe(0);
  });

  it('accepts 65,536 entries and throws ResourceLimitError at the next one', () => {
    expect(parse(cidChars(65_536)).cids).toHaveLength(65_536);
    expect(() => parse(cidChars(65_537))).toThrow(ResourceLimitError);
    expect(() => parse(cidChars(65_537))).toThrow(expect.objectContaining({ reason: 'cmap-entries' }));
  });
});

// The parts of a parse that tell which entries were kept: how many codespace ranges, CID mappings and Unicode mappings, and the kinds of the problems.
const kept = (text: string): [number, number, number, Array<string>] => {
  const parsed = parse(text);
  return [parsed.codespaces.length, parsed.cids.length, parsed.unicode.length, [...parsed.problems].map(problem => problem.kind)];
};

// Distinct code units U+4E00 onwards, so that a text cut one unit early or late differs.
const ideographs = (count: number): Array<number> => Array.from({ length: count }, (_, index) => 0x4e_00 + index);

const unitsHex = (units: ReadonlyArray<number>): string => units.map(unit => unit.toString(16).padStart(4, '0')).join('');

describe('destinations past MAX_TO_UNICODE_UNITS (512 code units)', () => {
  it('keeps a destination of 512 code units whole and cuts one of 513 to its first 512, counting it', () => {
    const atCap = parse(toUnicode(`1 beginbfchar <01> <${unitsHex(ideographs(512))}> endbfchar`));
    const pastCap = parse(toUnicode(`1 beginbfchar <01> <${unitsHex(ideographs(513))}> endbfchar`));
    expect([atCap.truncated, new CMap(atCap).unicode(code('01')), pastCap.truncated, new CMap(pastCap).unicode(code('01'))]).toStrictEqual([
      0,
      String.fromCharCode(...ideographs(512)),
      1,
      String.fromCharCode(...ideographs(512)),
    ]);
  });

  it('cuts a destination one unit short where a surrogate pair straddles the cut, and keeps a pair that ends at the cap', () => {
    const straddling = [...ideographs(511), 0xd8_3d, 0xde_00];
    const ending = [...ideographs(510), 0xd8_3d, 0xde_00, 0x4e_00];
    const cmap = cmapOf(toUnicode(`2 beginbfchar <01> <${unitsHex(straddling)}> <02> <${unitsHex(ending)}> endbfchar`));
    expect([cmap.unicode(code('01')), cmap.unicode(code('02'))]).toStrictEqual([
      String.fromCharCode(...ideographs(511)),
      `${String.fromCharCode(...ideographs(510))}\u{1F600}`,
    ]);
  });

  it('maps every code of a bfrange whose destination it cut to the units kept, incrementing none', () => {
    const cmap = cmapOf(toUnicode(`1 beginbfrange <01> <02> <${unitsHex(ideographs(513))}> endbfrange`));
    expect([cmap.unicode(code('01')), cmap.unicode(code('02'))]).toStrictEqual([
      String.fromCharCode(...ideographs(512)),
      String.fromCharCode(...ideographs(512)),
    ]);
  });

  it('cuts each string of a bfrange array and counts each one cut', () => {
    const parsed = parse(toUnicode(`1 beginbfrange <01> <03> [<${unitsHex(ideographs(513))}> <0041> <${unitsHex(ideographs(600))}>] endbfrange`));
    const cmap = new CMap(parsed);
    expect([parsed.truncated, cmap.unicode(code('01')), cmap.unicode(code('02')), cmap.unicode(code('03'))]).toStrictEqual([
      2,
      String.fromCharCode(...ideographs(512)),
      'A',
      String.fromCharCode(...ideographs(512)),
    ]);
  });

  it('cuts one unit short only where a high surrogate before the cut meets a low surrogate after it, keeping a lone surrogate on either side', () => {
    const lowAfterCut = [...ideographs(512), 0xdc_00];
    const highBeforeCut = [...ideographs(511), 0xd8_00, 0x4e_00];
    const cmap = cmapOf(toUnicode(`2 beginbfchar <01> <${unitsHex(lowAfterCut)}> <02> <${unitsHex(highBeforeCut)}> endbfchar`));
    expect([cmap.unicode(code('01')), cmap.unicode(code('02'))]).toStrictEqual([
      String.fromCharCode(...ideographs(512)),
      `${String.fromCharCode(...ideographs(511))}\uFFFD`,
    ]);
  });

  it('shows the first 512 code units of an odd-length destination, its leading byte one of them, in the detail of its unpaired surrogate', () => {
    const parsed = parse(toUnicode(`1 beginbfchar <01> <41${unitsHex([...ideographs(610), 0xd8_00])}> endbfchar`));
    expect([...parsed.problems]).toStrictEqual([
      { kind: 'damaged', detail: `the destination <41${unitsHex(ideographs(511))}> (the first 512 of 612 code units) has an unpaired surrogate` },
    ]);
  });

  it('counts a destination cut in the CMap at the end of a usecmap chain once in every CMap of the chain', () => {
    const grandparent = cmapOf(toUnicode(`1 beginbfchar <01> <${unitsHex(ideographs(513))}> endbfchar`));
    const parent = cmapOf(`/Grandparent usecmap ${toUnicode('')}`, grandparent);
    const child = cmapOf(`/Parent usecmap ${toUnicode('')}`, parent);
    expect([grandparent.truncated, parent.truncated, child.truncated]).toStrictEqual([1, 1, 1]);
  });

  it('counts the destinations cut in a CMap and the CMap its usecmap names', () => {
    const parent = cmapOf(toUnicode(`1 beginbfchar <01> <${unitsHex(ideographs(513))}> endbfchar`));
    const child = cmapOf(
      `/Parent usecmap ${toUnicode(`2 beginbfchar <02> <${unitsHex(ideographs(513))}> <03> <${unitsHex(ideographs(512))}> endbfchar`)}`,
      parent,
    );
    expect([parent.truncated, child.truncated]).toStrictEqual([1, 2]);
  });

  it('checks the whole of a long destination for unpaired surrogates and shows its first 512 code units and its length in the detail', () => {
    const units = [...ideographs(600), 0xd8_00];
    const parsed = parse(toUnicode(`1 beginbfchar <01> <${unitsHex(units)}> endbfchar`));
    expect([...parsed.problems]).toStrictEqual([
      { kind: 'damaged', detail: `the destination <${unitsHex(ideographs(512))}> (the first 512 of 601 code units) has an unpaired surrogate` },
    ]);
  });

  it('shows a bfrange destination of 512 code units whole in its overflow detail and one of 513 cut', () => {
    const atCap = [...ideographs(511), 0x00_ff];
    const pastCap = [...ideographs(512), 0x00_ff];
    const parsed = parse(toUnicode(`2 beginbfrange <01> <02> <${unitsHex(atCap)}> <03> <04> <${unitsHex(pastCap)}> endbfrange`));
    expect([...parsed.problems]).toStrictEqual([
      { kind: 'range-overflow', detail: `the bfrange <${unitsHex(atCap)}> passes byte 255 over 2 codes` },
      { kind: 'range-overflow', detail: `the bfrange <${unitsHex(ideographs(512))}> (the first 512 of 513 code units) passes byte 255 over 2 codes` },
    ]);
  });
});

describe('damaged CMap entries', () => {
  it.each([
    { label: 'a codespace range without its upper bound', text: '2 begincodespacerange <00> <7F> <80> endcodespacerange', kept: [1, 0, 0, ['damaged']] },
    { label: 'a cidchar without its CID', text: '2 begincidchar <20> 5 <21> endcidchar', kept: [0, 1, 0, ['damaged']] },
    { label: 'a cidrange without its CID', text: '2 begincidrange <20> <21> 5 <22> <23> endcidrange', kept: [0, 1, 0, ['damaged']] },
    { label: 'a bfchar without its destination', text: '2 beginbfchar <41> <0042> <43> endbfchar', kept: [0, 0, 1, ['damaged']] },
    { label: 'a bfrange without its destination', text: '2 beginbfrange <01> <02> <0041> <03> <04> endbfrange', kept: [0, 0, 1, ['damaged']] },
  ])('keeps the complete entries before $label and reports it once', ({ text, kept: expected }) => {
    expect(kept(text)).toStrictEqual(expected);
  });

  it.each([
    { label: 'a 4-byte codespace range', text: '1 begincodespacerange <01020304> <01020304> endcodespacerange', kept: [1, 0, 0, []] },
    { label: 'a 5-byte codespace range', text: '1 begincodespacerange <0102030405> <0102030405> endcodespacerange', kept: [0, 0, 0, ['damaged']] },
    { label: 'an empty codespace bound', text: '1 begincodespacerange <> <FF> endcodespacerange', kept: [0, 0, 0, ['damaged']] },
    { label: 'an empty source code', text: '1 begincidchar <> 5 endcidchar', kept: [0, 0, 0, ['damaged']] },
    { label: 'a 5-byte source code', text: '1 begincidchar <0102030405> 5 endcidchar', kept: [0, 0, 0, ['damaged']] },
    { label: 'CID 0', text: '1 begincidchar <20> 0 endcidchar', kept: [0, 1, 0, []] },
    { label: 'a negative CID', text: '1 begincidchar <20> -5 endcidchar', kept: [0, 0, 0, ['damaged']] },
    { label: 'a bfrange destination that is a number', text: '1 beginbfrange <01> <02> 5 endbfrange', kept: [0, 0, 0, ['damaged']] },
  ])('reads $label', ({ text, kept: expected }) => {
    // ISO 32000-1:2008, 9.7.6.2: "The code length shall not be greater than 4."
    expect(kept(text)).toStrictEqual(expected);
  });

  it('gives each damaged entry its own detail, in the order read', () => {
    const parsed = parse(
      [
        '2 begincodespacerange <00> <0000> <00> endcodespacerange',
        '6 begincidchar /x 1 <41> /y <4142> -1 <414243> 1.5 <41424344> (z) <41> endcidchar',
        '1 begincidrange <4142> <4141> 3 endcidrange',
        '2 beginbfchar <00> 5 <01> endbfchar',
        '4 beginbfrange <02> <01> <41> <03> <04> 7 <00> <03> [<0041> /x] <10> <11> [] endbfrange',
        'usecmap <05> endbfrange (unterminated',
      ].join(' '),
    );
    expect([...parsed.problems]).toStrictEqual(
      [
        'a codespace range is not two codes of one length',
        'a codespace range has no upper bound',
        'a CID mapping at <> is malformed',
        'a CID mapping at <41> is malformed',
        'a CID mapping at <4142> is malformed',
        'a CID mapping at <414243> is malformed',
        'a CID mapping at <41424344> is malformed',
        'a CID mapping is incomplete',
        'a CID mapping at <4142> is malformed',
        'a bfchar entry is not a code and a string',
        'a bfchar entry is incomplete',
        'a bfrange has malformed bounds',
        'a bfrange destination is not a string or an array',
        'a bfrange array holds a value that is not a string',
        'a bfrange array has 2 strings for 4 codes',
        'a bfrange array has 0 strings for 2 codes',
        'usecmap is not preceded by a name',
        'a bfrange entry is incomplete',
        'the CMap cannot be read past byte 331: unterminated literal string',
      ].map(detail => ({ kind: 'damaged', detail })),
    );
  });

  it('reports a usecmap that follows no name and names no CMap', () => {
    const parsed = parse('5 usecmap');
    expect([parsed.useCMap, [...parsed.problems].map(problem => problem.kind)]).toStrictEqual([undefined, ['damaged']]);
  });

  it('reads a bfrange array item that is not a string as unmapped', () => {
    const parsed = parse(toUnicode('1 beginbfrange <01> <02> [<0041> 7] endbfrange'));
    const cmap = new CMap(parsed);
    expect([[...parsed.problems].map(problem => problem.kind), cmap.unicode(code('01')), cmap.unicode(code('02'))]).toStrictEqual([
      ['damaged'],
      'A',
      undefined,
    ]);
  });

  it('ignores a WMode other than 0 or 1', () => {
    // 9.7.5.3, Table 120, WMode: "(Optional) A code that shall determine the writing mode for any CIDFont with which this CMap is combined. The possible values shall be 0 for horizontal and 1 for vertical."
    expect([parse('/WMode 2 def').writingMode, parse('/WMode 1 def').writingMode]).toStrictEqual([undefined, 1]);
  });

  it.each([
    { label: 'a 1-byte destination as one code unit', destination: '<41>', text: 'A', problems: [] },
    { label: 'an odd leading byte as a code unit of its own', destination: '<004142>', text: '\u0000䅂', problems: [] },
    { label: 'a lone low surrogate as U+FFFD', destination: '<DC00>', text: '\uFFFD', problems: ['damaged'] },
    { label: 'a high surrogate at the end as U+FFFD', destination: '<0041D83D>', text: 'A\uFFFD', problems: ['damaged'] },
  ])('decodes $label', ({ destination, text, problems }) => {
    // 9.10.3: the destination is "a string of UTF-16BE-encoded Unicode characters".
    const parsed = parse(toUnicode(`1 beginbfchar <01> ${destination} endbfchar`));
    expect([new CMap(parsed).unicode(code('01')), [...parsed.problems].map(problem => problem.kind)]).toStrictEqual([text, problems]);
  });

  it('throws ResourceLimitError for arrays nested deeper than maxNesting, and reads them at it', () => {
    expect([...parseCMap(latin1Bytes('[[1]] pop'), 2).problems]).toStrictEqual([]);
    expect(() => parseCMap(latin1Bytes('[[[1]]] pop'), 2)).toThrow(ResourceLimitError);
    expect(() => parseCMap(latin1Bytes('[[[1]]] pop'), 2)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });
});

const hex4 = (value: number): string => value.toString(16).padStart(4, '0');

const utf16Hex = (text: string): string => Array.from({ length: text.length }, (_, index) => hex4(text.charCodeAt(index))).join('');

describe('properties', () => {
  // Disjoint 2-byte code segments, each written as one cidrange or as one cidchar per code, with the CID of its first code.
  const segment = fc.record({
    gap: fc.integer({ min: 0, max: 4 }),
    span: fc.integer({ min: 0, max: 6 }),
    cid: fc.integer({ min: 0, max: 60_000 }),
    range: fc.boolean(),
  });
  const unicodeText = fc.string({ unit: 'binary', minLength: 1, maxLength: 3 });

  it('maps every code as the cidrange, cidchar and bfchar entries written for it say', () => {
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 60 }),
        fc.array(fc.tuple(fc.integer({ min: 0, max: 400 }), unicodeText), { maxLength: 60 }),
        (segments, texts) => {
          const cids = new Map<number, number>();
          const ranges: Array<string> = [];
          const chars: Array<string> = [];
          let next = 0;
          for (const { gap, span, cid, range } of segments) {
            const low = next + gap;
            for (let offset = 0; offset <= span; offset++) {
              cids.set(low + offset, cid + offset);
              if (!range) {
                chars.push(`<${hex4(low + offset)}> ${String(cid + offset)}`);
              }
            }
            if (range) {
              ranges.push(`<${hex4(low)}> <${hex4(low + span)}> ${String(cid)}`);
            }
            next = low + span + 1;
          }
          const unicode = new Map(texts);
          const bfchars = [...unicode].map(([source, text]) => `<${hex4(source)}> <${utf16Hex(text)}>`);
          const file = [CODESPACE, blocks('cidrange', ranges), blocks('cidchar', chars), blocks('bfchar', bfchars)].join('\n');
          const cmap = new CMap(parse(file));
          const codes = Array.from({ length: Math.max(next, 401) + 2 }, (_, index) => index);
          expect(codes.map(value => [cmap.cid({ value, length: 2 }), cmap.unicode({ value, length: 2 })])).toStrictEqual(
            codes.map(value => [cids.get(value) ?? 0, unicode.get(value)]),
          );
        },
      ),
    );
  });

  it('reports an unpaired surrogate in a destination exactly when its code units are not well-formed UTF-16', () => {
    // An odd-length destination's leading byte is a code unit of its own.
    const units = fc.array(fc.oneof(fc.integer({ min: 0, max: 0xff_ff }), fc.integer({ min: 0xd8_00, max: 0xdf_ff })), { maxLength: 24 });
    fc.assert(
      fc.property(fc.option(fc.integer({ min: 0, max: 0xff }), { nil: undefined }), units, (lead, rest) => {
        const hex = `${lead === undefined ? '' : lead.toString(16).padStart(2, '0')}${rest.map(hex4).join('')}`;
        const parsed = parse(toUnicode(`1 beginbfchar <01> <${hex}> endbfchar`));
        const wellFormed = String.fromCharCode(...(lead === undefined ? rest : [lead, ...rest])).isWellFormed();
        expect([...parsed.problems]).toStrictEqual(wellFormed ? [] : [{ kind: 'damaged', detail: `the destination <${hex}> has an unpaired surrogate` }]);
      }),
    );
  });

  it('decodes UTF-16 code units as the platform does, with each lone surrogate as U+FFFD', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(fc.integer({ min: 0, max: 0xff_ff }), fc.integer({ min: 0xd8_00, max: 0xdf_ff })), { maxLength: 24 }), units => {
        const platform = String.fromCharCode(...units);
        expect(utf16Text(units)).toStrictEqual({ text: platform.toWellFormed(), unpaired: !platform.isWellFormed() });
      }),
    );
  });

  it('decodes the UTF-16 code units of any well-formed text back to that text', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), text => {
        const units = Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));
        expect(utf16Text(units)).toStrictEqual({ text, unpaired: false });
      }),
    );
  });
});
