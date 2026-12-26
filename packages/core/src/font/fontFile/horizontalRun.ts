import type { ShowTextOptions } from '../../document/textObject.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { MarkPlacement } from './markPlacement.ts';
import type { OpenTypeInternals } from './openTypeInternals.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';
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

/** The `missingGlyph` option of `show` and `textGlyphs`, `throw` when it is undefined. Any other value throws InvalidArgumentError with reason `text-missing-glyph`. */
export const missingGlyphMode = (value: unknown): MissingGlyph => {
  if (value === undefined || value === 'throw') {
    return 'throw';
  }
  if (value === 'notdef') {
    return 'notdef';
  }
  throw new InvalidArgumentError(`missingGlyph ${shownValue(value)} is neither 'throw' nor 'notdef'`, 'text-missing-glyph');
};

export const codePointLabel = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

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

/** Gives the glyphs to lay out for those drawn for a cluster, or for a whole text with no mark, which is where a vertical handle chooses vertical forms. */
export type ClusterForm = <Unit extends { readonly glyph: number; readonly codePoint: number; readonly index: number; readonly mark?: boolean }>(
  glyphs: ReadonlyArray<Unit>,
) => ReadonlyArray<Unit>;

const unchanged: ClusterForm = glyphs => glyphs;

/**
 * The glyphs and mark placements `show` records for a string, laid out as a horizontal handle's, from the glyphs `form` gives.
 * A span's marks are its units after the first, in order, one for each placement.
 * An unmapped character throws MissingGlyphError with `missingGlyph: 'throw'`; with `'notdef'` it is drawn as `drawnUnits` describes.
 */
export const horizontalRun = (
  text: string,
  font: OpenTypeFont,
  internals: OpenTypeInternals,
  placeMarks: boolean,
  bounds: TrueTypeGlyphBounds['bounds'] | undefined,
  missingGlyph: MissingGlyph,
  form: ClusterForm = unchanged,
): TextRun => {
  if (!hasMarkCodePoints(text)) {
    return { units: form(drawnUnits(textUnits(text, font), missingGlyph)), spans: [] };
  }
  const units: Array<EncodedTextUnit> = [];
  const spans: Array<TextSpan> = [];
  const scale = 1000 / font.unitsPerEm;
  for (const cluster of sourceClusters(text)) {
    const mapping = mapCluster(cluster.units, font, internals);
    const { composed } = mapping;
    const glyphs = form(drawnUnits(mapping.glyphs, missingGlyph));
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

/** A glyph `show` draws: its ID, the pen position in font units where its base starts, which is its own for a glyph that is not a placed mark, and a placed mark's offset from there. */
export interface DrawnGlyph {
  readonly glyph: number;
  readonly pen: number;
  readonly mark: MarkPlacement | undefined;
}

/**
 * The glyphs `show` draws for a string with a horizontal handle, which `inkBounds` and `textGlyphs` read, in the order `show` draws them (`showCommands` in document/textObject.ts): a base's placed marks before the base, each from the base's origin, and then the base and the rest of its cluster.
 * The pen starts at 0 and moves by each glyph's advance width, except a placed mark's, as `textWidth` measures it with character spacing 0.
 */
export const drawnGlyphs = (
  text: string,
  font: OpenTypeFont,
  internals: OpenTypeInternals,
  placeMarks: boolean,
  bounds: TrueTypeGlyphBounds['bounds'] | undefined,
  missingGlyph: MissingGlyph,
): ReadonlyArray<DrawnGlyph> => {
  const run = horizontalRun(text, font, internals, placeMarks, bounds, missingGlyph);
  const glyphs: Array<DrawnGlyph> = [];
  let pen = 0;
  const draw = (units: ReadonlyArray<EncodedTextUnit>): void => {
    for (const { glyph } of units) {
      glyphs.push({ glyph, pen, mark: undefined });
      pen += font.advanceWidth(glyph);
    }
  };
  let next = 0;
  for (const span of run.spans) {
    draw(run.units.slice(next, span.start));
    const marksEnd = span.start + 1 + span.marks.length;
    // ISO 32000-1:2008, 9.4.3–9.4.4: TJ moves each mark from its base's origin and back, and Ts raises or lowers it, so a mark leaves the pen where it found it.
    for (const [index, { glyph }] of run.units.slice(span.start + 1, marksEnd).entries()) {
      glyphs.push({ glyph, pen, mark: span.marks[index] });
    }
    draw(run.units.slice(span.start, span.start + 1));
    draw(run.units.slice(marksEnd, span.end));
    next = span.end;
  }
  draw(run.units.slice(next));
  return glyphs;
};
