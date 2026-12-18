import type { ShowTextOptions } from '../../document/textObject.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { MarkPlacement } from './markPlacement.ts';
import type { OpenTypeInternals } from './openTypeInternals.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import { MissingGlyphError } from '../../error/validationError.ts';

import { markPlacer } from './markPlacement.ts';
import { hasMarkCodePoints, isUnmappedIgnorable, mapCluster, sourceClusters, textUnits } from './textUnits.ts';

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

export interface TextRun {
  readonly units: ReadonlyArray<EncodedTextUnit>;
  readonly spans: ReadonlyArray<TextSpan>;
}

/** What `show` does with a character its font maps to no glyph. */
export type MissingGlyph = NonNullable<ShowTextOptions['missingGlyph']>;

export const codePointLabel = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * The units drawn for mapped units, as `missingGlyph` says. With `throw`, an unmapped unit throws MissingGlyphError.
 * With `notdef`, an unmapped default-ignorable character is left out, and any other unmapped character keeps glyph 0 (.notdef), with U+FFFD in place of an unpaired surrogate in its text, as `String.prototype.toWellFormed` replaces it (ECMA-262), so that its ToUnicode text is well-formed UTF-16.
 */
export const drawnUnits = <Unit extends { readonly glyph: number; readonly codePoint: number; readonly index: number; readonly text: string }>(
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
export const clusterSource = (units: ReadonlyArray<{ readonly text: string }>): string =>
  units
    .map(unit => unit.text)
    .join('')
    .toWellFormed();

/**
 * The glyphs and mark placements `show` records for a string with a horizontal handle, which `inkBounds` measures too.
 * An unmapped character throws MissingGlyphError with `missingGlyph: 'throw'`; with `'notdef'` it is drawn as `drawnUnits` describes.
 */
export const horizontalRun = (
  text: string,
  font: OpenTypeFont,
  internals: OpenTypeInternals,
  placeMarks: boolean,
  bounds: TrueTypeGlyphBounds['bounds'] | undefined,
  missingGlyph: MissingGlyph,
): TextRun => {
  if (!hasMarkCodePoints(text)) {
    return { units: drawnUnits(textUnits(text, font), missingGlyph), spans: [] };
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
