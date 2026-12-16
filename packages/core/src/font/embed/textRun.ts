import type { ShowTextOptions } from '../../document/textObject.ts';
import type { OpenTypeInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { MarkPlacement } from './markPlacement.ts';
import type { VerticalSelections } from './verticalText.ts';

import { VerticalTextError } from '../../error/unsupportedFeatureError.ts';
import { MissingGlyphError } from '../../error/validationError.ts';
import { hasVerticalAlternate } from '../../inspect/text/verticalAlternates.ts';
import { hasMarkCodePoints, isUnmappedIgnorable, mapCluster, sourceClusters, textUnits } from '../fontFile/textUnits.ts';

import { markPlacer } from './markPlacement.ts';
import { resolvedScriptTags } from './verticalText.ts';

/** A contiguous run of CIDs under one ActualText span, with the base followed by its attached marks. */
export interface TextSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly marks: ReadonlyArray<MarkPlacement>;
}

export interface EncodedTextUnit {
  readonly glyph: number;
  readonly text: string;
  readonly positioned?: true;
}

interface TextRun {
  readonly units: ReadonlyArray<EncodedTextUnit>;
  readonly spans: ReadonlyArray<TextSpan>;
}

/** The CIDs and placement data for `show`. Records the CIDs only when committed. */
export interface PreparedText {
  readonly codes: Uint8Array;
  readonly spans: ReadonlyArray<TextSpan>;
  readonly commit: () => void;
}

/** What `show` does with a character its font maps to no glyph. */
export type MissingGlyph = NonNullable<ShowTextOptions['missingGlyph']>;

const codePointLabel = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * The units drawn for mapped units, as `missingGlyph` says. With `throw`, an unmapped unit throws MissingGlyphError.
 * With `notdef`, an unmapped default-ignorable character is left out, and any other unmapped character keeps glyph 0 (.notdef), with U+FFFD in place of an unpaired surrogate in its text, as `String.prototype.toWellFormed` replaces it (ECMA-262), so that its ToUnicode text is well-formed UTF-16.
 */
const drawnUnits = <Unit extends { readonly glyph: number; readonly codePoint: number; readonly index: number; readonly text: string }>(
  units: ReadonlyArray<Unit>,
  missingGlyph: MissingGlyph,
): ReadonlyArray<Unit> => {
  if (missingGlyph === 'notdef') {
    return units.flatMap(unit =>
      isUnmappedIgnorable(unit.glyph, unit.codePoint) ? [] : [unit.glyph === 0 ? { ...unit, text: unit.text.toWellFormed() } : unit],
    );
  }
  for (const { glyph, codePoint, index } of units) {
    if (glyph === 0) {
      throw new MissingGlyphError(`the font maps no glyph to ${codePointLabel(codePoint)} at index ${String(index)}`, codePoint, index);
    }
  }
  return units;
};

// The source text of a cluster, which holds an unpaired surrogate only under `missingGlyph: 'notdef'`.
const clusterSource = (units: ReadonlyArray<{ readonly text: string }>): string =>
  units
    .map(unit => unit.text)
    .join('')
    .toWellFormed();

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
 * The glyphs and mark placements `show` records for a string. With `vertical`, the selections of a vertical handle, each glyph is replaced by its vertical form, and a combining mark left attached to its base after composition throws, whatever `placeMarks` says, since marks are positioned for horizontal text.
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
  const scripts = vertical === undefined ? undefined : resolvedScriptTags(text);
  if (!hasMarkCodePoints(text)) {
    const units = drawnUnits(textUnits(text, font), missingGlyph);
    if (vertical === undefined || scripts === undefined) {
      return { units, spans: [] };
    }
    return {
      units: units.map(unit => ({ glyph: unit.glyph === 0 ? 0 : verticalForm(vertical, scripts, unit.glyph, unit.codePoint, unit.index), text: unit.text })),
      spans: [],
    };
  }
  const units: Array<EncodedTextUnit> = [];
  const spans: Array<TextSpan> = [];
  const scale = 1000 / font.unitsPerEm;
  for (const cluster of sourceClusters(text)) {
    const mapping = mapCluster(cluster.units, font, internals);
    const { composed } = mapping;
    const glyphs = drawnUnits(mapping.glyphs, missingGlyph);
    const base = glyphs[0];
    if (base === undefined) {
      continue;
    }
    if (vertical !== undefined && scripts !== undefined) {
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
      continue;
    }
    if (!composed && (!placeMarks || glyphs.every(glyph => !glyph.mark))) {
      units.push(...glyphs);
      continue;
    }
    const source = clusterSource(cluster.units);
    if (glyphs.length === 1) {
      units.push({ glyph: base.glyph, text: source });
      continue;
    }
    const start = units.length;
    const marks: Array<MarkPlacement> = [];
    units.push({ glyph: base.glyph, text: '' });
    let placeMark: ReturnType<typeof markPlacer> | undefined;
    for (const glyph of glyphs) {
      if (placeMarks && glyph.mark) {
        placeMark ??= markPlacer(bounds?.(base.glyph), font.advanceWidth(base.glyph) * scale);
        marks.push(placeMark(bounds?.(glyph.glyph), font.advanceWidth(glyph.glyph) * scale, glyph.codePoint));
        units.push({ glyph: glyph.glyph, text: '', positioned: true });
      }
    }
    for (const glyph of glyphs.slice(1)) {
      if (!placeMarks || !glyph.mark) {
        units.push({ glyph: glyph.glyph, text: '' });
      }
    }
    spans.push({ start, end: units.length, text: source, marks });
  }
  return { units, spans };
};
