import { allocate, allocateBytes } from '../../error/allocation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';

import { EAST_ASIAN_WIDTHS, LINE_BREAK_CLASSES, UNASSIGNED_PICTOGRAPHIC } from './lineBreakProperties.ts';

/**
 * How strictly `lineBreaks` keeps punctuation, small kana and the prolonged sound mark from starting a line, under the names the CSS `line-break` property gives the levels (CSS Text Module Level 3, CRD 2026-08-14, 5.2).
 * - `strict`, the default, is the untailored UAX #14 algorithm, which resolves class CJ (small kana and U+30FC) to NS (LB1), so none of them starts a line.
 * - `normal` also allows a break before U+301C WAVE DASH and U+30A0 KATAKANA-HIRAGANA DOUBLE HYPHEN.
 * - `loose` also allows a break before a CJ character, before the iteration marks U+3005, U+303B, U+309D, U+309E, U+30FD and U+30FE, between two characters of class IN such as U+2026, before the centred punctuation U+30FB, U+FF1A, U+FF1B, U+FF65, U+203C, U+2047, U+2048, U+2049, U+FF01 and U+FF1F, before a character of class PO and after one of class PR whose East_Asian_Width is A, F or W, and before U+2010 and U+2013 after a character of class ID.
 *
 * `normal` and `loose` are the rule sets CSS gives Chinese and Japanese text. For text of other writing systems the breaks CSS allows only in Chinese and Japanese (the first item of `normal`, and the centred punctuation, PO and PR items of `loose`) would be forbidden, so `strict` is the level that matches CSS `normal` there.
 *
 * CSS forbids a break before a PO and after a PR whose East_Asian_Width is A, F or W except under `loose`, but `strict` and `normal` follow the untailored algorithm there and allow one wherever no rule of UAX #14 keeps the pair together, as between ー and ％ in `ー％` (NS), between ！ and ％ in `！％` (EX), between ） and ％ in `（五十）％` (LB25 keeps a PO after a closing bracket only when a number precedes it) and between ￥ and （ in `￥（概算）`.
 */
export type LineBreakStrictness = 'strict' | 'normal' | 'loose';

/** The options of `lineBreaks`. */
export interface LineBreakOptions {
  /** The strictness level, `strict` by default. */
  readonly strictness?: LineBreakStrictness;
}

/** A break that a line must take, after a hard line break or at the end of the text (UAX #14 LB3 to LB6), or one it may take. */
export type LineBreakKind = 'mandatory' | 'allowed';

/** A line break opportunity: a line may end, or must end, before the UTF-16 code unit at `offset`. */
export interface LineBreak {
  /** The UTF-16 offset of the first code unit after the break, from 1 to the length of the text. */
  readonly offset: number;
  readonly kind: LineBreakKind;
}

// The classes the generated table can hold, which are those of LineBreak.txt less AI, SA, SG and XX, which LB1 resolves (see the table's header), in the order of the indexes the unit arrays store.
const CLASS_NAMES = [
  'AK',
  'AL',
  'AP',
  'AS',
  'B2',
  'BA',
  'BB',
  'BK',
  'CB',
  'CJ',
  'CL',
  'CM',
  'CP',
  'CR',
  'EB',
  'EM',
  'EX',
  'GL',
  'H2',
  'H3',
  'HH',
  'HL',
  'HY',
  'ID',
  'IN',
  'IS',
  'JL',
  'JT',
  'JV',
  'LF',
  'NL',
  'NS',
  'NU',
  'OP',
  'PO',
  'PR',
  'QU',
  'RI',
  'SP',
  'SY',
  'VF',
  'VI',
  'WJ',
  'ZW',
  'ZWJ',
] as const;

type LineBreakClass = (typeof CLASS_NAMES)[number];

const CLASS_INDEXES: ReadonlyMap<string, number> = new Map(CLASS_NAMES.map((name, index) => [name, index]));

const classIndex = (name: LineBreakClass): number => CLASS_INDEXES.get(name) ?? 0;

const AL = classIndex('AL');
const CM = classIndex('CM');
const CJ = classIndex('CJ');
const NS = classIndex('NS');
const ZWJ = classIndex('ZWJ');

// The East_Asian_Width values the rules read, as the unit arrays store them, with 0 for any other.
const WIDTH_A = 1;
const WIDTH_F = 2;
const WIDTH_W = 3;
const WIDTH_H = 4;

// The flags of a unit, as the unit arrays store them.
const QUOTE_PI = 1;
const QUOTE_PF = 2;
const UNASSIGNED_PICTOGRAPHIC_FLAG = 4;
// The strictness level allows a break before this NS or EX character, which LB13, LB16 and LB21 would otherwise forbid.
const BREAK_BEFORE = 8;
// The unit's last code point is a zero width joiner (LB8a).
const ENDS_WITH_JOINER = 16;

interface Ranges<T> {
  readonly firsts: Int32Array;
  readonly lasts: Int32Array;
  readonly values: ReadonlyArray<T>;
}

// A generated `FIRST;LAST;VALUE` table, read into parallel arrays for a binary search.
const ranges = <T>(table: string, value: (field: string) => T): Ranges<T> => {
  const lines = table.split('\n');
  const firsts = new Int32Array(lines.length);
  const lasts = new Int32Array(lines.length);
  const values = lines.map((line, index) => {
    const [first = '', last = '', field = ''] = line.split(';');
    firsts[index] = Number.parseInt(first, 16);
    lasts[index] = Number.parseInt(last, 16);
    return value(field);
  });
  return { firsts, lasts, values };
};

const find = <T>(table: Ranges<T>, codePoint: number): T | undefined => {
  let low = 0;
  let high = table.firsts.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (codePoint < (table.firsts[middle] ?? 0)) {
      high = middle - 1;
    } else if (codePoint > (table.lasts[middle] ?? 0)) {
      low = middle + 1;
    } else {
      return table.values[middle];
    }
  }
  return undefined;
};

interface Tables {
  // The class index and quote flag of each range.
  readonly classes: Ranges<{ readonly index: number; readonly quote: number }>;
  readonly widths: Ranges<number>;
  readonly pictographic: Ranges<true>;
}

// The tables are read on the first call, so that importing the package does not parse them.
let tables: Tables | undefined;

const loaded = (): Tables =>
  (tables ??= {
    classes: ranges(LINE_BREAK_CLASSES, field => {
      const [name = '', quote] = field.split('_');
      const index = CLASS_INDEXES.get(name);
      if (index === undefined) {
        throw new Error(`unknown line break class ${field}`);
      }
      return { index, quote: quote === 'Pi' ? QUOTE_PI : quote === 'Pf' ? QUOTE_PF : 0 };
    }),
    widths: ranges(EAST_ASIAN_WIDTHS, field => (field === 'A' ? WIDTH_A : field === 'F' ? WIDTH_F : field === 'W' ? WIDTH_W : field === 'H' ? WIDTH_H : 0)),
    pictographic: ranges(UNASSIGNED_PICTOGRAPHIC, () => true as const),
  });

// The units of a text in parallel arrays, one entry per unit: a character and the combining marks and zero width joiners UAX #14 LB9 attaches to it, which the rules from LB11 on read as one character of the base's class.
interface Units {
  readonly starts: Int32Array;
  readonly codePoints: Int32Array;
  // The class index of the base before LB10, whose CM or ZWJ the rules from LB11 on read as AL.
  readonly bases: Uint8Array;
  readonly classes: Uint8Array;
  readonly widths: Uint8Array;
  readonly flags: Uint8Array;
}

// CSS Text 3, 5.2: the characters `normal` and `loose` allow a break before, and those only `loose` does.
const NORMAL_BREAK_BEFORE: ReadonlySet<number> = new Set([0x30_1c, 0x30_a0]);
const LOOSE_BREAK_BEFORE: ReadonlySet<number> = new Set([
  ...NORMAL_BREAK_BEFORE,
  0x30_05,
  0x30_3b,
  0x30_9d,
  0x30_9e,
  0x30_fd,
  0x30_fe,
  0x30_fb,
  0xff_1a,
  0xff_1b,
  0xff_65,
  0x20_3c,
  0x20_47,
  0x20_48,
  0x20_49,
  0xff_01,
  0xff_1f,
]);

// UAX #14 LB9: the classes that take no combining marks.
const NO_BASE: ReadonlySet<number> = new Set((['BK', 'CR', 'LF', 'NL', 'SP', 'ZW'] as const).map(classIndex));
const HARD: ReadonlySet<LineBreakClass> = new Set(['BK', 'CR', 'LF', 'NL']);
const LB15A_BEFORE: ReadonlySet<LineBreakClass> = new Set(['BK', 'CR', 'LF', 'NL', 'OP', 'QU', 'GL', 'SP', 'ZW']);
const LB15B_AFTER: ReadonlySet<LineBreakClass> = new Set(['SP', 'GL', 'WJ', 'CL', 'QU', 'CP', 'EX', 'IS', 'SY', 'BK', 'CR', 'LF', 'NL', 'ZW']);
const LB20A_BEFORE: ReadonlySet<LineBreakClass> = new Set(['BK', 'CR', 'LF', 'NL', 'SP', 'ZW', 'CB', 'GL']);
const KOREAN: ReadonlySet<LineBreakClass> = new Set(['JL', 'JV', 'JT', 'H2', 'H3']);

const isLetter = (lineBreak: LineBreakClass): boolean => lineBreak === 'AL' || lineBreak === 'HL';
const isHyphen = (lineBreak: LineBreakClass): boolean => lineBreak === 'HY' || lineBreak === 'HH';

const isStrictness = (value: unknown): value is LineBreakStrictness => value === 'strict' || value === 'normal' || value === 'loose';

const units = (text: string, strictness: LineBreakStrictness): Units => {
  const { classes, widths, pictographic } = loaded();
  const breakBefore = strictness === 'loose' ? LOOSE_BREAK_BEFORE : strictness === 'normal' ? NORMAL_BREAK_BEFORE : new Set<number>();
  // A text has at most one unit per code unit, so the arrays are cut to the count at the end.
  const starts = allocate(Int32Array, text.length, "the starts of a text's units");
  const codePoints = allocate(Int32Array, text.length, "the code points of a text's units");
  const bases = allocateBytes(text.length, "the base classes of a text's units");
  const unitClasses = allocateBytes(text.length, "the line break classes of a text's units");
  const eastAsianWidths = allocateBytes(text.length, "the East Asian widths of a text's units");
  const flags = allocateBytes(text.length, "the flags of a text's units");
  let count = 0;
  for (let offset = 0; offset < text.length;) {
    // A lone surrogate is its own code point, of class SG, which LB1 resolves to AL.
    const codePoint = text.codePointAt(offset) ?? 0;
    const entry = find(classes, codePoint);
    const original = entry?.index ?? AL;
    const previous = count - 1;
    if ((original === CM || original === ZWJ) && previous >= 0 && !NO_BASE.has(bases[previous] ?? AL)) {
      flags[previous] = original === ZWJ ? (flags[previous] ?? 0) | ENDS_WITH_JOINER : (flags[previous] ?? 0) & ~ENDS_WITH_JOINER;
    } else {
      starts[count] = offset;
      codePoints[count] = codePoint;
      if (original === CM || original === ZWJ) {
        // LB10: as U+0041, with East_Asian_Width Na and not Extended_Pictographic.
        bases[count] = original;
        unitClasses[count] = AL;
        flags[count] = original === ZWJ ? ENDS_WITH_JOINER : 0;
      } else {
        // LB1 resolves CJ to NS. `loose` allows a break before it as before the characters it names, so that only LB16 and LB21 are relaxed and the rules after it still read NS.
        const cj = original === CJ;
        bases[count] = cj ? NS : original;
        unitClasses[count] = cj ? NS : original;
        eastAsianWidths[count] = find(widths, codePoint) ?? 0;
        flags[count] =
          (entry?.quote ?? 0) |
          (find(pictographic, codePoint) === true ? UNASSIGNED_PICTOGRAPHIC_FLAG : 0) |
          (breakBefore.has(codePoint) || (strictness === 'loose' && cj) ? BREAK_BEFORE : 0);
      }
      count++;
    }
    offset += codePoint > 0xff_ff ? 2 : 1;
  }
  return {
    starts: starts.subarray(0, count),
    codePoints: codePoints.subarray(0, count),
    bases: bases.subarray(0, count),
    classes: unitClasses.subarray(0, count),
    widths: eastAsianWidths.subarray(0, count),
    flags: flags.subarray(0, count),
  };
};

// The strictness the options of a call to `caller` ask for, `strict` by default, after checking them as a caller without type checking can pass them, and refusing them with `reason`.
export const strictnessOption = (options: unknown, caller: 'lineBreaks' | 'wrapText', reason: 'line-break-input' | 'wrap-text-input'): LineBreakStrictness => {
  if (options === undefined) {
    return 'strict';
  }
  if (typeof options !== 'object' || options === null) {
    throw new InvalidArgumentError(`${caller}: options ${shownValue(options)} is not an object`, reason, 'options');
  }
  const strictness = 'strictness' in options ? options.strictness : undefined;
  if (strictness === undefined) {
    return 'strict';
  }
  if (!isStrictness(strictness)) {
    throw new InvalidArgumentError(`${caller}: strictness ${shownValue(strictness)} is not 'strict', 'normal' or 'loose'`, reason, 'options.strictness');
  }
  return strictness;
};

// The strictness a call asks for, after checking its arguments as a caller without type checking can pass them.
const strictnessOf = (text: unknown, options: unknown): LineBreakStrictness => {
  if (typeof text !== 'string') {
    throw new InvalidArgumentError(`lineBreaks: text ${shownValue(text)} is not a string`, 'line-break-input', 'text');
  }
  return strictnessOption(options, 'lineBreaks', 'line-break-input');
};

/**
 * The line break opportunities of a text by the Unicode Line Breaking Algorithm (UAX #14, Unicode 18.0.0), in increasing order of offset: each position where a line may end, `allowed`, or must end, `mandatory`, after a hard line break (BK, CR, LF or NL, LB4 and LB5) and at the end of the text (LB3), which is the last entry of a text that is not empty. Each offset is a UTF-16 offset at a code point boundary: a break never falls inside a surrogate pair or before the start of the text (LB2), and an empty text has none.
 *
 * With `strictness: 'strict'`, the default, the result is that of the untailored algorithm, with the resolutions LB1 gives in the absence of other criteria: AI, SG and XX resolve to AL, SA to CM or AL by General_Category, and CJ to NS; `normal` and `loose` tailor it as {@link LineBreakStrictness} describes. Since AI resolves to AL, LB28 keeps a pair of U+2015 HORIZONTAL BAR together, as LB17 keeps a pair of U+2014 EM DASH (B2) and LB22 keeps U+2026 and U+2025 (IN) pairs, the last except under `loose`.
 *
 * The opportunities are where a line may end, not where it should: the algorithm does no hyphenation, does not split a word that has no opportunity, and does not find word boundaries in text of the scripts of class SA, such as Thai, whose letters it resolves to AL. It reads no font and does no shaping.
 *
 * The work is linear in the length of the text, with one search of the generated property tables per code point. The tables are read on the first call.
 *
 * Throws InvalidArgumentError reason `line-break-input` for a text that is not a string, options that are not an object, or a strictness other than `strict`, `normal` and `loose`; its `argument` names which.
 */
export const lineBreaks = (text: string, options?: LineBreakOptions): Array<LineBreak> => {
  const strictness = strictnessOf(text, options);
  const loose = strictness === 'loose';
  const { starts, codePoints, bases, classes, widths, flags } = units(text, strictness);
  const count = starts.length;
  // The class of the unit at an index, or undefined before the first unit and after the last.
  const classAt = (index: number): LineBreakClass | undefined => CLASS_NAMES[classes[index] ?? -1];
  const has = (index: number, flag: number): boolean => ((flags[index] ?? 0) & flag) !== 0;
  const isEastAsian = (index: number): boolean => widths[index] === WIDTH_F || widths[index] === WIDTH_W || widths[index] === WIDTH_H;
  const isWideOrAmbiguous = (index: number): boolean => widths[index] === WIDTH_A || widths[index] === WIDTH_F || widths[index] === WIDTH_W;
  const isDottedCircle = (index: number): boolean => bases[index] === AL && codePoints[index] === 0x25_cc;
  // UAX #14 LB28a: AK, U+25CC DOTTED CIRCLE and AS.
  const isAksara = (index: number): boolean => classAt(index) === 'AK' || classAt(index) === 'AS' || isDottedCircle(index);
  // For each unit, the index of the last unit at or before it that is not SP, or -1: the start of the `X SP*` the rules read.
  const beforeSpaces = allocate(Int32Array, count, 'the unit before the spaces at each unit');
  // For each unit, whether it ends `NU (SY | IS)*` (LB25).
  const numeric = allocateBytes(count, 'the numeric runs ending at each unit');
  // For each unit, the number of RI units that end at it (LB30a).
  const indicators = allocate(Int32Array, count, 'the regional indicators ending at each unit');
  for (let index = 0; index < count; index++) {
    const lineBreak = classAt(index);
    beforeSpaces[index] = lineBreak === 'SP' ? (index === 0 ? -1 : (beforeSpaces[index - 1] ?? -1)) : index;
    numeric[index] = lineBreak === 'NU' || ((lineBreak === 'SY' || lineBreak === 'IS') && index > 0 && numeric[index - 1] === 1) ? 1 : 0;
    indicators[index] = lineBreak === 'RI' ? (index === 0 ? 0 : (indicators[index - 1] ?? 0)) + 1 : 0;
  }
  const looseAfterPrefix = (index: number): boolean => loose && classAt(index) === 'PR' && isWideOrAmbiguous(index);
  const looseBeforeSuffix = (index: number): boolean => loose && classAt(index) === 'PO' && isWideOrAmbiguous(index);

  // The rules of UAX #14, 6.1 and 6.2, in order, for the position between units index - 1 and index: undefined where no break is allowed.
  const decide = (index: number): LineBreakKind | undefined => {
    const before = index - 1;
    const after = index;
    const a = classAt(before);
    const b = classAt(after);
    if (a === undefined || b === undefined) {
      return undefined;
    }
    const next = classAt(index + 1);
    const previous = classAt(index - 2);
    const spacedIndex = beforeSpaces[index - 1] ?? -1;
    const spaced = classAt(spacedIndex);
    // LB4, LB5: hard line breaks.
    if (a === 'BK') {
      return 'mandatory';
    }
    if (a === 'CR' && b === 'LF') {
      return undefined;
    }
    if (a === 'CR' || a === 'LF' || a === 'NL') {
      return 'mandatory';
    }
    // LB6, LB7.
    if (HARD.has(b) || b === 'SP' || b === 'ZW') {
      return undefined;
    }
    // LB8: ZW SP* ÷.
    if (spaced === 'ZW') {
      return 'allowed';
    }
    // LB8a: ZWJ ×.
    if (has(before, ENDS_WITH_JOINER)) {
      return undefined;
    }
    // LB11, LB12, LB12a.
    if (b === 'WJ' || a === 'WJ' || a === 'GL' || (b === 'GL' && a !== 'SP' && !isHyphen(a))) {
      return undefined;
    }
    // LB13, where `loose` allows a break before U+FF01 and U+FF1F.
    if (b === 'CL' || b === 'CP' || (b === 'EX' && !has(after, BREAK_BEFORE)) || b === 'SY') {
      return undefined;
    }
    // LB14: OP SP* ×.
    if (spaced === 'OP') {
      return undefined;
    }
    // LB15a: (sot | BK | CR | LF | NL | OP | QU | GL | SP | ZW) [\p{Pi}&QU] SP* ×.
    if (spaced === 'QU' && has(spacedIndex, QUOTE_PI)) {
      const opener = classAt(spacedIndex - 1);
      if (opener === undefined || LB15A_BEFORE.has(opener)) {
        return undefined;
      }
    }
    // LB15b: × [\p{Pf}&QU] (SP | GL | WJ | CL | QU | CP | EX | IS | SY | BK | CR | LF | NL | ZW | eot).
    if (b === 'QU' && has(after, QUOTE_PF) && (next === undefined || LB15B_AFTER.has(next))) {
      return undefined;
    }
    // LB15c: SP ÷ IS NU.
    if (a === 'SP' && b === 'IS' && next === 'NU') {
      return 'allowed';
    }
    // LB15d: × IS.
    if (b === 'IS') {
      return undefined;
    }
    // LB16: (CL | CP) SP* × NS, where `normal` and `loose` allow a break before some NS characters.
    if ((spaced === 'CL' || spaced === 'CP') && b === 'NS' && !has(after, BREAK_BEFORE)) {
      return undefined;
    }
    // LB17: B2 SP* × B2.
    if (spaced === 'B2' && b === 'B2') {
      return undefined;
    }
    // LB18: SP ÷.
    if (a === 'SP') {
      return 'allowed';
    }
    // LB19: × [QU - \p{Pi}], [QU - \p{Pf}] ×.
    if ((b === 'QU' && !has(after, QUOTE_PI)) || (a === 'QU' && !has(before, QUOTE_PF))) {
      return undefined;
    }
    // LB19a: quotation marks break only between East Asian characters.
    if (b === 'QU' && (!isEastAsian(before) || next === undefined || !isEastAsian(index + 1))) {
      return undefined;
    }
    if (a === 'QU' && (!isEastAsian(after) || previous === undefined || !isEastAsian(index - 2))) {
      return undefined;
    }
    // LB20: ÷ CB, CB ÷.
    if (a === 'CB' || b === 'CB') {
      return 'allowed';
    }
    // LB20a: (sot | BK | CR | LF | NL | SP | ZW | CB | GL) (HY | HH) × (AL | HL).
    if (isHyphen(a) && isLetter(b) && (previous === undefined || LB20A_BEFORE.has(previous))) {
      return undefined;
    }
    // LB21, where `normal` and `loose` allow a break before some NS characters, and `loose` before U+2010 and U+2013 after ID.
    const hyphenAfterIdeograph = loose && a === 'ID' && (codePoints[after] === 0x20_10 || codePoints[after] === 0x20_13);
    if (((b === 'BA' || b === 'HH') && !hyphenAfterIdeograph) || b === 'HY' || (b === 'NS' && !has(after, BREAK_BEFORE)) || a === 'BB') {
      return undefined;
    }
    // LB21a: HL (HY | HH) × [^HL].
    if (previous === 'HL' && isHyphen(a) && b !== 'HL') {
      return undefined;
    }
    // LB21b: SY × HL.
    if (a === 'SY' && b === 'HL') {
      return undefined;
    }
    // LB22: × IN, where `loose` allows a break between two IN characters.
    if (b === 'IN' && !(loose && a === 'IN')) {
      return undefined;
    }
    // LB23.
    if ((isLetter(a) && b === 'NU') || (a === 'NU' && isLetter(b))) {
      return undefined;
    }
    // From LB23a on, `loose` allows a break before a PO and after a PR whose East_Asian_Width is A, F or W.
    const suffix = (b === 'PO' || b === 'PR') && !looseBeforeSuffix(after);
    const prefix = (a === 'PR' || a === 'PO') && !looseAfterPrefix(before);
    // LB23a: PR × (ID | EB | EM), (ID | EB | EM) × PO.
    if ((a === 'PR' && prefix && (b === 'ID' || b === 'EB' || b === 'EM')) || ((a === 'ID' || a === 'EB' || a === 'EM') && b === 'PO' && suffix)) {
      return undefined;
    }
    // LB24: (PR | PO) × (AL | HL), (AL | HL) × (PR | PO).
    if ((prefix && isLetter(b)) || (isLetter(a) && suffix)) {
      return undefined;
    }
    // LB25: NU (SY | IS)* (CL | CP)? × (PO | PR), (PO | PR) × OP? IS? NU, (HY | IS) × NU, NU (SY | IS)* × NU.
    if (suffix && (numeric[index - 1] === 1 || ((a === 'CL' || a === 'CP') && numeric[index - 2] === 1))) {
      return undefined;
    }
    if (prefix && (b === 'NU' || (b === 'OP' && (next === 'NU' || (next === 'IS' && classAt(index + 2) === 'NU'))))) {
      return undefined;
    }
    if (b === 'NU' && (a === 'HY' || a === 'IS' || numeric[index - 1] === 1)) {
      return undefined;
    }
    // LB26: Korean syllable blocks.
    if (
      (a === 'JL' && (b === 'JL' || b === 'JV' || b === 'H2' || b === 'H3')) ||
      ((a === 'JV' || a === 'H2') && (b === 'JV' || b === 'JT')) ||
      ((a === 'JT' || a === 'H3') && b === 'JT')
    ) {
      return undefined;
    }
    // LB27: (JL | JV | JT | H2 | H3) × PO, PR × (JL | JV | JT | H2 | H3).
    if ((KOREAN.has(a) && b === 'PO' && suffix) || (a === 'PR' && prefix && KOREAN.has(b))) {
      return undefined;
    }
    // LB28: (AL | HL) × (AL | HL).
    if (isLetter(a) && isLetter(b)) {
      return undefined;
    }
    // LB28a: Brahmic orthographic syllables.
    if (
      (a === 'AP' && isAksara(after)) ||
      (isAksara(before) && (b === 'VF' || b === 'VI')) ||
      (a === 'VI' && isAksara(index - 2) && (b === 'AK' || isDottedCircle(after))) ||
      (isAksara(before) && isAksara(after) && next === 'VF')
    ) {
      return undefined;
    }
    // LB29: IS × (AL | HL).
    if (a === 'IS' && isLetter(b)) {
      return undefined;
    }
    // LB30: (AL | HL | NU) × [OP - $EastAsian], [CP - $EastAsian] × (AL | HL | NU).
    if (((isLetter(a) || a === 'NU') && b === 'OP' && !isEastAsian(after)) || (a === 'CP' && !isEastAsian(before) && (isLetter(b) || b === 'NU'))) {
      return undefined;
    }
    // LB30a: regional indicators pair from the start of their run.
    if (a === 'RI' && b === 'RI' && (indicators[index - 1] ?? 0) % 2 === 1) {
      return undefined;
    }
    // LB30b: EB × EM, [\p{Extended_Pictographic}&\p{Cn}] × EM.
    if (b === 'EM' && (a === 'EB' || has(before, UNASSIGNED_PICTOGRAPHIC_FLAG))) {
      return undefined;
    }
    // LB31.
    return 'allowed';
  };

  const breaks: Array<LineBreak> = [];
  for (let index = 1; index < count; index++) {
    const kind = decide(index);
    if (kind !== undefined) {
      breaks.push({ offset: starts[index] ?? 0, kind });
    }
  }
  // LB3: ! eot.
  if (count > 0) {
    breaks.push({ offset: text.length, kind: 'mandatory' });
  }
  return breaks;
};
