import type { EncodedTextUnit, MissingGlyph, TextRun, TextSpan } from '../fontFile/horizontalRun.ts';
import type { OpenTypeInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { VerticalSelections } from './verticalText.ts';

import { VerticalTextError } from '../../error/unsupportedFeatureError.ts';
import { hasVerticalAlternate } from '../../inspect/text/verticalAlternates.ts';
import { clusterSource, codePointLabel, drawnUnits, horizontalRun } from '../fontFile/horizontalRun.ts';
import { hasMarkCodePoints, mapCluster, sourceClusters, textUnits } from '../fontFile/textUnits.ts';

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
 * An unmapped character throws MissingGlyphError with `missingGlyph: 'throw'`, before any vertical form is chosen; with `'notdef'` it is drawn as `drawnUnits` describes, and glyph 0 has no vertical form.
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
  if (!hasMarkCodePoints(text)) {
    const units = drawnUnits(textUnits(text, font), missingGlyph);
    return {
      units: units.map(unit => ({ glyph: unit.glyph === 0 ? 0 : verticalForm(vertical, scripts, unit.glyph, unit.codePoint, unit.index), text: unit.text })),
      spans: [],
    };
  }
  const units: Array<EncodedTextUnit> = [];
  const spans: Array<TextSpan> = [];
  for (const cluster of sourceClusters(text)) {
    const mapping = mapCluster(cluster.units, font, internals);
    const { composed } = mapping;
    const glyphs = drawnUnits(mapping.glyphs, missingGlyph);
    if (glyphs[0] === undefined) {
      continue;
    }
    const mark = glyphs.find(glyph => glyph.mark);
    if (mark !== undefined) {
      throw new VerticalTextError(
        `the combining mark ${codePointLabel(mark.codePoint)} at index ${String(mark.index)} stays attached to its base, and marks are placed only in horizontal text`,
        'vertical-text-mark',
        mark.codePoint,
        mark.index,
      );
    }
    const forms = glyphs.map(glyph => ({
      ...glyph,
      glyph: glyph.glyph === 0 ? 0 : verticalForm(vertical, scripts, glyph.glyph, glyph.codePoint, glyph.index),
    }));
    if (glyphs.length === 1 && composed) {
      units.push({ glyph: forms[0]?.glyph ?? 0, text: clusterSource(cluster.units) });
    } else if (glyphs.length === 1 || !composed) {
      units.push(...forms);
    } else {
      const start = units.length;
      units.push(...forms.map(form => ({ glyph: form.glyph, text: '' })));
      spans.push({ start, end: units.length, text: clusterSource(cluster.units), marks: [] });
    }
  }
  return { units, spans };
};
