import type { VerticalAlternates } from '../fontFile/verticalAlternates.ts';

import { SCRIPT_RANGES } from './unicodeScripts.ts';

/** The OpenType script tags whose `vert` lookups vertical `show` applies, `DFLT` for text of any other script or of none. */
export const VERTICAL_SCRIPT_TAGS = ['DFLT', 'latn', 'grek', 'cyrl', 'hani', 'kana', 'hang', 'bopo'] as const;

type VerticalScriptTag = (typeof VERTICAL_SCRIPT_TAGS)[number];

// The OpenType script tag registry (OpenType 1.9.1, Script tags) gives each Unicode Script its tag: Hiragana and Katakana share `kana`. Common and Inherited characters have no script of their own and take one from the text around them (UAX #24, 5.2), which `undefined` stands for.
const TAGS = new Map<string, VerticalScriptTag | undefined>([
  ['Common', undefined],
  ['Inherited', undefined],
  ['Latin', 'latn'],
  ['Greek', 'grek'],
  ['Cyrillic', 'cyrl'],
  ['Han', 'hani'],
  ['Hiragana', 'kana'],
  ['Katakana', 'kana'],
  ['Hangul', 'hang'],
  ['Bopomofo', 'bopo'],
]);

// The ranges in increasing order, read once: 357 ranges in Unicode 18.0.
const FIRSTS: Array<number> = [];
const LASTS: Array<number> = [];
const VALUES: Array<VerticalScriptTag | undefined> = [];
for (const line of SCRIPT_RANGES.split('\n')) {
  const [first = '', last = '', value = ''] = line.split(';');
  FIRSTS.push(Number.parseInt(first, 16));
  LASTS.push(Number.parseInt(last, 16));
  VALUES.push(TAGS.get(value));
}

const NEUTRAL = 'neutral';

/** The script tag of a code point, `DFLT` for a script the tags above leave out or an unassigned code point, or `neutral` for a Common or Inherited character. */
export const scriptTagOf = (codePoint: number): VerticalScriptTag | typeof NEUTRAL => {
  let low = 0;
  let high = FIRSTS.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (codePoint < (FIRSTS[middle] ?? 0)) {
      high = middle - 1;
    } else if (codePoint > (LASTS[middle] ?? 0)) {
      low = middle + 1;
    } else {
      return VALUES[middle] ?? NEUTRAL;
    }
  }
  return 'DFLT';
};

/**
 * The script tag of each character of a string, by the UTF-16 offset of its first code unit: its own, or for a Common or Inherited character the tag of the nearest character before it that has one, else of the nearest after it, else `DFLT`.
 * The work is one table lookup per code point and one pass over the string each way.
 */
export const resolvedScriptTags = (text: string): ReadonlyArray<VerticalScriptTag | undefined> => {
  const tags: Array<VerticalScriptTag | undefined> = Array.from({ length: text.length });
  let first: VerticalScriptTag | undefined;
  let previous: VerticalScriptTag | undefined;
  for (let index = 0; index < text.length; index++) {
    const codePoint = text.codePointAt(index) ?? 0;
    const own = scriptTagOf(codePoint);
    if (own !== NEUTRAL) {
      previous = own;
      first ??= own;
    }
    tags[index] = previous;
    if (codePoint > 0xff_ff) {
      index++;
    }
  }
  // The characters before the first that has a script take its script, as the nearest after them.
  for (let index = 0; index < text.length && tags[index] === undefined; index++) {
    tags[index] = first ?? 'DFLT';
  }
  return tags;
};

/**
 * The vertical alternate of a glyph under each script tag a vertical handle selects, resolved once when the handle is made, and whether the font has a `vert` feature: whether any of those selections, by any of the reader's selection steps, reaches a `vert` lookup.
 */
export interface VerticalSelections {
  readonly alternates: ReadonlyMap<VerticalScriptTag, (glyph: number) => number>;
  readonly hasVert: boolean;
}

/**
 * Resolves the `vert` lookups of every script tag in VERTICAL_SCRIPT_TAGS with one language system, so that a malformed `GSUB` table or one past its limits throws here and never while text is shown.
 * Holds eight functions, each over the lookups the font's reader already keeps, for as long as the handle.
 */
export const verticalSelections = (alternates: VerticalAlternates, language: string | undefined): VerticalSelections => {
  const selections = VERTICAL_SCRIPT_TAGS.map(script => [script, alternates.selection(language === undefined ? { script } : { script, language })] as const);
  return {
    alternates: new Map(selections.map(([script, selection]) => [script, selection.alternate] as const)),
    hasVert: selections.some(([, selection]) => selection.lookups > 0),
  };
};
