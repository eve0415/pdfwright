import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { baseGlyph, hasMarkCodePoints, mapCluster, sourceClusters } from '../fontFile/textUnits.ts';
import { trueTypeInternalsOf } from '../fontFile/trueTypeInternals.ts';

/** A run of text and the index in the fonts given of the font that shows it, or undefined when no font maps it. */
export interface FontRun {
  readonly font: number | undefined;
  readonly text: string;
}

interface Coverage {
  readonly exact: Set<number>;
  readonly fallback: Set<number>;
}

/**
 * Splits text into runs that keep each base and its following marks in one font, with the same canonical composition and variation sequences as `show`.
 * A cluster stays in the preceding font if that font covers it, or takes the first font that does. A font that covers every explicit variation sequence takes precedence over one that falls back to a base glyph.
 * If no font covers a cluster, its run has an undefined font. Unattached variation selectors stay in the surrounding run so the run texts join back to the input.
 * Reads no GSUB, GPOS or GDEF and applies no kerning or ligatures. Use `drawGlyphs` for fully shaped text.
 * Throws InvalidArgumentError for a font `parseTrueTypeFont` did not return, or ResourceLimitError with reason glyph-cluster-text for a combining cluster over 256 UTF-16 code units.
 */
export const splitByFont = (text: string, fonts: ReadonlyArray<TrueTypeFont>): ReadonlyArray<FontRun> => {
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
    const cache = new Map<string, Set<number>>();
    for (const character of text) {
      let covered = cache.get(character);
      if (covered === undefined) {
        const codePoint = character.codePointAt(0) ?? 0;
        covered = new Set();
        for (const [index, candidate] of candidates.entries()) {
          if (baseGlyph(candidate.font, codePoint) !== 0) {
            covered.add(index);
          }
        }
        cache.set(character, covered);
      }
      const last = runs.at(-1);
      const current = last?.font;
      const font = current !== undefined && covered.has(current) ? current : covered.values().next().value;
      append(character, last, font);
    }
    return runs.map(run => Object.freeze(run));
  }
  const cache = new Map<string, Coverage>();
  let leading = '';
  for (const cluster of sourceClusters(text)) {
    if (cluster.units.length === 0) {
      leading = cluster.text;
      continue;
    }
    const key = cluster.units.map(unit => unit.text).join('');
    let coverage = cache.get(key);
    if (coverage === undefined) {
      coverage = { exact: new Set(), fallback: new Set() };
      for (const [index, candidate] of candidates.entries()) {
        const { glyphs, exact } = mapCluster(cluster.units, candidate.font, candidate.internals);
        if (glyphs.every(glyph => glyph.glyph !== 0)) {
          (exact ? coverage.exact : coverage.fallback).add(index);
        }
      }
      cache.set(key, coverage);
    }
    const preferred = coverage.exact.size > 0 ? coverage.exact : coverage.fallback;
    const last = runs.at(-1);
    const current = last?.font;
    const font = current !== undefined && preferred.has(current) ? current : preferred.values().next().value;
    append(leading + cluster.text, last, font);
    leading = '';
  }
  if (leading !== '') {
    runs.push({ font: undefined, text: leading });
  }
  return runs.map(run => Object.freeze(run));
};
