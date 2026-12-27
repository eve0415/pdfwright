import type { CmapLookup, SimpleTrueTypeInput } from './trueTypeGlyphs.ts';

import { describe, expect, it } from 'vitest';

import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { readPostNames } from '../trueType/postNames.ts';
import { findTable } from '../trueType/sfnt.ts';

import { readCmapSubtable } from './cmapSubtable.ts';
import { simpleTrueTypeGlyph } from './trueTypeGlyphs.ts';

const lookup = (entries: ReadonlyArray<readonly [number, number]>): CmapLookup => {
  const map = new Map(entries);
  return code => map.get(code);
};

const names = (entries: ReadonlyArray<readonly [string, number]>): SimpleTrueTypeInput['postNames'] => {
  const map = new Map(entries);
  return () => map;
};

// A font with no subtables, no post names and no flags, for the code 0x41.
const NOTHING = {
  windowsUnicode: undefined,
  otherUnicode: undefined,
  macRoman: undefined,
  windowsSymbol: undefined,
  postNames: () => undefined,
  symbolic: false,
  nonsymbolic: false,
  encoding: 'none',
  code: 0x41,
  name: undefined,
} as const satisfies SimpleTrueTypeInput;

const select = (input: Partial<SimpleTrueTypeInput>): number => simpleTrueTypeGlyph({ ...NOTHING, ...input });

// A subtable that maps every code to a glyph a thousand higher, so that the glyph tells which code the name gave.
const shifted: CmapLookup = code => 1000 + code;

const subtablesOf = (font: Uint8Array): Pick<SimpleTrueTypeInput, 'windowsUnicode' | 'macRoman' | 'windowsSymbol'> => {
  const cmap = findTable(font, 'cmap') ?? new Uint8Array();
  return { windowsUnicode: readCmapSubtable(cmap, 3, 1), macRoman: readCmapSubtable(cmap, 1, 0), windowsSymbol: readCmapSubtable(cmap, 3, 0) };
};

const post =
  (font: Uint8Array): SimpleTrueTypeInput['postNames'] =>
  () =>
    readPostNames(findTable(font, 'post') ?? new Uint8Array(), 10);

describe('a symbolic font', () => {
  it.each([
    ['0x0000 to 0x00FF', 0x00_41, 11],
    ['0xF000 to 0xF0FF', 0xf0_41, 12],
    ['0xF100 to 0xF1FF', 0xf1_41, 13],
    ['0xF200 to 0xF2FF', 0xf2_41, 14],
  ] as const)('selects by the code in the range %s of the (3, 0) subtable', (_range, code, glyph) => {
    expect(select({ symbolic: true, windowsSymbol: lookup([[code, glyph]]) })).toBe(glyph);
  });

  it('does not select by a code in a range the clause does not give', () => {
    expect(select({ symbolic: true, windowsSymbol: lookup([[0xf3_41, 15]]) })).toBe(0);
    expect(select({ symbolic: true, windowsSymbol: lookup([[0xef_41, 15]]) })).toBe(0);
  });

  it('takes the code in the first of the four ranges that maps it', () => {
    const all = [
      [0x00_41, 21],
      [0xf0_41, 22],
      [0xf1_41, 23],
      [0xf2_41, 24],
    ] as const;
    expect(select({ symbolic: true, windowsSymbol: lookup(all) })).toBe(21);
    expect(select({ symbolic: true, windowsSymbol: lookup(all.slice(1)) })).toBe(22);
    expect(select({ symbolic: true, windowsSymbol: lookup(all.slice(2)) })).toBe(23);
    expect(select({ symbolic: true, windowsSymbol: lookup(all.slice(3)) })).toBe(24);
  });

  it('gives each code its own glyph', () => {
    const windowsSymbol = lookup([
      [0xf0_41, 31],
      [0xf1_42, 32],
      [0xf2_43, 33],
    ]);
    expect([0x41, 0x42, 0x43].map(code => select({ symbolic: true, windowsSymbol, code }))).toEqual([31, 32, 33]);
  });

  it('selects by the code through the (1, 0) subtable when the program has no (3, 0) subtable', () => {
    expect(select({ symbolic: true, macRoman: lookup([[0x80, 41]]), code: 0x80 })).toBe(41);
  });

  it('does not read the (1, 0) subtable by code when the program has a (3, 0) subtable', () => {
    expect(select({ symbolic: true, windowsSymbol: lookup([]), macRoman: lookup([[0x80, 41]]), code: 0x80 })).toBe(0);
  });

  it('ignores the Encoding entry', () => {
    const input = { symbolic: true, windowsSymbol: lookup([[0xf0_41, 201]]), windowsUnicode: lookup([[0x41, 202]]), name: 'A' } as const;
    expect(select({ ...input, encoding: 'win-ansi' })).toBe(201);
    expect(select({ ...input, encoding: 'mac-roman' })).toBe(201);
    expect(select({ ...input, encoding: 'dictionary' })).toBe(201);
  });
});

describe('which way selects first', () => {
  const input = { windowsSymbol: lookup([[0xf0_41, 201]]), windowsUnicode: lookup([[0x41, 202]]), name: 'A' } as const;

  it.each([
    ['Symbolic with WinAnsiEncoding', { symbolic: true, encoding: 'win-ansi' }, 201],
    ['Symbolic and Nonsymbolic together', { symbolic: true, nonsymbolic: true }, 201],
    ['Symbolic, Nonsymbolic and an encoding dictionary', { symbolic: true, nonsymbolic: true, encoding: 'dictionary' }, 201],
    ['no Encoding and neither flag', { encoding: 'none' }, 201],
    ['an Encoding name other than the two Roman ones and neither flag', { encoding: 'other-name' }, 201],
    ['an Encoding name other than the two Roman ones with Symbolic', { symbolic: true, encoding: 'other-name' }, 201],
    ['Nonsymbolic and no Encoding', { nonsymbolic: true, encoding: 'none' }, 202],
    ['Nonsymbolic and an Encoding name other than the two Roman ones', { nonsymbolic: true, encoding: 'other-name' }, 202],
    ['WinAnsiEncoding', { encoding: 'win-ansi' }, 202],
    ['MacRomanEncoding', { encoding: 'mac-roman' }, 202],
    ['an encoding dictionary', { encoding: 'dictionary' }, 202],
  ] as const)('%s', (_flags, flags, glyph) => {
    expect(select({ ...input, ...flags })).toBe(glyph);
  });
});

describe('a name through the Adobe Glyph List and the (3, 1) subtable', () => {
  const base = { encoding: 'win-ansi', code: 0x80 } as const;

  it('selects the glyph of the Unicode value the name gives', () => {
    expect(select({ ...base, name: 'Euro', windowsUnicode: lookup([[0x20_ac, 51]]) })).toBe(51);
  });

  it('selects by the name, not by the code taken as a Unicode value', () => {
    expect(
      select({
        ...base,
        name: 'Euro',
        windowsUnicode: lookup([
          [0x20_ac, 51],
          [0x80, 52],
        ]),
      }),
    ).toBe(51);
  });

  it('reads the names uniXXXX and uXXXXX', () => {
    const windowsUnicode = lookup([
      [0x20_ac, 51],
      [0x1_f6_00, 53],
    ]);
    expect(select({ ...base, name: 'uni20AC', windowsUnicode })).toBe(51);
    expect(select({ ...base, name: 'u1F600', windowsUnicode })).toBe(53);
  });

  it('does not select by the first character of a name that stands for several', () => {
    const windowsUnicode = lookup([[0x66, 71]]);
    expect(select({ ...base, name: 'f_i', windowsUnicode })).toBe(0);
    expect(select({ ...base, name: 'f_i', windowsUnicode, postNames: names([['f_i', 72]]) })).toBe(72);
  });

  it('selects the glyph the post table names for a name with an underscore, and the one character it decomposes to only without such an entry', () => {
    const input = { ...base, name: 'Q_alt', windowsUnicode: lookup([[0x51, 5]]) } as const;
    expect(select({ ...input, postNames: names([['Q_alt', 77]]) })).toBe(77);
    expect(select({ ...input, postNames: names([['Q', 78]]) })).toBe(5);
    expect(select(input)).toBe(5);
  });

  it('skips the Adobe Glyph List for a name with a suffix after a period', () => {
    const windowsUnicode = lookup([[0x41, 91]]);
    const code = 0x42;
    expect(select({ ...base, code, name: 'A.sc', windowsUnicode })).toBe(0);
    expect(select({ ...base, code, name: 'A.sc', windowsUnicode, postNames: names([['A.sc', 92]]) })).toBe(92);
    expect(select({ ...base, code, name: 'A', windowsUnicode })).toBe(91);
  });

  it('takes the name for a code the Encoding leaves undefined from StandardEncoding', () => {
    const windowsUnicode = lookup([
      [0x20_19, 101],
      [0x27, 102],
    ]);
    expect(select({ ...base, code: 0x27, windowsUnicode })).toBe(101);
    expect(select({ ...base, code: 0x27, name: 'quotesingle', windowsUnicode: lookup([[0x27, 102]]) })).toBe(102);
  });

  it('has no name for a code StandardEncoding leaves undefined', () => {
    expect(select({ ...base, windowsUnicode: lookup([[0x80, 52]]), windowsSymbol: lookup([[0xf0_80, 111]]) })).toBe(111);
  });

  it('does not read the (1, 0) subtable by name when the program has a (3, 1) subtable', () => {
    const input = { ...base, code: 0x20, name: 'A', macRoman: lookup([[0x41, 64]]) } as const;
    expect(select({ ...input, windowsUnicode: lookup([]) })).toBe(0);
    expect(select(input)).toBe(64);
  });
});

describe('a name through Mac OS Roman and the (1, 0) subtable', () => {
  const base = { encoding: 'mac-roman', code: 0, macRoman: shifted } as const;

  it.each([
    ['Adieresis', 0x80],
    ['adieresis', 0x8a],
    ['germandbls', 0xa7],
    ['currency', 0xdb],
    ['fi', 0xde],
  ] as const)('gives the name %s the code %i', (name, code) => {
    expect(select({ ...base, name })).toBe(1000 + code);
  });

  it.each([
    ['notequal', 0xad],
    ['infinity', 0xb0],
    ['lessequal', 0xb2],
    ['greaterequal', 0xb3],
    ['partialdiff', 0xb6],
    ['summation', 0xb7],
    ['product', 0xb8],
    ['pi', 0xb9],
    ['integral', 0xba],
    ['Omega', 0xbd],
    ['radical', 0xc3],
    ['approxequal', 0xc5],
    ['Delta', 0xc6],
    ['lozenge', 0xd7],
    ['Euro', 0xdb],
    ['apple', 0xf0],
  ] as const)('gives the Mac OS Roman name %s the code %i', (name, code) => {
    expect(select({ ...base, name })).toBe(1000 + code);
  });

  it('selects the glyph the subtable maps the code of the name to, not the code of the string', () => {
    expect(
      select({
        ...base,
        name: 'adieresis',
        code: 0x41,
        macRoman: lookup([
          [0x8a, 63],
          [0x41, 64],
        ]),
      }),
    ).toBe(63);
  });

  it('does not use a name the encoding lacks', () => {
    expect(select({ ...base, name: 'nosuchname', macRoman: lookup([[0, 9]]), code: 0x20 })).toBe(0);
  });
});

describe('a name through the post names', () => {
  it('selects the glyph the post table names, after a (3, 1) subtable that maps nothing for it', () => {
    expect(select({ encoding: 'win-ansi', name: 'A', windowsUnicode: lookup([]), postNames: names([['A', 81]]) })).toBe(81);
  });

  it('selects by the post names when the program has no subtable', () => {
    expect(select({ encoding: 'win-ansi', name: 'A', postNames: names([['A', 82]]) })).toBe(82);
  });

  it('reads the post names after the subtables, and only when they are needed', () => {
    let reads = 0;
    const postNames = (): ReadonlyMap<string, number> => {
      reads++;
      return new Map([['A', 83]]);
    };
    expect(select({ encoding: 'win-ansi', name: 'A', windowsUnicode: lookup([[0x41, 84]]), postNames })).toBe(84);
    expect(reads).toBe(0);
    expect(select({ encoding: 'win-ansi', name: 'A', windowsUnicode: lookup([]), postNames })).toBe(83);
    expect(reads).toBe(1);
  });

  it('prefers the subtable to the post names', () => {
    expect(select({ encoding: 'win-ansi', name: 'A', windowsUnicode: lookup([[0x41, 84]]), postNames: names([['A', 85]]) })).toBe(84);
  });

  it('selects by the post names in a symbolic font whose subtables map nothing', () => {
    expect(select({ symbolic: true, name: 'A', windowsSymbol: lookup([]), postNames: names([['A', 86]]) })).toBe(86);
  });
});

describe('where the first way finds no glyph', () => {
  it('tries the code through the (3, 0) subtable after the name', () => {
    expect(select({ nonsymbolic: true, name: 'nosuch', code: 0x45, windowsUnicode: lookup([]), windowsSymbol: lookup([[0xf0_45, 112]]) })).toBe(112);
  });

  it('tries the code through the (1, 0) subtable after the name', () => {
    expect(select({ nonsymbolic: true, name: 'nosuch', code: 0x45, windowsUnicode: lookup([]), macRoman: lookup([[0x45, 115]]) })).toBe(115);
  });

  it('tries the name after the code', () => {
    expect(select({ symbolic: true, name: 'A', windowsSymbol: lookup([]), windowsUnicode: lookup([[0x41, 113]]) })).toBe(113);
  });

  it('takes the code as a Unicode value in the (3, 1) subtable when neither way finds a glyph', () => {
    expect(select({ nonsymbolic: true, name: 'nosuch', code: 0x42, windowsUnicode: lookup([[0x42, 114]]) })).toBe(114);
    expect(select({ symbolic: true, name: 'nosuch', code: 0x42, windowsSymbol: lookup([]), windowsUnicode: lookup([[0x42, 116]]) })).toBe(116);
  });

  it('tries the second way before the code as a Unicode value', () => {
    const windowsUnicode = lookup([
      [0x41, 117],
      [0x42, 118],
    ]);
    expect(select({ symbolic: true, name: 'A', code: 0x42, windowsSymbol: lookup([]), windowsUnicode })).toBe(117);
  });

  it('takes the name, then the code, through the other Unicode subtable of a program with no (3, 1) subtable, after both ways and the post names', () => {
    const otherUnicode = lookup([
      [0x20_ac, 121],
      [0x80, 122],
      [0x81, 123],
    ]);
    const euro = { nonsymbolic: true, name: 'Euro', code: 0x80, otherUnicode } as const;
    expect(select(euro)).toBe(121);
    expect(select({ ...euro, symbolic: true })).toBe(121);
    expect(select({ ...euro, name: 'nosuch' })).toBe(122);
    expect(select({ ...euro, macRoman: lookup([[0xdb, 124]]) })).toBe(124);
    expect(select({ ...euro, macRoman: lookup([]) })).toBe(121);
    expect(select({ ...euro, postNames: names([['Euro', 125]]) })).toBe(125);
    expect(select({ symbolic: true, code: 0x81, otherUnicode })).toBe(123);
  });

  it.each(['windowsUnicode', 'otherUnicode'] as const)(
    'takes the code in the private-use ranges of a (3, 0) subtable through %s, after the code itself',
    subtable => {
      const privateUse = lookup([
        [0x8d, 131],
        [0xf0_8d, 132],
        [0xf0_8e, 133],
        [0xf1_8e, 134],
        [0xf2_8f, 135],
      ]);
      expect([0x8d, 0x8e, 0x8f, 0x90].map(code => select({ symbolic: true, code, [subtable]: privateUse }))).toStrictEqual([131, 133, 135, 0]);
    },
  );

  it('selects glyph 0, .notdef, when no way finds a glyph', () => {
    expect(select({})).toBe(0);
    expect(select({ symbolic: true })).toBe(0);
    expect(select({ nonsymbolic: true, name: 'nosuch', windowsUnicode: lookup([]), windowsSymbol: lookup([]), macRoman: lookup([]) })).toBe(0);
    expect(select({ nonsymbolic: true, name: '.notdef', windowsUnicode: lookup([[0x41, 119]]), code: 0x30 })).toBe(0);
  });
});

describe('through the bytes of a cmap table', () => {
  // The post table names glyph 0 .notdef and glyph 1 to 9 A to I.

  const glyphs = Array.from({ length: 10 }, () => ({ advance: 500 }));
  const postNames = ['.notdef', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
  const full = syntheticTrueType({
    name: 'Selection',
    glyphs,
    characters: [],
    post: { names: postNames.map((name, index) => (index === 0 ? 0 : name)) },
    cmapSubtables: [
      {
        platform: 3,
        encoding: 1,
        format: 4,
        mappings: [
          [0x41, 1],
          [0x43, 8],
          [0x44, 0],
          [0x20_ac, 2],
        ],
      },
      {
        platform: 1,
        encoding: 0,
        format: 0,
        mappings: [
          [0x41, 3],
          [0xdb, 4],
          [0xad, 5],
        ],
      },
      {
        platform: 3,
        encoding: 0,
        format: 4,
        mappings: [
          [0xf0_41, 6],
          [0xf1_42, 7],
          [0xf0_43, 0],
        ],
      },
    ],
  });
  const withoutUnicode = syntheticTrueType({
    name: 'Selection',
    glyphs,
    characters: [],
    cmapSubtables: [
      {
        platform: 1,
        encoding: 0,
        format: 0,
        mappings: [
          [0x41, 3],
          [0xdb, 4],
          [0xad, 5],
        ],
      },
    ],
  });

  it('selects a symbolic font by the codes of the (3, 0) subtable, one of them in the 0xF1 range alone', () => {
    const input = { ...subtablesOf(full), symbolic: true, postNames: post(full) } as const;
    expect(select({ ...input, code: 0x41 })).toBe(6);
    expect(select({ ...input, code: 0x42 })).toBe(7);
  });

  it('reads a code the (3, 0) subtable maps to glyph 0 as unmapped, so that the name is tried', () => {
    const input = { ...subtablesOf(full), symbolic: true, postNames: post(full) } as const;
    expect(select({ ...input, code: 0x43 })).toBe(8);
  });

  it('selects a nonsymbolic font by the names through the (3, 1) subtable', () => {
    const input = { ...subtablesOf(full), nonsymbolic: true, encoding: 'win-ansi', postNames: post(full) } as const;
    expect(select({ ...input, code: 0x80, name: 'Euro' })).toBe(2);
    expect(select({ ...input, code: 0x41, name: 'A' })).toBe(1);
  });

  it('reads a code the (3, 1) subtable maps to glyph 0 as unmapped, so that the post names are tried', () => {
    const input = { ...subtablesOf(full), nonsymbolic: true, encoding: 'win-ansi', postNames: post(full) } as const;
    expect(select({ ...input, code: 0x44, name: 'D' })).toBe(4);
  });

  it('selects through Mac OS Roman and the (1, 0) subtable of a program with no (3, 1) subtable', () => {
    const input = { ...subtablesOf(withoutUnicode), nonsymbolic: true, encoding: 'mac-roman', postNames: post(withoutUnicode) } as const;
    expect(input.windowsUnicode).toBeUndefined();
    expect(select({ ...input, code: 0x41, name: 'A' })).toBe(3);
    expect(select({ ...input, code: 0x30, name: 'Euro' })).toBe(4);
    expect(select({ ...input, code: 0x30, name: 'notequal' })).toBe(5);
  });

  describe('a (1, 0) subtable that maps both 0x20 and 0xCA', () => {
    // Glyph 1 is the glyph of code 0x20 and glyph 2 that of code 0xCA, the two codes MacRomanEncoding names space.
    const twoSpaces = syntheticTrueType({
      name: 'Spaces',
      glyphs: [{ advance: 500 }, { advance: 250 }, { advance: 260 }],
      characters: [],
      cmapSubtables: [
        {
          platform: 1,
          encoding: 0,
          format: 0,
          mappings: [
            [0x20, 1],
            [0xca, 2],
          ],
        },
      ],
    });

    it.each([
      ['MacRomanEncoding', 'mac-roman', 0x41],
      ['MacRomanEncoding for the code 0xCA', 'mac-roman', 0xca],
      ['WinAnsiEncoding', 'win-ansi', 0x41],
      ['WinAnsiEncoding for the code 0xA0', 'win-ansi', 0xa0],
    ] as const)('selects the glyph of code 0x20 for the name space under %s', (_name, encoding, code) => {
      const input = { ...subtablesOf(twoSpaces), nonsymbolic: true, encoding, postNames: post(twoSpaces) } as const;
      expect(input.windowsUnicode).toBeUndefined();
      expect(select({ ...input, code, name: 'space' })).toBe(1);
    });

    it('selects the glyph of code 0xCA by the code itself', () => {
      const input = { ...subtablesOf(twoSpaces), symbolic: true, postNames: post(twoSpaces) } as const;
      expect(select({ ...input, code: 0xca })).toBe(2);
      expect(select({ ...input, code: 0x20 })).toBe(1);
    });
  });

  it('selects a code through the (1, 0) subtable of a program with no (3, 0) subtable', () => {
    const input = { ...subtablesOf(withoutUnicode), symbolic: true, postNames: post(withoutUnicode) } as const;
    expect(select({ ...input, code: 0xdb })).toBe(4);
  });
});
