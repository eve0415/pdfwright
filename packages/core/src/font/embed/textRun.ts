import type { OpenTypeInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { MarkPlacement } from './markPlacement.ts';
import type { VerticalSelections } from './verticalText.ts';

import { VerticalTextError } from '../../error/unsupportedFeatureError.ts';
import { transformedOrientation } from '../../inspect/text/verticalAlternates.ts';
import { hasMarkCodePoints, mapCluster, sourceClusters, textUnits } from '../fontFile/textUnits.ts';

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

const codePointLabel = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * The vertical form of a character's glyph: its vertical alternate under the character's script tag.
 * UAX #50, 3.1, Table 1: a Tu character can fall back to "the code chart glyph upright", so one the font gives no alternate is drawn with its ordinary glyph when the font has a `vert` feature; a Tr character falls back to "the code chart glyph rotated 90 degrees clockwise", which nothing here draws, so one without an alternate throws, as a Tu character does in a font with no `vert` feature at all, whose ordinary glyphs were not designed for vertical text.
 * Characters whose Vertical_Orientation is R are drawn upright like the rest: nothing rotates a glyph.
 */
const verticalForm = (
  selections: VerticalSelections,
  scripts: ReturnType<typeof resolvedScriptTags>,
  glyph: number,
  codePoint: number,
  index: number,
): number => {
  const alternate = selections.alternates.get(scripts[index] ?? 'DFLT')?.(glyph) ?? glyph;
  const orientation = alternate === glyph ? transformedOrientation(codePoint) : undefined;
  if (orientation === 'Tr' || (orientation === 'Tu' && !selections.hasVert)) {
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
 */
export const textRun = (
  text: string,
  font: OpenTypeFont,
  internals: OpenTypeInternals,
  placeMarks: boolean,
  bounds: TrueTypeGlyphBounds['bounds'] | undefined,
  missing: (codePoint: number, index: number) => never,
  vertical: VerticalSelections | undefined,
): TextRun => {
  const scripts = vertical === undefined ? undefined : resolvedScriptTags(text);
  if (!hasMarkCodePoints(text)) {
    const units = textUnits(text, font);
    for (const unit of units) {
      if (unit.glyph === 0) {
        missing(unit.codePoint, unit.index);
      }
    }
    if (vertical === undefined || scripts === undefined) {
      return { units, spans: [] };
    }
    return { units: units.map(unit => ({ glyph: verticalForm(vertical, scripts, unit.glyph, unit.codePoint, unit.index), text: unit.text })), spans: [] };
  }
  const units: Array<EncodedTextUnit> = [];
  const spans: Array<TextSpan> = [];
  const scale = 1000 / font.unitsPerEm;
  for (const cluster of sourceClusters(text)) {
    const { glyphs, composed } = mapCluster(cluster.units, font, internals);
    const base = glyphs[0];
    if (base === undefined) {
      continue;
    }
    for (const glyph of glyphs) {
      if (glyph.glyph === 0) {
        missing(glyph.codePoint, glyph.index);
      }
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
      const forms = glyphs.map(glyph => ({ ...glyph, glyph: verticalForm(vertical, scripts, glyph.glyph, glyph.codePoint, glyph.index) }));
      if (glyphs.length === 1 && composed) {
        units.push({ glyph: forms[0]?.glyph ?? 0, text: cluster.units.map(unit => unit.text).join('') });
      } else if (glyphs.length === 1 || !composed) {
        units.push(...forms);
      } else {
        const start = units.length;
        units.push(...forms.map(form => ({ glyph: form.glyph, text: '' })));
        spans.push({ start, end: units.length, text: cluster.units.map(unit => unit.text).join(''), marks: [] });
      }
      continue;
    }
    if (!composed && (!placeMarks || glyphs.every(glyph => !glyph.mark))) {
      units.push(...glyphs);
      continue;
    }
    const source = cluster.units.map(unit => unit.text).join('');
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
