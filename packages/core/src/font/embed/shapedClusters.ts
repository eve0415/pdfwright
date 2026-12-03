import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';
import type { GlyphCluster, PositionedGlyph } from './glyphRun.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { MAX_CLUSTER_CODE_UNITS } from '../fontFile/textUnits.ts';
import { MAX_UNITS_PER_EM, MIN_UNITS_PER_EM } from '../trueType/glyphBounds.ts';

import { MAX_GLYPH_NUMBER, MAX_RUN_GLYPHS, MAX_RUN_TEXT_BYTES, validatePositionedGlyph } from './glyphRun.ts';

/** Direction of one positioned run. */
export type ShapingDirection = 'ltr' | 'rtl' | 'ttb' | 'btt';

/** One glyph in the positioned run's painting order, with measurements in the original font's units and positive Y upward. */
export interface ShapedGlyph extends PositionedGlyph {
  /** UTF-16 code unit offset of the first code point in the source cluster. */
  readonly cluster: number;
}

/** Options for grouping one positioned run. */
export interface ShapingOptions {
  /** The inclusive start and exclusive end as UTF-16 offsets into the source text, defaulting to the whole string. */
  readonly range?: { readonly start: number; readonly end: number };
}

interface GlyphGroup {
  readonly start: number;
  readonly glyphs: Array<PositionedGlyph>;
}

const fromEnd = (glyphs: ReadonlyArray<PositionedGlyph>): Array<PositionedGlyph> => {
  let endX = 0;
  let endY = 0;
  for (const glyph of glyphs) {
    endX += glyph.xAdvance;
    endY += glyph.yAdvance;
  }
  let x = 0;
  let y = 0;
  return glyphs.map(glyph => {
    // At each glyph the old pen is at the prefix sum and the new pen is that far back from the group end.
    const xOffset = glyph.xOffset + (2 * x - endX);
    const yOffset = glyph.yOffset + (2 * y - endY);
    if (Math.abs(xOffset) > MAX_GLYPH_NUMBER || Math.abs(yOffset) > MAX_GLYPH_NUMBER) {
      throw new InvalidArgumentError('rebased glyph offsets must be within ±2,147,483,647 font units', 'glyph-position');
    }
    x += glyph.xAdvance;
    y += glyph.yAdvance;
    return { glyphId: glyph.glyphId, xAdvance: 0 - glyph.xAdvance, yAdvance: 0 - glyph.yAdvance, xOffset, yOffset };
  });
};

const array = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

const runRange = (text: string, options: unknown) => {
  if (options === undefined) {
    return { start: 0, end: text.length };
  }
  if (typeof options !== 'object' || options === null) {
    throw new InvalidArgumentError('invalid options for a positioned run', 'glyph-run-range');
  }
  const range = 'range' in options ? options.range : undefined;
  if (range === undefined) {
    return { start: 0, end: text.length };
  }
  if (typeof range !== 'object' || range === null || !('start' in range) || !('end' in range)) {
    throw new InvalidArgumentError('run range requires a start and end', 'glyph-run-range');
  }
  const { start, end } = range;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > text.length
  ) {
    throw new InvalidArgumentError('run range must use ordered integer offsets within the source text', 'glyph-run-range');
  }
  if ((text.codePointAt(start - 1) ?? 0) > 0xff_ff || (text.codePointAt(end - 1) ?? 0) > 0xff_ff) {
    throw new InvalidArgumentError('run range splits a surrogate pair', 'glyph-cluster-boundary');
  }
  return { start, end };
};

export const clustersFromRun = (text: unknown, glyphs: unknown, font: unknown, direction: unknown, options?: unknown): Array<GlyphCluster> => {
  if (direction !== 'ltr' && direction !== 'rtl' && direction !== 'ttb' && direction !== 'btt') {
    throw new InvalidArgumentError('invalid direction for a positioned run', 'glyph-direction');
  }
  // OpenType 1.9.1, head and maxp: unitsPerEm is 16 to 16,384 and numGlyphs is an unsigned 16-bit count including glyph 0.
  if (
    typeof font !== 'object' ||
    font === null ||
    !('unitsPerEm' in font) ||
    typeof font.unitsPerEm !== 'number' ||
    !Number.isInteger(font.unitsPerEm) ||
    font.unitsPerEm < MIN_UNITS_PER_EM ||
    font.unitsPerEm > MAX_UNITS_PER_EM ||
    !('glyphCount' in font) ||
    typeof font.glyphCount !== 'number' ||
    !Number.isInteger(font.glyphCount) ||
    font.glyphCount < 1 ||
    font.glyphCount > 65_535
  ) {
    throw new InvalidArgumentError('invalid font units per em or glyph count', 'glyph-font');
  }
  if (!array(glyphs)) {
    throw new InvalidArgumentError('positioned glyphs must be an array', 'glyph-cluster');
  }
  if (glyphs.length > MAX_RUN_GLYPHS) {
    throw new ResourceLimitError('glyph-run-glyphs', 'a glyph run exceeds 65,535 glyphs');
  }
  if (typeof text !== 'string') {
    throw new InvalidArgumentError('source text must be a string', 'glyph-source-text');
  }
  const { start, end } = runRange(text, options);
  if (2 * (end - start) > MAX_RUN_TEXT_BYTES) {
    throw new ResourceLimitError('glyph-run-text', 'a glyph run exceeds 1 MiB of source UTF-16 bytes');
  }
  if (!text.slice(start, end).isWellFormed()) {
    throw new InvalidArgumentError('source text must be well-formed UTF-16', 'glyph-source-text');
  }

  const backward = direction === 'rtl' || direction === 'btt';
  const groups: Array<GlyphGroup> = [];
  let group: GlyphGroup | undefined;
  for (const glyph of glyphs) {
    validatePositionedGlyph(glyph, font.glyphCount, 'glyph-id-out-of-range');
    const { glyphId, xAdvance, yAdvance, xOffset, yOffset } = glyph;
    const cluster = 'cluster' in glyph ? glyph.cluster : undefined;
    if (typeof cluster !== 'number' || !Number.isInteger(cluster) || cluster < start || cluster >= end) {
      throw new InvalidArgumentError('cluster offset is outside the run range or is not an integer', 'glyph-cluster-index');
    }
    const codeUnit = text.charCodeAt(cluster);
    if (codeUnit >= 0xdc_00 && codeUnit <= 0xdf_ff) {
      throw new InvalidArgumentError('cluster offset splits a surrogate pair', 'glyph-cluster-boundary');
    }
    if (group === undefined || cluster !== group.start) {
      if (group !== undefined && (backward ? cluster > group.start : cluster < group.start)) {
        throw new InvalidArgumentError('cluster offsets are out of order for the run direction', 'glyph-cluster-order');
      }
      group = { start: cluster, glyphs: [] };
      groups.push(group);
    }
    group.glyphs.push({ glyphId, xAdvance, yAdvance, xOffset, yOffset });
  }

  if (backward) {
    groups.reverse();
  }
  if (start !== end && groups[0]?.start !== start) {
    throw new InvalidArgumentError('nonempty run text needs a cluster at the start of its range', 'glyph-cluster-start');
  }
  return groups.map(({ start: clusterStart, glyphs: positioned }, index) => {
    const clusterEnd = groups[index + 1]?.start ?? end;
    // ISO 32000-1:2008, 9.10.3: a ToUnicode destination is at most 512 bytes of UTF-16BE.
    if (clusterEnd - clusterStart > MAX_CLUSTER_CODE_UNITS) {
      throw new ResourceLimitError('glyph-cluster-text', 'a cluster exceeds 256 UTF-16 code units');
    }
    return { text: text.slice(clusterStart, clusterEnd), glyphs: backward ? fromEnd(positioned) : positioned };
  });
};

/**
 * Groups an already-positioned run into source-ordered clusters for `drawGlyphs`, preserving glyph order within each cluster.
 * Cluster offsets index the supplied text and start at a code point within `options.range`, which defaults to the whole string.
 * Offsets increase for `ltr` and `ttb` or decrease for `rtl` and `btt`, with equal offsets allowed and a cluster at the start of the range for nonempty run text.
 * Positions stay in the supplied font's units. For a backward run, put the drawing matrix at the input run's final pen, where the returned advances begin.
 * Each run accepts at most 65,535 glyphs and 1 MiB of UTF-16 source text, with at most 256 UTF-16 code units per cluster.
 */
export const glyphClustersFromShaping: (
  text: string,
  glyphs: ReadonlyArray<ShapedGlyph>,
  font: Pick<TrueTypeFont, 'unitsPerEm' | 'glyphCount'>,
  direction: ShapingDirection,
  options?: ShapingOptions,
) => Array<GlyphCluster> = clustersFromRun;
