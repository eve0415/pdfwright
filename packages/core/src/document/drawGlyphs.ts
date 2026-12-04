import type { EncodedGlyphRun } from '../font/embed/glyphRun.ts';
import type { Length } from '../length/length.ts';
import type { ContentNumber, PaintOptions } from './contentBuilder.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { add, multiply, pt } from '../length/length.ts';
import { MAX_INTEGER } from '../number/formatNumber.ts';

/** Placement and paint settings for `TextBuilder.drawGlyphs`. */
export interface DrawGlyphsOptions extends PaintOptions {
  /** Positive font size in text-space units, at most 2,147,483,647. */
  readonly size: ContentNumber;
  /** Starting text matrix; defaults to identity, independently of previous text positioning. Put scaling, rotation and translation here; each component must be finite with magnitude at most 2,147,483,647. */
  readonly matrix?: readonly [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber];
}

interface GlyphCommands {
  readonly size: string;
  readonly content: string;
}

const object = (value: unknown): boolean => typeof value === 'object' && value !== null;
const matrixArray = (value: unknown): boolean => Array.isArray(value) && value.length === 6;

const invalidPosition = (): InvalidArgumentError =>
  new InvalidArgumentError('glyph placement must be finite and within ±2,147,483,647 text-space units', 'glyph-position');

// ISO 32000-1:2008, 7.9.2.2 and 14.9.4: ActualText is a text string, with a BOM for UTF-16BE.
export const actualTextStart = (text: string): string => {
  let hex = 'FEFF';
  for (let index = 0; index < text.length; index++) {
    hex += text.charCodeAt(index).toString(16).toUpperCase().padStart(4, '0');
  }
  return `/Span << /ActualText <${hex}> >> BDC\n`;
};

/** Formats the whole run before committing CIDs or content, with one absolute matrix per glyph to avoid accumulated rounding. */
export const glyphCommands = (run: EncodedGlyphRun, options: DrawGlyphsOptions, number: (value: ContentNumber) => string): GlyphCommands => {
  const operand = (value: ContentNumber): string => {
    try {
      if (
        typeof value === 'number'
          ? !Number.isFinite(value) || Math.abs(value) > MAX_INTEGER
          : value.numerator > BigInt(MAX_INTEGER) * value.denominator || value.numerator < -BigInt(MAX_INTEGER) * value.denominator
      ) {
        throw invalidPosition();
      }
      const written = number(value);
      if (!Number.isFinite(Number(written)) || Math.abs(Number(written)) > MAX_INTEGER) {
        throw invalidPosition();
      }
      return written;
    } catch {
      throw invalidPosition();
    }
  };
  if (!object(options)) {
    throw invalidPosition();
  }
  const size = operand(options.size);
  if (Number(size) <= 0) {
    throw invalidPosition();
  }
  const matrix = options.matrix === undefined ? [1, 0, 0, 1, 0, 0] : options.matrix;
  if (!matrixArray(matrix)) {
    throw invalidPosition();
  }
  const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = [...matrix].map(value => Number(operand(value)));
  const scale = (value: Length): Length => {
    const product = multiply(value, Number(size));
    return { numerator: product.numerator, denominator: product.denominator * BigInt(run.unitsPerEm) };
  };
  // Glyph space has 1000 units to the em (9.2.4).
  const glyphSpace = (value: Length): Length => {
    const product = multiply(value, Number(size));
    return { numerator: product.numerator, denominator: product.denominator * 1000n };
  };
  // ISO 32000-1:2008, 9.7.4.3: in writing mode 1 a reader places a glyph's horizontal origin at the current point less its position vector v, so the vector, as the CIDFont writes it, is added back and a caller's position is the horizontal origin in either mode. vx is half the written width (DW2's default), and vy the written origin.
  const vector = (glyph: number | undefined): readonly [Length, Length] => {
    if (glyph === undefined || run.positionVector === undefined) {
      return [pt(0), pt(0)];
    }
    const { width, vy } = run.positionVector(glyph);
    const vx = multiply(pt(Number(number(width))), 0.5);
    const y = pt(Number(number(vy)));
    return [glyphSpace(add(multiply(vx, a), multiply(y, c))), glyphSpace(add(multiply(vx, b), multiply(y, d)))];
  };
  const at = (x: Length, y: Length, glyph?: number): string => {
    const [vx, vy] = vector(glyph);
    const tx = add(add(pt(e), scale(add(multiply(x, a), multiply(y, c)))), vx);
    const ty = add(add(pt(f), scale(add(multiply(x, b), multiply(y, d)))), vy);
    // ISO 32000-1:2008, 9.4.2: Tm sets both text matrices; 9.4.4 applies the text rendering matrix to the glyph.
    return `${[a, b, c, d, tx, ty].map(operand).join(' ')} Tm\n`;
  };
  let x = pt(0);
  let y = pt(0);
  const commands: Array<string> = [];
  for (const cluster of run.clusters) {
    const actual = cluster.glyphs.length > 1;
    if (actual) {
      commands.push(actualTextStart(cluster.text));
    }
    for (const [index, glyph] of cluster.glyphs.entries()) {
      commands.push(at(add(x, pt(glyph.xOffset)), add(y, pt(glyph.yOffset)), glyph.glyphId));
      const cid = (cluster.codes[2 * index] ?? 0) * 256 + (cluster.codes[2 * index + 1] ?? 0);
      commands.push(`<${cid.toString(16).toUpperCase().padStart(4, '0')}> Tj\n`);
      x = add(x, pt(glyph.xAdvance));
      y = add(y, pt(glyph.yAdvance));
    }
    if (actual) {
      commands.push('EMC\n');
    }
  }
  // The final pen and line origin are the sum of advances, with no position vector added; glyph offsets never move the pen.
  commands.push(at(x, y));
  return { size, content: commands.join('') };
};
