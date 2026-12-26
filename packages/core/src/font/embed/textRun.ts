import type { MissingGlyph, TextRun, TextSpan } from '../fontFile/horizontalRun.ts';
import type { OpenTypeInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { VerticalSelections } from './verticalText.ts';

import { VerticalTextError } from '../../error/unsupportedFeatureError.ts';
import { hasVerticalAlternate } from '../../inspect/text/verticalAlternates.ts';
import { codePointLabel, horizontalRun } from '../fontFile/horizontalRun.ts';

import { resolvedScriptTags } from './verticalText.ts';

/** The CIDs and placement data for `show`. Records the CIDs only when committed. */
export interface PreparedText {
  readonly codes: Uint8Array;
  readonly spans: ReadonlyArray<TextSpan>;
  readonly commit: () => void;
}

/**
 * The vertical form of a character's glyph: its vertical alternate under the character's script tag.
 * A font's `vert` feature lists the glyphs to replace in upright vertical text, and the remaining glyphs are drawn unchanged.
 * Without a `vert` feature, a Tu or Tr character with no alternate throws.
 * UAX #50, 3.1, Table 1 gives an upright fallback for Tu and a rotated fallback for Tr.
 * `show` draws the ordinary glyph upright for either character when the font has a `vert` feature and gives it no alternate.
 */
const verticalForm = (
  selections: VerticalSelections,
  scripts: ReturnType<typeof resolvedScriptTags>,
  glyph: number,
  codePoint: number,
  index: number,
): number => {
  const alternate = selections.alternates.get(scripts[index] ?? 'DFLT')?.(glyph) ?? glyph;
  if (alternate === glyph && !selections.hasVert && hasVerticalAlternate(codePoint)) {
    throw new VerticalTextError(
      `the font gives ${codePointLabel(codePoint)} at index ${String(index)} no vertical alternate, so vertical text would show its horizontal form`,
      'vertical-text-form',
      codePoint,
      index,
    );
  }
  return alternate;
};

/**
 * The glyphs and mark placements `show` records for a string: `horizontalRun`'s without `vertical`, and with `vertical`, the selections of a vertical handle, each glyph replaced by its vertical form, a combining mark left attached to its base after composition throwing, whatever `placeMarks` says, since marks are positioned for horizontal text.
 * An unmapped character throws MissingGlyphError with `missingGlyph: 'throw'`, before any vertical form is chosen; with `'notdef'` it is drawn as `horizontalRun` describes, and glyph 0 has no vertical form.
 */
export const textRun = (
  text: string,
  font: OpenTypeFont,
  internals: OpenTypeInternals,
  placeMarks: boolean,
  bounds: TrueTypeGlyphBounds['bounds'] | undefined,
  missingGlyph: MissingGlyph,
  vertical: VerticalSelections | undefined,
): TextRun => {
  if (vertical === undefined) {
    return horizontalRun(text, font, internals, placeMarks, bounds, missingGlyph);
  }
  const scripts = resolvedScriptTags(text);
  // A cluster's remaining mark is refused before any of its glyphs takes a vertical form.
  return horizontalRun(text, font, internals, false, undefined, missingGlyph, glyphs => {
    const mark = glyphs.find(glyph => glyph.mark);
    if (mark !== undefined) {
      throw new VerticalTextError(
        `the combining mark ${codePointLabel(mark.codePoint)} at index ${String(mark.index)} stays attached to its base, and marks are placed only in horizontal text`,
        'vertical-text-mark',
        mark.codePoint,
        mark.index,
      );
    }
    return glyphs.map(glyph => ({
      ...glyph,
      glyph: glyph.glyph === 0 ? 0 : verticalForm(vertical, scripts, glyph.glyph, glyph.codePoint, glyph.index),
    }));
  });
};
