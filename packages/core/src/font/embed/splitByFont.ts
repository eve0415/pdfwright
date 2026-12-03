import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';
import type { TextOptions } from '../fontFile/textOptions.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shouldPlaceMarks } from '../fontFile/textOptions.ts';
import { baseGlyph, fontCoverageClusters, hasMarkCodePoints, mapCluster } from '../fontFile/textUnits.ts';
import { trueTypeInternalsOf } from '../fontFile/trueTypeInternals.ts';

/** A run of text and the index in the fonts given of the font that shows it, or undefined when no font maps it. */
export interface FontRun {
  readonly font: number | undefined;
  readonly text: string;
}

interface Coverage {
  readonly first: number;
  readonly exact: boolean;
}

/**
 * Splits text into runs by font. With marks: 'place' (the default), one font must cover each base with its attached nonspacing or enclosing marks, using the same composition and variation sequences as `show`.
 * With marks: 'leave', all clusters select fonts per glyph, keeping variation sequences together. A composable pair split across fonts stays decomposed. Clusters with only spacing marks select fonts per glyph in either mode.
 * A cluster stays in the preceding font if that font covers it, or takes the first font that does. A font that covers every explicit variation sequence takes precedence over one that falls back to a base glyph.
 * If no font covers a cluster, its run has an undefined font. Unattached variation selectors stay in the surrounding run so the run texts join back to the input.
 * Each distinct cluster scans the fonts up to the first exact match once. Each occurrence can also check its preceding font, so the work is bounded by the text length plus the total length of the distinct clusters times the number of fonts.
 * Reads no GSUB, GPOS or GDEF and applies no kerning or ligatures. Use `drawGlyphs` for fully shaped text.
 * Throws InvalidArgumentError for a font `parseTrueTypeFont` did not return, or with reason text-marks for an invalid marks value. A combining cluster over 256 UTF-16 code units throws ResourceLimitError with reason glyph-cluster-text.
 */
export const splitByFont = (text: string, fonts: ReadonlyArray<TrueTypeFont>, options?: TextOptions): ReadonlyArray<FontRun> => {
  const placeMarks = shouldPlaceMarks(options?.marks);
  const candidates = fonts.map(font => {
    const internals = trueTypeInternalsOf(font);
    if (internals === undefined) {
      throw new InvalidArgumentError('splitByFont accepts only fonts parseTrueTypeFont read');
    }
    return { font, internals };
  });
  const runs: Array<{ font: number | undefined; text: string }> = [];
  const append = (source: string, last: { font: number | undefined; text: string } | undefined, font: number | undefined): void => {
    if (last !== undefined && last.font === font) {
      last.text += source;
    } else {
      runs.push({ font, text: source });
    }
  };
  if (!hasMarkCodePoints(text)) {
    const cache = new Map<string, number>();
    for (const character of text) {
      const codePoint = character.codePointAt(0) ?? 0;
      let first = cache.get(character);
      if (first === undefined) {
        first = candidates.findIndex(candidate => baseGlyph(candidate.font, codePoint) !== 0);
        cache.set(character, first);
      }
      const last = runs.at(-1);
      const current = last?.font;
      const stay = first !== -1 && current !== undefined && current > first ? candidates[current] : undefined;
      const font = stay !== undefined && baseGlyph(stay.font, codePoint) !== 0 ? current : first === -1 ? undefined : first;
      append(character, last, font);
    }
    return runs.map(run => Object.freeze(run));
  }
  const cache = new Map<string, Coverage>();
  let leading = '';
  for (const cluster of fontCoverageClusters(text, !placeMarks)) {
    if (cluster.units.length === 0) {
      leading = cluster.text;
      continue;
    }
    const key = cluster.units.map(unit => unit.text).join('');
    let coverage = cache.get(key);
    if (coverage === undefined) {
      let firstExact = -1;
      let firstFallback = -1;
      for (const [index, candidate] of candidates.entries()) {
        const { glyphs, exact } = mapCluster(cluster.units, candidate.font, candidate.internals);
        if (glyphs.every(glyph => glyph.glyph !== 0)) {
          if (exact) {
            firstExact = index;
            break;
          }
          if (firstFallback === -1) {
            firstFallback = index;
          }
        }
      }
      coverage = firstExact === -1 ? { first: firstFallback, exact: false } : { first: firstExact, exact: true };
      cache.set(key, coverage);
    }
    const last = runs.at(-1);
    const current = last?.font;
    const stay = coverage.first !== -1 && current !== undefined && current > coverage.first ? candidates[current] : undefined;
    let font = coverage.first === -1 ? undefined : coverage.first;
    if (stay !== undefined) {
      const { glyphs, exact } = mapCluster(cluster.units, stay.font, stay.internals);
      if (exact === coverage.exact && glyphs.every(glyph => glyph.glyph !== 0)) {
        font = current;
      }
    }
    append(leading + cluster.text, last, font);
    leading = '';
  }
  if (leading !== '') {
    runs.push({ font: undefined, text: leading });
  }
  return runs.map(run => Object.freeze(run));
};
