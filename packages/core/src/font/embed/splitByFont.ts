import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';
import type { TrueTypeInternals } from '../fontFile/trueTypeInternals.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { isVariationSelector, trueTypeInternalsOf } from '../fontFile/trueTypeInternals.ts';

/** A run of text and the index in the fonts given of the font that shows it, or undefined when no font maps its characters. */
export interface FontRun {
  readonly font: number | undefined;
  readonly text: string;
}

const isSurrogate = (codePoint: number): boolean => codePoint >= 0xd8_00 && codePoint <= 0xdf_ff;

interface Candidate {
  readonly font: TrueTypeFont;
  readonly internals: TrueTypeInternals;
}

// Whether a font maps a character, and, for a character and the variation selector after it, the sequence too (OpenType 1.9.1, cmap, format 14).
const mapsBase = (candidate: Candidate, codePoint: number): boolean => !isSurrogate(codePoint) && candidate.font.hasGlyph(codePoint);

const mapsAll = (candidate: Candidate, codePoint: number, selector: number | undefined): boolean =>
  mapsBase(candidate, codePoint) && (selector === undefined || candidate.internals.cmap.variant(codePoint, selector) !== undefined);

/**
 * Splits text into runs by the font that shows each character, segmenting it as `textWidth` measures and `show` draws it: a character with the variation selector after it is one unit.
 * A unit stays in the font of the unit before it when that font maps all of it, the variation sequence included; otherwise it takes the first font that does, or, when no font maps the sequence, the font before it or the first font that maps the character alone, which `show` then draws with the character's own glyph.
 * A unit no font maps, an unpaired surrogate included, is in a run whose font is undefined. A variation selector with nothing before it stays in the run it falls in, so the runs' texts join back to the text; `show` drops it.
 * Throws InvalidArgumentError for a font `parseTrueTypeFont` did not return.
 */
export const splitByFont = (text: string, fonts: ReadonlyArray<TrueTypeFont>): ReadonlyArray<FontRun> => {
  const candidates = fonts.map((font): Candidate => {
    const internals = trueTypeInternalsOf(font);
    if (internals === undefined) {
      throw new InvalidArgumentError('splitByFont accepts only fonts parseTrueTypeFont read');
    }
    return { font, internals };
  });
  const characters = Array.from(text);
  const runs: Array<{ font: number | undefined; text: string }> = [];
  let current: number | undefined;
  // Variation selectors read before the first unit, which join its run.
  let leading = '';
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index] ?? '';
    const codePoint = character.codePointAt(0) ?? 0;
    const last = runs.at(-1);
    // A selector right after a character is read with it below, so one met here has nothing before it.
    if (isVariationSelector(codePoint)) {
      if (last === undefined) {
        leading += character;
      } else {
        last.text += character;
      }
      continue;
    }
    const next = characters[index + 1] ?? '';
    const selector = isVariationSelector(next.codePointAt(0) ?? 0) ? next.codePointAt(0) : undefined;
    const choose = (maps: (candidate: Candidate) => boolean): number | undefined => {
      const stay = current === undefined ? undefined : candidates[current];
      if (stay !== undefined && maps(stay)) {
        return current;
      }
      const first = candidates.findIndex(candidate => maps(candidate));
      return first === -1 ? undefined : first;
    };
    const font = choose(candidate => mapsAll(candidate, codePoint, selector)) ?? choose(candidate => mapsBase(candidate, codePoint));
    const unit = selector === undefined ? character : character + next;
    if (selector !== undefined) {
      index++;
    }
    if (last === undefined) {
      runs.push({ font, text: leading + unit });
    } else if (last.font === font) {
      last.text += unit;
    } else {
      runs.push({ font, text: unit });
    }
    current = font;
  }
  if (runs.length === 0 && leading.length > 0) {
    runs.push({ font: undefined, text: leading });
  }
  return runs.map(run => Object.freeze({ font: run.font, text: run.text }));
};
