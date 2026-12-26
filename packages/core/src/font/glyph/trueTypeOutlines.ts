import type { ParseReason } from '../../error/parseError.ts';
import type { GlyphPath, OutlineWork } from './glyphPath.ts';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { ARGS_ARE_WORDS, HAVE_SCALE, HAVE_TWO_BY_TWO, HAVE_XY_SCALE, MORE_COMPONENTS, argumentBytes, transformBytes } from '../trueType/componentRecord.ts';
import { MAX_UNITS_PER_EM, MIN_UNITS_PER_EM, glyphLocations } from '../trueType/glyphBounds.ts';
import { sfntReader } from '../trueType/sfnt.ts';

import { GlyphPathBuilder, MAX_OUTLINE_CONTOURS, MAX_OUTLINE_POINTS } from './glyphPath.ts';

// The outlines of a TrueType program's glyf glyphs (the OpenType specification's head, maxp, hhea, hmtx, loca and glyf chapters), in font units, unhinted. Every offset a ParseError reports is in the table it names.

/** The most levels of composite glyphs nested below one glyph whose outline is read: 16. It bounds the work of one outline, whose components each level copies, and is lower than the depth a subset follows (MAX_SUBSET_COMPONENT_DEPTH), which only copies glyph data. */
export const MAX_OUTLINE_COMPONENT_DEPTH = 16;

/** The most component records one glyph's outline places, those of nested composites included: 4,096. */
export const MAX_OUTLINE_COMPONENTS = 4096;

// Simple glyph flags.
const ON_CURVE = 0x01;
const X_SHORT = 0x02;
const Y_SHORT = 0x04;
const REPEAT = 0x08;
const X_SAME_OR_POSITIVE = 0x10;
const Y_SAME_OR_POSITIVE = 0x20;

// The composite glyph flags only an outline reads; componentRecord.ts has those that give a record's layout.
const ARGS_ARE_XY_VALUES = 0x00_02;
const USE_MY_METRICS = 0x02_00;
const SCALED_COMPONENT_OFFSET = 0x08_00;
const UNSCALED_COMPONENT_OFFSET = 0x10_00;

/** A glyph's points as the glyf table stores them: coordinates, whether each lies on the curve, and the index of each contour's last point. */
interface RawGlyph {
  readonly xs: Array<number>;
  readonly ys: Array<number>;
  readonly on: Array<boolean>;
  readonly ends: Array<number>;
}

// A glyph's points and what reading them established: `metrics`, the glyph whose phantom points place the outline and give its advance, which is the glyph itself or, in a composite, the last component that sets USE_MY_METRICS; `records`, the component records walked below it; `depth`, the levels of composite glyphs it nests, 0 for a simple glyph; and `firstAt`, for each level k below 0 to depth − 1, the records a reading walks below the glyph before it first enters a composite at level k, the glyph itself being level 0.
interface Assembled {
  readonly raw: RawGlyph;
  readonly metrics: number;
  readonly records: number;
  readonly depth: number;
  readonly firstAt: ReadonlyArray<number>;
}

/** The budget the component glyphs a TrueTypeOutlines keeps for reuse share: 65,536 units, each kept component counting REUSED_ENTRY_UNITS plus its points. */
export const MAX_REUSED_POINTS = 65_536;

/** What a kept component counts against MAX_REUSED_POINTS beyond its points, so that components with no points cannot fill the map without bound: 16. */
export const REUSED_ENTRY_UNITS = 16;

/**
 * A TrueType glyph's outline in font units, placed so that its first phantom point lies on the origin, and its advance width from hmtx, undefined when the program has no hhea or hmtx table.
 * A composite with a component that sets USE_MY_METRICS takes both from that component's glyph.
 */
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
   * The points it reads from simple glyphs, the points it copies into composites and the points of the finished outline are added to `work.points`, and the component records it walks, those of a component copied rather than read included, to `work.components`, each before the work it stands for, so that a read that fails has added them too.
   * A component glyph read before, and a glyph read before as a component, are copied rather than read again while the components kept fit MAX_REUSED_POINTS. `keep`, when given, is asked before a component is kept, with the units it would count, and a component it refuses is not kept, so that it is read again wherever it is placed again; absent, every component that fits is kept. An outline that is returned adds at most (MAX_OUTLINE_COMPONENT_DEPTH + 3) × MAX_OUTLINE_POINTS = 1,245,184 to `work.points`: MAX_OUTLINE_POINTS read from simple glyphs, as many copied at each of the MAX_OUTLINE_COMPONENT_DEPTH + 1 levels a composite may stand at, and as many in the outline itself; a 16-byte composite entry can cost all of it. One that ends in ResourceLimitError can add more, since each level of a composite holds the points of its components until one of them passes MAX_OUTLINE_POINTS as it is copied in.
   * Damaged glyph data throws ParseError with reason `font-truncated` or `font-invalid`; an outline past MAX_OUTLINE_POINTS points, MAX_OUTLINE_CONTOURS contours, MAX_OUTLINE_COMPONENTS component records or MAX_OUTLINE_COMPONENT_DEPTH levels throws ResourceLimitError with reason `glyph-outline-points`, `glyph-outline-contours`, `glyph-outline-components` or `glyph-outline-depth`, the reason being the limit a reading in order meets first, whatever was read before.
   */
  readonly outline: (glyph: number, work?: OutlineWork, keep?: (units: number) => boolean) => TrueTypeGlyph;
}

const signed16 = (value: number): number => (value >= 0x80_00 ? value - 0x1_00_00 : value);

const fail = (message: string, offset: number, reason: ParseReason = 'font-invalid'): ParseError => new ParseError(message, offset, reason);

/**
 * Reads the tables a TrueType program's outlines need through `table`, which gives the bytes of a table by its tag: head (unitsPerEm and indexToLocFormat), maxp (numGlyphs), loca, glyf, and hhea with hmtx for advances when both are present.
 * Each glyph is read when asked for, so the work is the bytes of the glyphs read; a missing head, maxp, loca or glyf table throws ParseError with reason `font-missing-head`, `font-missing-maxp`, `font-missing-loca` or `font-missing-glyf`, and a unitsPerEm outside 16 to 16,384 or an indexToLocFormat other than 0 or 1 throws ParseError. A loca table of fewer than two offsets, which gives no glyph but .notdef, throws ParseError with reason `font-truncated`; a longer one shorter than numGlyphs + 1 offsets costs only the glyphs whose offsets it does not hold, each of which throws ParseError with reason `font-truncated` when asked for (glyphLocations).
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
  if (loca.length < 2 * (locaFormat === 1 ? 4 : 2)) {
    throw fail('the loca table holds no offset past that of glyph 0', loca.length, 'font-truncated');
  }
  const glyphCount = sfntReader(maxp).u16(4);
  const locations = glyphLocations(loca, locaFormat === 1, glyf.length);
  const data = sfntReader(glyf);
  const hhea = table('hhea');
  const hmtx = table('hmtx');
  const longMetrics = hhea === undefined || hhea.length < 36 ? 0 : sfntReader(hhea).u16(34);
  const metrics = hmtx === undefined ? undefined : sfntReader(hmtx);

  // The left side bearing of a glyph from its longHorMetric, or from leftSideBearings past numberOfHMetrics. A bearing the hmtx table does not hold, because numberOfHMetrics is 0 or the table ends early, is 0, as FreeType (tt_face_get_metrics), MuPDF, Ghostscript and Poppler read it. With no hhea or hmtx table there is no bearing and the outline stays where it is stored: engines disagree there, FreeType, MuPDF and Poppler refusing such a font and Ghostscript taking the bearing as 0.
  const sideBearingOf = (glyph: number): number | undefined => {
    if (metrics === undefined || hmtx === undefined || hhea === undefined || hhea.length < 36) {
      return undefined;
    }
    const at = glyph < longMetrics ? 4 * glyph + 2 : 4 * longMetrics + 2 * (glyph - longMetrics);
    return longMetrics > 0 && at + 2 <= hmtx.length ? signed16(metrics.u16(at)) : 0;
  };

  // The advance of a glyph from its longHorMetric, or the last one's past numberOfHMetrics; undefined where the table does not hold it.
  const advanceOf = (glyph: number): number | undefined => {
    if (metrics === undefined || longMetrics === 0 || hmtx === undefined) {
      return undefined;
    }
    const at = 4 * Math.min(glyph, longMetrics - 1);
    return at + 2 <= hmtx.length ? metrics.u16(at) : undefined;
  };

  // A simple glyph's points (the glyf chapter's simple glyph description), read inside its entry from `start` to `end`.
  const simple = (contours: number, start: number, end: number, work: OutlineWork): RawGlyph => {
    if (contours > MAX_OUTLINE_CONTOURS) {
      throw new ResourceLimitError('glyph-outline-contours', `a glyph outline holds more than ${String(MAX_OUTLINE_CONTOURS)} contours`);
    }
    const endsAt = start + 10;
    if (endsAt + 2 * contours + 2 > end) {
      throw fail('the contour ends of a glyph run past its glyf entry', endsAt, 'font-truncated');
    }
    // The last contour's end gives the points the entry declares, at least one a contour unless the ends do not increase; a few bytes of repeated flags and same coordinates can declare all of them.
    work.points += contours === 0 ? 0 : Math.max(contours, data.u16(endsAt + 2 * (contours - 1)) + 1);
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

  // The glyphs read as components, kept for the life of this value while they count for at most MAX_REUSED_POINTS and the caller's `keep` admits them, so that a component placed again is copied rather than read again.
  const reused = new Map<number, Assembled>();
  let reusedUnits = 0;

  // The points of a glyph, its components placed and transformed (the glyf chapter's composite glyph description), with `placed` counting the component records of the whole outline, `work` the points produced and records walked, and `keep` admitting each component kept for reuse.
  const assemble = (glyph: number, path: ReadonlyArray<number>, placed: { count: number }, work: OutlineWork, keep: (units: number) => boolean): Assembled => {
    const [start, end] = locations(glyph);
    if (end === start) {
      return { raw: { xs: [], ys: [], on: [], ends: [] }, metrics: glyph, records: 0, depth: 0, firstAt: [] };
    }
    if (end < start || end > glyf.length) {
      throw fail(`the glyf entry of glyph ${String(glyph)} does not lie inside the glyf table`, start, 'font-truncated');
    }
    if (start + 10 > end) {
      throw fail(`the glyf entry of glyph ${String(glyph)} is shorter than its header`, start, 'font-truncated');
    }
    const contours = signed16(data.u16(start));
    if (contours >= 0) {
      return { raw: simple(contours, start, end, work), metrics: glyph, records: 0, depth: 0, firstAt: [] };
    }
    if (path.length > MAX_OUTLINE_COMPONENT_DEPTH) {
      throw new ResourceLimitError('glyph-outline-depth', `composite glyphs are nested more than ${String(MAX_OUTLINE_COMPONENT_DEPTH)} deep`);
    }
    const result: RawGlyph = { xs: [], ys: [], on: [], ends: [] };
    const recordsBefore = placed.count;
    let metrics = glyph;
    let depth = 1;
    const firstAt = [0];
    let at = start + 10;
    for (let more = true; more;) {
      if (at + 4 > end) {
        throw fail('a component record runs past its glyf entry', at, 'font-truncated');
      }
      const flags = data.u16(at);
      const component = data.u16(at + 2);
      at += 4;
      placed.count++;
      work.components++;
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
      const transform = transformBytes(flags);
      if (at + argumentBytes(flags) + transform > end) {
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
      at += argumentBytes(flags);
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
      at += transform;
      // The records walked below this glyph before this component.
      const recordsHere = placed.count - recordsBefore;
      let child = reused.get(component);
      if (child === undefined) {
        child = assemble(component, [...path, glyph], placed, work, keep);
        const units = REUSED_ENTRY_UNITS + child.raw.xs.length;
        if (reusedUnits + units <= MAX_REUSED_POINTS && keep(units)) {
          reused.set(component, child);
          reusedUnits += units;
        }
      } else {
        // A component read before meets the limits a reading of it here would meet, in the same order: the depth limit first when the reading would enter a composite past MAX_OUTLINE_COMPONENT_DEPTH before its records pass MAX_OUTLINE_COMPONENTS.
        const tooDeep = child.firstAt[MAX_OUTLINE_COMPONENT_DEPTH - path.length];
        if (tooDeep !== undefined && placed.count + tooDeep <= MAX_OUTLINE_COMPONENTS) {
          throw new ResourceLimitError('glyph-outline-depth', `composite glyphs are nested more than ${String(MAX_OUTLINE_COMPONENT_DEPTH)} deep`);
        }
        placed.count += child.records;
        work.components += child.records;
        if (placed.count > MAX_OUTLINE_COMPONENTS) {
          throw new ResourceLimitError('glyph-outline-components', `a glyph outline places more than ${String(MAX_OUTLINE_COMPONENTS)} components`);
        }
      }
      for (const [level, records] of child.firstAt.entries()) {
        firstAt[level + 1] ??= recordsHere + records;
      }
      depth = Math.max(depth, child.depth + 1);
      // USE_MY_METRICS: the component's phantom points place the composite and give its advance; the last component that sets it wins, as FreeType reads it.
      if ((flags & USE_MY_METRICS) !== 0) {
        metrics = child.metrics;
      }
      const { xs: childXs, ys: childYs, on: childOn, ends: childEnds } = child.raw;
      const base = result.xs.length;
      if (base + childXs.length > MAX_OUTLINE_POINTS) {
        throw new ResourceLimitError('glyph-outline-points', `a glyph outline holds more than ${String(MAX_OUTLINE_POINTS)} points`);
      }
      if (result.ends.length + childEnds.length > MAX_OUTLINE_CONTOURS) {
        throw new ResourceLimitError('glyph-outline-contours', `a glyph outline holds more than ${String(MAX_OUTLINE_CONTOURS)} contours`);
      }
      work.points += childXs.length;
      const xs = childXs.map((x, index) => a * x + c * (childYs[index] ?? 0));
      const ys = childYs.map((y, index) => b * (childXs[index] ?? 0) + d * y);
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
            at - transform - argumentBytes(flags),
          );
        }
        [dx, dy] = [parentX - childX, parentY - childY];
      }
      for (const [index, x] of xs.entries()) {
        result.xs.push(x + dx);
        result.ys.push((ys[index] ?? 0) + dy);
        result.on.push(childOn[index] ?? true);
      }
      for (const last of childEnds) {
        result.ends.push(last + base);
      }
      more = (flags & MORE_COMPONENTS) !== 0;
    }
    return { raw: result, metrics, records: placed.count - recordsBefore, depth, firstAt };
  };

  // The x a glyph's outline moves by so that its first phantom point, pp1 = xMin − lsb from the glyph's glyf header and hmtx entry, lands on the origin (the OpenType specification's glyf chapter, "Phantom points"); 0 for a glyph with no glyf data or a program with no hhea or hmtx table.
  const originShift = (glyph: number): number => {
    const [start, end] = locations(glyph);
    const lsb = sideBearingOf(glyph);
    if (end === start || lsb === undefined) {
      return 0;
    }
    return lsb - signed16(data.u16(start + 2));
  };

  return {
    unitsPerEm,
    glyphCount,
    outline: (glyph, work = { points: 0, components: 0, steps: 0 }, keep = () => true) => {
      if (!Number.isInteger(glyph) || glyph < 0 || glyph >= glyphCount) {
        throw fail(`glyph ${String(glyph)} is not one of the program's ${String(glyphCount)} glyphs`, 0);
      }
      const { raw, metrics } = reused.get(glyph) ?? assemble(glyph, [], { count: 0 }, work, keep);
      work.points += raw.xs.length;
      return { path: quadraticPath(raw, originShift(metrics)), advance: advanceOf(metrics) };
    },
  };
};

/**
 * The path of TrueType contours moved right by `dx`: quadratic B-splines whose consecutive off-curve points imply an on-curve point midway between them (the glyf chapter). A contour starts at its first point when that is on the curve, else at its last point when that is, else midway between the two, and ends with a close; a contour of one point draws nothing.
 */
const quadraticPath = ({ xs: storedXs, ys, on, ends }: RawGlyph, dx: number): GlyphPath => {
  const xs = dx === 0 ? storedXs : storedXs.map(x => x + dx);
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
