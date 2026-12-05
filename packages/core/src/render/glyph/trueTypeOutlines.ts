import type { ParseReason } from '../../error/parseError.ts';
import type { GlyphPath } from './glyphPath.ts';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { MAX_UNITS_PER_EM, MIN_UNITS_PER_EM } from '../../font/trueType/glyphBounds.ts';
import { sfntReader } from '../../font/trueType/sfnt.ts';

import { GlyphPathBuilder, MAX_OUTLINE_CONTOURS, MAX_OUTLINE_POINTS } from './glyphPath.ts';

// The outlines of a TrueType program's glyf glyphs (the OpenType specification's head, maxp, hhea, hmtx, loca and glyf chapters), in font units, unhinted. Every offset a ParseError reports is in the table it names.

/** The most levels of composite glyphs nested below one glyph: 16. */
export const MAX_COMPONENT_DEPTH = 16;

/** The most component records one glyph's outline places, those of nested composites included: 4,096. */
export const MAX_OUTLINE_COMPONENTS = 4096;

// Simple glyph flags.
const ON_CURVE = 0x01;
const X_SHORT = 0x02;
const Y_SHORT = 0x04;
const REPEAT = 0x08;
const X_SAME_OR_POSITIVE = 0x10;
const Y_SAME_OR_POSITIVE = 0x20;

// Composite glyph flags.
const ARGS_ARE_WORDS = 0x00_01;
const ARGS_ARE_XY_VALUES = 0x00_02;
const HAVE_SCALE = 0x00_08;
const MORE_COMPONENTS = 0x00_20;
const HAVE_XY_SCALE = 0x00_40;
const HAVE_TWO_BY_TWO = 0x00_80;
const SCALED_COMPONENT_OFFSET = 0x08_00;
const UNSCALED_COMPONENT_OFFSET = 0x10_00;

/** A glyph's points as the glyf table stores them: coordinates, whether each lies on the curve, and the index of each contour's last point. */
interface RawGlyph {
  readonly xs: Array<number>;
  readonly ys: Array<number>;
  readonly on: Array<boolean>;
  readonly ends: Array<number>;
}

/** A TrueType glyph's outline in font units and its advance width from hmtx, undefined when the program has no hhea or hmtx table. */
export interface TrueTypeGlyph {
  readonly path: GlyphPath;
  readonly advance: number | undefined;
}

/** The glyf outlines of a TrueType program. */
export interface TrueTypeOutlines {
  readonly unitsPerEm: number;
  readonly glyphCount: number;
  /**
   * The outline of a glyph from 0 to glyphCount − 1; an empty path for a glyph whose loca entry has no data.
   * Damaged glyph data throws ParseError with reason `font-truncated` or `font-invalid`; an outline past MAX_OUTLINE_POINTS points, MAX_OUTLINE_CONTOURS contours, MAX_OUTLINE_COMPONENTS component records or MAX_COMPONENT_DEPTH levels throws ResourceLimitError with reason `glyph-outline-points`, `glyph-outline-contours`, `glyph-outline-components` or `glyph-outline-depth`.
   */
  readonly outline: (glyph: number) => TrueTypeGlyph;
}

const signed16 = (value: number): number => (value >= 0x80_00 ? value - 0x1_00_00 : value);

const fail = (message: string, offset: number, reason: ParseReason = 'font-invalid'): ParseError => new ParseError(message, offset, reason);

/**
 * Reads the tables a TrueType program's outlines need through `table`, which gives the bytes of a table by its tag: head (unitsPerEm and indexToLocFormat), maxp (numGlyphs), loca, glyf, and hhea with hmtx for advances when both are present.
 * Each glyph is read when asked for, so the work is the bytes of the glyphs read; a missing head, maxp, loca or glyf table throws ParseError with reason `font-missing-head`, `font-missing-maxp`, `font-missing-loca` or `font-missing-glyf`, and a unitsPerEm outside 16 to 16,384, a loca table shorter than numGlyphs + 1 offsets or an indexToLocFormat other than 0 or 1 throws ParseError.
 */
export const readTrueTypeOutlines = (table: (tag: string) => Uint8Array | undefined): TrueTypeOutlines => {
  const head = table('head');
  const maxp = table('maxp');
  const loca = table('loca');
  const glyf = table('glyf');
  if (head === undefined) {
    throw fail('the program has no head table', 0, 'font-missing-head');
  }
  if (maxp === undefined) {
    throw fail('the program has no maxp table', 0, 'font-missing-maxp');
  }
  if (loca === undefined) {
    throw fail('the program has no loca table', 0, 'font-missing-loca');
  }
  if (glyf === undefined) {
    throw fail('the program has no glyf table', 0, 'font-missing-glyf');
  }
  const unitsPerEm = sfntReader(head).u16(18);
  if (unitsPerEm < MIN_UNITS_PER_EM || unitsPerEm > MAX_UNITS_PER_EM) {
    throw fail(`unitsPerEm ${String(unitsPerEm)} is not from 16 to 16384`, 18);
  }
  const locaFormat = sfntReader(head).u16(50);
  if (locaFormat !== 0 && locaFormat !== 1) {
    throw fail(`indexToLocFormat ${String(locaFormat)} is neither 0 nor 1`, 50);
  }
  const glyphCount = sfntReader(maxp).u16(4);
  const width = locaFormat === 1 ? 4 : 2;
  if ((glyphCount + 1) * width > loca.length) {
    throw fail(`the loca table holds fewer than ${String(glyphCount + 1)} offsets`, loca.length, 'font-truncated');
  }
  const locations = sfntReader(loca);
  const data = sfntReader(glyf);
  const location = (glyph: number): number => (width === 4 ? locations.u32(4 * glyph) : 2 * locations.u16(2 * glyph));
  const hhea = table('hhea');
  const hmtx = table('hmtx');
  const longMetrics = hhea === undefined || hhea.length < 36 ? 0 : sfntReader(hhea).u16(34);
  const metrics = hmtx === undefined ? undefined : sfntReader(hmtx);

  // The advance of a glyph from its longHorMetric, or the last one's past numberOfHMetrics; undefined where the table does not hold it.
  const advanceOf = (glyph: number): number | undefined => {
    if (metrics === undefined || longMetrics === 0 || hmtx === undefined) {
      return undefined;
    }
    const at = 4 * Math.min(glyph, longMetrics - 1);
    return at + 2 <= hmtx.length ? metrics.u16(at) : undefined;
  };

  // A simple glyph's points (the glyf chapter's simple glyph description), read inside its entry from `start` to `end`.
  const simple = (contours: number, start: number, end: number): RawGlyph => {
    if (contours > MAX_OUTLINE_CONTOURS) {
      throw new ResourceLimitError('glyph-outline-contours', `a glyph outline holds more than ${String(MAX_OUTLINE_CONTOURS)} contours`);
    }
    const endsAt = start + 10;
    if (endsAt + 2 * contours + 2 > end) {
      throw fail('the contour ends of a glyph run past its glyf entry', endsAt, 'font-truncated');
    }
    const ends: Array<number> = [];
    for (let contour = 0; contour < contours; contour++) {
      const last = data.u16(endsAt + 2 * contour);
      if (contour > 0 && last <= (ends.at(-1) ?? 0)) {
        throw fail('the contour ends of a glyph do not increase', endsAt + 2 * contour);
      }
      ends.push(last);
    }
    const count = contours === 0 ? 0 : (ends.at(-1) ?? 0) + 1;
    if (count > MAX_OUTLINE_POINTS) {
      throw new ResourceLimitError('glyph-outline-points', `a glyph outline holds more than ${String(MAX_OUTLINE_POINTS)} points`);
    }
    const instructions = data.u16(endsAt + 2 * contours);
    let at = endsAt + 2 * contours + 2 + instructions;
    const flags = new Uint8Array(count);
    for (let point = 0; point < count;) {
      if (at >= end) {
        throw fail('the point flags of a glyph run past its glyf entry', at, 'font-truncated');
      }
      const flag = data.u8(at++);
      flags[point++] = flag;
      if ((flag & REPEAT) !== 0) {
        if (at >= end) {
          throw fail('the point flags of a glyph run past its glyf entry', at, 'font-truncated');
        }
        const repeats = data.u8(at++);
        if (point + repeats > count) {
          throw fail('a repeated point flag runs past the last point of a glyph', at - 1);
        }
        flags.fill(flag, point, point + repeats);
        point += repeats;
      }
    }
    // The x coordinates, then the y coordinates, each a delta from the point before: a byte whose sign the same-or-positive flag gives, nothing when that flag says the value repeats, or an int16.
    const coordinates = (short: number, same: number): Array<number> => {
      const values: Array<number> = [];
      let value = 0;
      for (const flag of flags) {
        if ((flag & short) !== 0) {
          if (at + 1 > end) {
            throw fail('the coordinates of a glyph run past its glyf entry', at, 'font-truncated');
          }
          const delta = data.u8(at++);
          value += (flag & same) === 0 ? -delta : delta;
        } else if ((flag & same) === 0) {
          if (at + 2 > end) {
            throw fail('the coordinates of a glyph run past its glyf entry', at, 'font-truncated');
          }
          value += signed16(data.u16(at));
          at += 2;
        }
        values.push(value);
      }
      return values;
    };
    const xs = coordinates(X_SHORT, X_SAME_OR_POSITIVE);
    const ys = coordinates(Y_SHORT, Y_SAME_OR_POSITIVE);
    return { xs, ys, on: Array.from(flags, flag => (flag & ON_CURVE) !== 0), ends };
  };

  // The points of a glyph, its components placed and transformed (the glyf chapter's composite glyph description), with `placed` counting the component records of the whole outline.
  const assemble = (glyph: number, path: ReadonlyArray<number>, placed: { count: number }): RawGlyph => {
    const start = location(glyph);
    const end = location(glyph + 1);
    if (end === start) {
      return { xs: [], ys: [], on: [], ends: [] };
    }
    if (end < start || end > glyf.length) {
      throw fail(`the glyf entry of glyph ${String(glyph)} does not lie inside the glyf table`, start, 'font-truncated');
    }
    if (start + 10 > end) {
      throw fail(`the glyf entry of glyph ${String(glyph)} is shorter than its header`, start, 'font-truncated');
    }
    const contours = signed16(data.u16(start));
    if (contours >= 0) {
      return simple(contours, start, end);
    }
    if (path.length > MAX_COMPONENT_DEPTH) {
      throw new ResourceLimitError('glyph-outline-depth', `composite glyphs are nested more than ${String(MAX_COMPONENT_DEPTH)} deep`);
    }
    const result: RawGlyph = { xs: [], ys: [], on: [], ends: [] };
    let at = start + 10;
    for (let more = true; more;) {
      if (at + 4 > end) {
        throw fail('a component record runs past its glyf entry', at, 'font-truncated');
      }
      const flags = data.u16(at);
      const component = data.u16(at + 2);
      at += 4;
      placed.count++;
      if (placed.count > MAX_OUTLINE_COMPONENTS) {
        throw new ResourceLimitError('glyph-outline-components', `a glyph outline places more than ${String(MAX_OUTLINE_COMPONENTS)} components`);
      }
      if (component >= glyphCount) {
        throw fail(`a component names glyph ${String(component)} of ${String(glyphCount)}`, at - 2);
      }
      if (component === glyph || path.includes(component)) {
        throw fail(`glyph ${String(component)} is a component of itself`, at - 2);
      }
      const words = (flags & ARGS_ARE_WORDS) !== 0;
      const xy = (flags & ARGS_ARE_XY_VALUES) !== 0;
      const transformBytes = (flags & HAVE_SCALE) !== 0 ? 2 : (flags & HAVE_XY_SCALE) !== 0 ? 4 : (flags & HAVE_TWO_BY_TWO) !== 0 ? 8 : 0;
      if (at + (words ? 4 : 2) + transformBytes > end) {
        throw fail('a component record runs past its glyf entry', at, 'font-truncated');
      }
      // Offsets are signed and point numbers unsigned, as words or bytes.
      const argument = (offset: number): number => {
        if (words) {
          const value = data.u16(offset);
          return xy ? signed16(value) : value;
        }
        const value = data.u8(offset);
        return xy && value >= 0x80 ? value - 0x1_00 : value;
      };
      const first = argument(at);
      const second = argument(at + (words ? 2 : 1));
      at += words ? 4 : 2;
      // F2DOT14 values: a scale, x and y scales, or the 2 × 2 matrix in the order xscale, scale01, scale10, yscale, which maps x′ = xscale·x + scale10·y and y′ = scale01·x + yscale·y.
      const f2dot14 = (offset: number): number => signed16(data.u16(offset)) / 16_384;
      let [a, b, c, d] = [1, 0, 0, 1];
      if ((flags & HAVE_SCALE) !== 0) {
        a = f2dot14(at);
        d = a;
      } else if ((flags & HAVE_XY_SCALE) !== 0) {
        a = f2dot14(at);
        d = f2dot14(at + 2);
      } else if ((flags & HAVE_TWO_BY_TWO) !== 0) {
        [a, b, c, d] = [f2dot14(at), f2dot14(at + 2), f2dot14(at + 4), f2dot14(at + 6)];
      }
      at += transformBytes;
      const child = assemble(component, [...path, glyph], placed);
      const base = result.xs.length;
      if (base + child.xs.length > MAX_OUTLINE_POINTS) {
        throw new ResourceLimitError('glyph-outline-points', `a glyph outline holds more than ${String(MAX_OUTLINE_POINTS)} points`);
      }
      if (result.ends.length + child.ends.length > MAX_OUTLINE_CONTOURS) {
        throw new ResourceLimitError('glyph-outline-contours', `a glyph outline holds more than ${String(MAX_OUTLINE_CONTOURS)} contours`);
      }
      const xs = child.xs.map((x, index) => a * x + c * (child.ys[index] ?? 0));
      const ys = child.ys.map((y, index) => b * (child.xs[index] ?? 0) + d * y);
      let dx: number;
      let dy: number;
      if (xy) {
        [dx, dy] = [first, second];
        // SCALED_COMPONENT_OFFSET scales the offset by the lengths of the matrix's columns, as FreeType does; without it, or with UNSCALED_COMPONENT_OFFSET, the offset is used as it is.
        if ((flags & SCALED_COMPONENT_OFFSET) !== 0 && (flags & UNSCALED_COMPONENT_OFFSET) === 0) {
          dx *= Math.sqrt(a * a + c * c);
          dy *= Math.sqrt(b * b + d * d);
        }
      } else {
        // Point matching: the component moves so that its point `second` lands on point `first` of the glyph assembled so far.
        const parentX = result.xs[first];
        const parentY = result.ys[first];
        const childX = xs[second];
        const childY = ys[second];
        if (parentX === undefined || parentY === undefined || childX === undefined || childY === undefined) {
          throw fail(
            `a component matches point ${String(first)} to point ${String(second)}, which the glyphs do not have`,
            at - transformBytes - (words ? 4 : 2),
          );
        }
        [dx, dy] = [parentX - childX, parentY - childY];
      }
      for (const [index, x] of xs.entries()) {
        result.xs.push(x + dx);
        result.ys.push((ys[index] ?? 0) + dy);
        result.on.push(child.on[index] ?? true);
      }
      for (const last of child.ends) {
        result.ends.push(last + base);
      }
      more = (flags & MORE_COMPONENTS) !== 0;
    }
    return result;
  };

  return {
    unitsPerEm,
    glyphCount,
    outline: glyph => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw fail(`glyph ${String(glyph)} is not one of the program's ${String(glyphCount)} glyphs`, 0);
      }
      return { path: quadraticPath(assemble(glyph, [], { count: 0 })), advance: advanceOf(glyph) };
    },
  };
};

/**
 * The path of TrueType contours: quadratic B-splines whose consecutive off-curve points imply an on-curve point midway between them (the glyf chapter). A contour starts at its first point when that is on the curve, else at its last point when that is, else midway between the two, and ends with a close; a contour of one point draws nothing.
 */
const quadraticPath = ({ xs, ys, on, ends }: RawGlyph): GlyphPath => {
  const builder = new GlyphPathBuilder();
  let first = 0;
  for (const last of ends) {
    const x = (index: number): number => xs[index] ?? 0;
    const y = (index: number): number => ys[index] ?? 0;
    let startX: number;
    let startY: number;
    let from: number;
    let to: number;
    if (on[first] === true) {
      [startX, startY, from, to] = [x(first), y(first), first + 1, last];
    } else if (on[last] === true) {
      [startX, startY, from, to] = [x(last), y(last), first, last - 1];
    } else {
      [startX, startY, from, to] = [(x(first) + x(last)) / 2, (y(first) + y(last)) / 2, first, last];
    }
    builder.moveTo(startX, startY);
    let control: readonly [number, number] | undefined;
    for (let index = from; index <= to; index++) {
      if (on[index] === true) {
        if (control === undefined) {
          builder.lineTo(x(index), y(index));
        } else {
          builder.quadraticTo(control[0], control[1], x(index), y(index));
        }
        control = undefined;
      } else {
        if (control !== undefined) {
          builder.quadraticTo(control[0], control[1], (control[0] + x(index)) / 2, (control[1] + y(index)) / 2);
        }
        control = [x(index), y(index)];
      }
    }
    // The segment back to the start is a curve when an off-curve point ends the contour; otherwise the close draws it.
    if (control !== undefined) {
      builder.quadraticTo(control[0], control[1], startX, startY);
    }
    builder.close();
    first = last + 1;
  }
  return builder.build();
};
