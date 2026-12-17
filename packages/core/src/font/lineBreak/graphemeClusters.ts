import { GRAPHEME_BREAK_CLASSES } from './graphemeBreakProperties.ts';

// The Grapheme_Cluster_Break values by the short aliases the generated table gives them, in the order of the indexes a class stores in its low four bits.
const BREAK_VALUES = ['XX', 'CN', 'CR', 'EX', 'L', 'LF', 'LV', 'LVT', 'PP', 'RI', 'SM', 'T', 'V', 'ZWJ'] as const;

const BREAK_INDEXES: ReadonlyMap<string, number> = new Map(BREAK_VALUES.map((name, index) => [name, index]));

const breakIndex = (name: (typeof BREAK_VALUES)[number]): number => BREAK_INDEXES.get(name) ?? 0;

const CONTROL = breakIndex('CN');
const CR = breakIndex('CR');
const EXTEND = breakIndex('EX');
const L = breakIndex('L');
const LF = breakIndex('LF');
const LV = breakIndex('LV');
const LVT = breakIndex('LVT');
const PREPEND = breakIndex('PP');
const REGIONAL_INDICATOR = breakIndex('RI');
const SPACING_MARK = breakIndex('SM');
const T = breakIndex('T');
const V = breakIndex('V');
const ZWJ = breakIndex('ZWJ');

const BREAK_MASK = 15;

// The Indic_Conjunct_Break values and Extended_Pictographic, as the bits above the Grapheme_Cluster_Break index.
const INCB_LINKER = 16;
const INCB_CONSONANT = 32;
const INCB_EXTEND = 64;
const PICTOGRAPHIC = 128;

const FLAGS: ReadonlyMap<string, number> = new Map([
  ['Linker', INCB_LINKER],
  ['Consonant', INCB_CONSONANT],
  ['Extend', INCB_EXTEND],
  ['ExtPict', PICTOGRAPHIC],
]);

interface Table {
  readonly firsts: ReadonlyArray<number>;
  readonly lasts: ReadonlyArray<number>;
  readonly classes: ReadonlyArray<number>;
}

const parsed = (): Table => {
  const firsts: Array<number> = [];
  const lasts: Array<number> = [];
  const classes: Array<number> = [];
  for (const line of GRAPHEME_BREAK_CLASSES.split('\n')) {
    const [first = '', last = '', field = ''] = line.split(';');
    const [name = '', ...flags] = field.split('_');
    const index = BREAK_INDEXES.get(name);
    if (index === undefined) {
      throw new Error(`unknown grapheme break class ${field}`);
    }
    firsts.push(Number.parseInt(first, 16));
    lasts.push(Number.parseInt(last, 16));
    classes.push(flags.reduce((value, flag) => value | (FLAGS.get(flag) ?? 0), index));
  }
  return { firsts, lasts, classes };
};

// The table is read on the first call, so that importing the package does not parse it.
let table: Table | undefined;

// The class of a code point: Other, with no Indic_Conjunct_Break value and not Extended_Pictographic, unless the table lists it.
const classOf = (codePoint: number): number => {
  const { firsts, lasts, classes } = (table ??= parsed());
  let low = 0;
  let high = firsts.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (codePoint < (firsts[middle] ?? 0)) {
      high = middle - 1;
    } else if (codePoint > (lasts[middle] ?? 0)) {
      low = middle + 1;
    } else {
      return classes[middle] ?? 0;
    }
  }
  return 0;
};

// The GB11 state of the code points read so far: they end in neither form, in `\p{Extended_Pictographic} Extend*`, or in `\p{Extended_Pictographic} Extend* ZWJ`.
const NO_EMOJI = 0;
const EMOJI = 1;
const EMOJI_JOINER = 2;

/**
 * The extended grapheme cluster boundaries of a text, by the default rules GB1 to GB999 of UAX #29, Unicode 18.0.0, 3.1.1, which CSS Text Module Level 3, 1 makes the typographic character unit: the UTF-16 offset after each cluster, in increasing order, ending at the length of the text. The empty text has none (GB1, GB2).
 *
 * A lone surrogate is one code point, of class Other, which GraphemeBreakProperty.txt gives every code point it does not list.
 */
export const graphemeClusterBoundaries = (text: string): Array<number> => {
  const boundaries: Array<number> = [];
  let previous = -1;
  // The number of Regional_Indicator code points that end the text read so far (GB12, GB13).
  let indicators = 0;
  let emoji = NO_EMOJI;
  // The text read so far ends in `\p{InCB=Linker} \p{InCB=Extend}*` (GB9c).
  let linked = false;
  for (let offset = 0; offset < text.length;) {
    const codePoint = text.codePointAt(offset) ?? 0;
    const current = classOf(codePoint);
    const after = current & BREAK_MASK;
    if (previous !== -1) {
      const before = previous & BREAK_MASK;
      let joined: boolean;
      if (before === CR && after === LF) {
        // GB3
        joined = true;
      } else if (before === CONTROL || before === CR || before === LF || after === CONTROL || after === CR || after === LF) {
        // GB4, GB5
        joined = false;
      } else {
        joined =
          // GB6
          (before === L && (after === L || after === V || after === LV || after === LVT)) ||
          // GB7
          ((before === LV || before === V) && (after === V || after === T)) ||
          // GB8
          ((before === LVT || before === T) && after === T) ||
          // GB9
          after === EXTEND ||
          after === ZWJ ||
          // GB9a
          after === SPACING_MARK ||
          // GB9b
          before === PREPEND ||
          // GB9c
          (linked && (current & INCB_CONSONANT) !== 0) ||
          // GB11
          (emoji === EMOJI_JOINER && (current & PICTOGRAPHIC) !== 0) ||
          // GB12, GB13
          (after === REGIONAL_INDICATOR && indicators % 2 === 1);
      }
      // GB999
      if (!joined) {
        boundaries.push(offset);
      }
    }
    indicators = after === REGIONAL_INDICATOR ? indicators + 1 : 0;
    emoji = (current & PICTOGRAPHIC) !== 0 ? EMOJI : emoji === EMOJI && after === EXTEND ? EMOJI : emoji === EMOJI && after === ZWJ ? EMOJI_JOINER : NO_EMOJI;
    linked = (current & INCB_LINKER) !== 0 || (linked && (current & INCB_EXTEND) !== 0);
    previous = current;
    offset += codePoint > 0xff_ff ? 2 : 1;
  }
  // GB2
  if (text.length > 0) {
    boundaries.push(text.length);
  }
  return boundaries;
};
