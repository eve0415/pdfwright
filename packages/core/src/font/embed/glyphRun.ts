import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { checkClusterText } from '../fontFile/textUnits.ts';

/** One already-shaped glyph, using the font's original glyph ID and font units, with positive Y upward; advances and offsets must be finite with magnitude at most 2,147,483,647. */
export interface PositionedGlyph {
  /** Original glyph ID, including 0 for .notdef; never a subset ID or CID. */
  readonly glyphId: number;
  /** Horizontal pen advance in font units, independent of the nominal glyph width. */
  readonly xAdvance: number;
  /** Vertical pen advance in font units. */
  readonly yAdvance: number;
  /** Horizontal placement relative to the pen, in font units. */
  readonly xOffset: number;
  /** Vertical placement relative to the pen, in font units. */
  readonly yOffset: number;
}

/** Source text and its glyphs in painting order; keep reordered glyphs in one cluster so ActualText preserves their source order. */
export interface GlyphCluster {
  /** Nonempty, well-formed UTF-16, at most 256 code units; extracted once for the cluster. */
  readonly text: string;
  /** At least one glyph; a multi-glyph cluster uses ActualText instead of per-glyph Unicode mappings. */
  readonly glyphs: ReadonlyArray<PositionedGlyph>;
}

/** A validated cluster with one two-byte CID per glyph. */
export interface EncodedGlyphCluster extends GlyphCluster {
  readonly codes: Uint8Array;
}

/** A glyph's horizontal displacement and the y of its position vector in glyph space (1000 units to the em), before they are written (ISO 32000-1:2008, 9.7.4.3). */
export interface GlyphPositionVector {
  readonly width: number;
  readonly vy: number;
}

/** A prepared run; commit only after its content has also passed validation. */
export interface EncodedGlyphRun {
  readonly clusters: ReadonlyArray<EncodedGlyphCluster>;
  readonly unitsPerEm: number;
  /** For a font in vertical writing mode, the metrics of each glyph's position vector, by original glyph ID. */
  readonly positionVector: ((glyph: number) => GlyphPositionVector) | undefined;
  readonly commit: () => void;
}

const MAX_RUN_GLYPHS = 65_535;
const MAX_RUN_TEXT_BYTES = 1_048_576;
export const MAX_GLYPH_NUMBER = 2_147_483_647;

/** Refuses a run of more than MAX_RUN_GLYPHS glyphs or clusters with ResourceLimitError reason `glyph-run-glyphs`. */
export const checkRunGlyphs = (count: number): void => {
  if (count > MAX_RUN_GLYPHS) {
    throw new ResourceLimitError('glyph-run-glyphs', `a glyph run exceeds ${String(MAX_RUN_GLYPHS)} glyphs`);
  }
};

/** Refuses a run of more than MAX_RUN_TEXT_BYTES bytes of UTF-16 source text with ResourceLimitError reason `glyph-run-text`. */
export const checkRunText = (bytes: number): void => {
  if (bytes > MAX_RUN_TEXT_BYTES) {
    throw new ResourceLimitError('glyph-run-text', `a glyph run exceeds ${String(MAX_RUN_TEXT_BYTES)} bytes of source UTF-16`);
  }
};

/** Whether a value from a caller is an array, its items unknown rather than any. */
export const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

/** Checks a complete run before allocating CID or output buffers; all limits are fixed per call. */
export const validateGlyphRun = (clusters: unknown, glyphCount: number): void => {
  if (!isList(clusters)) {
    throw new InvalidArgumentError('glyph clusters must be an array', 'glyph-cluster');
  }
  checkRunGlyphs(clusters.length);
  let glyphs = 0;
  let textBytes = 0;
  for (const cluster of clusters) {
    if (
      typeof cluster !== 'object' ||
      cluster === null ||
      !('text' in cluster) ||
      !('glyphs' in cluster) ||
      typeof cluster.text !== 'string' ||
      cluster.text.length === 0 ||
      !isList(cluster.glyphs) ||
      cluster.glyphs.length === 0
    ) {
      throw new InvalidArgumentError('a cluster needs source text and at least one glyph', 'glyph-cluster');
    }
    // ISO 32000-1:2008, 9.10.3: a ToUnicode destination is at most 512 bytes of UTF-16BE.
    checkClusterText(cluster.text.length);
    if (!cluster.text.isWellFormed()) {
      throw new InvalidArgumentError('cluster source text must be well-formed UTF-16', 'glyph-source-text');
    }
    glyphs += cluster.glyphs.length;
    textBytes += 2 * cluster.text.length;
    checkRunGlyphs(glyphs);
    checkRunText(textBytes);
    for (const glyph of cluster.glyphs) {
      validatePositionedGlyph(glyph, glyphCount);
    }
  }
};

export function validatePositionedGlyph(glyph: unknown, glyphCount: number): asserts glyph is PositionedGlyph {
  if (typeof glyph !== 'object' || glyph === null || !('glyphId' in glyph)) {
    throw new InvalidArgumentError('positioned glyph requires a glyphId field', 'glyph-id');
  }
  if (typeof glyph.glyphId !== 'number' || !Number.isInteger(glyph.glyphId)) {
    throw new InvalidArgumentError('glyphId must be an integer', 'glyph-id');
  }
  if (glyph.glyphId < 0 || glyph.glyphId >= glyphCount) {
    throw new InvalidArgumentError('glyph ID is outside the font', 'glyph-id');
  }
  if (!('xAdvance' in glyph) || !('yAdvance' in glyph) || !('xOffset' in glyph) || !('yOffset' in glyph)) {
    throw new InvalidArgumentError('glyph positions require both advances and offsets', 'glyph-position');
  }
  for (const value of [glyph.xAdvance, glyph.yAdvance, glyph.xOffset, glyph.yOffset]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_GLYPH_NUMBER) {
      throw new InvalidArgumentError('glyph positions must be finite and within ±2,147,483,647 font units', 'glyph-position');
    }
  }
}
