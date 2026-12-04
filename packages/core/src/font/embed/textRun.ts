import type { OpenTypeInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { MarkPlacement } from './markPlacement.ts';

import { cffGlyphBoxes } from '../cff/charstring.ts';
import { hasMarkCodePoints, mapCluster, sourceClusters, textUnits } from '../fontFile/textUnits.ts';
import { glyphBoxes } from '../trueType/glyphBounds.ts';

import { markPlacer } from './markPlacement.ts';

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

// The ink bounds of a font's glyphs: TrueType's from their `glyf` headers, CFF's from their charstrings.
const boundsOf = (font: OpenTypeFont, internals: OpenTypeInternals): TrueTypeGlyphBounds['bounds'] | undefined => {
  if (internals.outlines === 'cff') {
    const table = internals.tables.get('CFF ');
    return table === undefined ? undefined : cffGlyphBoxes(table, internals.cff, font.unitsPerEm);
  }
  const loca = internals.tables.get('loca');
  const glyf = internals.tables.get('glyf');
  return loca === undefined || glyf === undefined ? undefined : glyphBoxes(loca, glyf, internals.longOffsets, font.glyphCount, font.unitsPerEm);
};

export const textRun = (
  text: string,
  font: OpenTypeFont,
  internals: OpenTypeInternals,
  placeMarks: boolean,
  missing: (codePoint: number, index: number) => never,
): TextRun => {
  if (!hasMarkCodePoints(text)) {
    const units = textUnits(text, font);
    for (const unit of units) {
      if (unit.glyph === 0) {
        missing(unit.codePoint, unit.index);
      }
    }
    return { units, spans: [] };
  }
  const units: Array<EncodedTextUnit> = [];
  const spans: Array<TextSpan> = [];
  const scale = 1000 / font.unitsPerEm;
  let bounds: TrueTypeGlyphBounds['bounds'] | 'none' | undefined;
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
        bounds ??= boundsOf(font, internals) ?? 'none';
        const boxOf = bounds === 'none' ? undefined : bounds;
        placeMark ??= markPlacer(boxOf?.(base.glyph), font.advanceWidth(base.glyph) * scale);
        marks.push(placeMark(boxOf?.(glyph.glyph), font.advanceWidth(glyph.glyph) * scale, glyph.codePoint));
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
