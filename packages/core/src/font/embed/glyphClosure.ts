import type { TrueTypeOutlineInternals } from '../fontFile/openTypeInternals.ts';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

/** The deepest nesting of composite glyphs a subset follows: a safety bound, not a limit the OpenType specification sets. */
export const MAX_COMPONENT_DEPTH = 32;

// OpenType glyf: every glyph description starts with numberOfContours, xMin, yMin, xMax and yMax.
const HEADER_BYTES = 10;

// OpenType glyf, composite glyph description, component flags.
const ARG_1_AND_2_ARE_WORDS = 0x00_01;
const WE_HAVE_A_SCALE = 0x00_08;
const MORE_COMPONENTS = 0x00_20;
const WE_HAVE_AN_X_AND_Y_SCALE = 0x00_40;
const WE_HAVE_A_TWO_BY_TWO = 0x00_80;
const WE_HAVE_INSTRUCTIONS = 0x01_00;

/** The byte range of each glyph's data in `glyf`, from `loca`, which `parseOpenTypeFont` has checked to never decrease and to end within `glyf`. */
export interface GlyphLocations {
  readonly start: (glyph: number) => number;
  readonly end: (glyph: number) => number;
}

// OpenType loca: numGlyphs + 1 offsets, Offset16 values holding half the offset or Offset32 values.
export const glyphLocations = (internals: TrueTypeOutlineInternals): GlyphLocations => {
  const loca = internals.tables.get('loca') ?? new Uint8Array();
  const view = new DataView(loca.buffer, loca.byteOffset, loca.byteLength);
  const offset = internals.longOffsets ? (index: number): number => view.getUint32(4 * index) : (index: number): number => 2 * view.getUint16(2 * index);
  return { start: offset, end: glyph => offset(glyph + 1) };
};

const invalid = (message: string, offset: number): ParseError => new ParseError(message, offset, 'font-invalid');

interface Frame {
  readonly glyph: number;
  /** The offset in `glyf` of the next component record. */
  at: number;
  readonly end: number;
  /** Whether the record last read lacked MORE_COMPONENTS, so the glyph has no more components. */
  read: boolean;
  /** The deepest nesting among the components read so far. */
  below: number;
}

// The byte length of a component record (OpenType glyf, composite glyph description): flags and glyphIndex, two arguments of one or two bytes, and at most one transform, read in the order FreeType tests the flags.
const recordLength = (flags: number): number => {
  const transform = (flags & WE_HAVE_A_SCALE) !== 0 ? 2 : (flags & WE_HAVE_AN_X_AND_Y_SCALE) !== 0 ? 4 : (flags & WE_HAVE_A_TWO_BY_TWO) !== 0 ? 8 : 0;
  return 4 + ((flags & ARG_1_AND_2_ARE_WORDS) !== 0 ? 4 : 2) + transform;
};

/** The walk's marks: 0 for a glyph not reached, 1 while it is on the walk's stack, 2 once its components are all read; and the nesting of each finished glyph, 0 for a simple or empty glyph and one more than its deepest component for a composite. */
interface Marks {
  readonly state: Uint8Array;
  readonly depth: Uint8Array;
}

/**
 * Walks from the roots and glyph 0 through every glyph their composite descriptions place, marking each in `marks`, and records in `touched` every glyph it marks.
 * The walk is depth first without recursion and expands each glyph once, so the work is linear in the glyph data it reads; a glyph already finished in `marks` is not read again.
 * Component records are read by their flags within the glyph's own `loca` range. A record or the instructions after the last one running past its glyph, a component glyph ID at or past numGlyphs, a composite that places itself, and a glyph shorter than its header throw ParseError reason `font-invalid` with the offset in `glyf`; nesting deeper than MAX_COMPONENT_DEPTH throws ResourceLimitError reason `glyph-component-depth`.
 */
const walk = (internals: TrueTypeOutlineInternals, glyphCount: number, roots: Iterable<number>, marks: Marks, touched: Array<number>): void => {
  const glyf = internals.tables.get('glyf') ?? new Uint8Array();
  const view = new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength);
  const locations = glyphLocations(internals);
  const { state, depth } = marks;
  const stack: Array<Frame> = [];
  // Marks a glyph reached, finishing it at once unless it is a composite, which goes on the stack.
  const enter = (glyph: number): void => {
    const start = locations.start(glyph);
    const end = locations.end(glyph);
    if (end > start && end - start < HEADER_BYTES) {
      throw invalid(`glyph ${String(glyph)} has ${String(end - start)} bytes, fewer than its 10-byte header`, start);
    }
    // OpenType glyf: "If the number of contours is greater than or equal to zero, this is a simple glyph. If negative, this is a composite glyph".
    touched.push(glyph);
    if (end === start || view.getInt16(start) >= 0) {
      state[glyph] = 2;
      return;
    }
    state[glyph] = 1;
    stack.push({ glyph, at: start + HEADER_BYTES, end, read: false, below: 0 });
  };
  for (const root of [0, ...roots]) {
    if (state[root] === 0) {
      enter(root);
    }
    for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
      if (frame.read) {
        stack.pop();
        const nesting = frame.below + 1;
        if (nesting > MAX_COMPONENT_DEPTH) {
          throw new ResourceLimitError(
            'glyph-component-depth',
            `glyph ${String(frame.glyph)} nests composite glyphs ${String(nesting)} levels deep, more than ${String(MAX_COMPONENT_DEPTH)}`,
          );
        }
        state[frame.glyph] = 2;
        depth[frame.glyph] = nesting;
        const parent = stack.at(-1);
        if (parent !== undefined) {
          parent.below = Math.max(parent.below, nesting);
        }
        continue;
      }
      const { at } = frame;
      if (at + 4 > frame.end || at + recordLength(view.getUint16(at)) > frame.end) {
        throw invalid(`a component record of glyph ${String(frame.glyph)} runs past the glyph's data`, at);
      }
      const flags = view.getUint16(at);
      const component = view.getUint16(at + 2);
      frame.at = at + recordLength(flags);
      frame.read = (flags & MORE_COMPONENTS) === 0;
      // After the last record, WE_HAVE_INSTRUCTIONS announces a uint16 numInstr and that many bytes of instructions, which are copied with the glyph and not read.
      if (frame.read && (flags & WE_HAVE_INSTRUCTIONS) !== 0 && (frame.at + 2 > frame.end || frame.at + 2 + view.getUint16(frame.at) > frame.end)) {
        throw invalid(`the instructions of glyph ${String(frame.glyph)} run past the glyph's data`, frame.at);
      }
      if (component >= glyphCount) {
        throw invalid(`glyph ${String(frame.glyph)} places glyph ${String(component)}, at or past numGlyphs (${String(glyphCount)})`, at);
      }
      if (state[component] === 1) {
        throw invalid(`glyph ${String(component)} places itself through its components`, at);
      }
      if (state[component] === 0) {
        enter(component);
      }
      // A composite just entered reports its nesting to this frame when it finishes.
      if (state[component] === 2) {
        frame.below = Math.max(frame.below, depth[component] ?? 0);
      }
    }
  }
};

/** The glyphs a subset keeps: glyph 0, the roots, and every glyph their composite descriptions place, directly or through other composites, sorted; `walk` describes the checks and their errors. */
export const glyphClosure = (internals: TrueTypeOutlineInternals, glyphCount: number, roots: Iterable<number>): Array<number> => {
  const marks = { state: new Uint8Array(glyphCount), depth: new Uint8Array(glyphCount) };
  walk(internals, glyphCount, roots, marks, []);
  const kept: Array<number> = [];
  for (let glyph = 0; glyph < glyphCount; glyph++) {
    if (marks.state[glyph] === 2) {
      kept.push(glyph);
    }
  }
  return kept;
};

/**
 * Checks glyphs as `glyphClosure` would keep them, remembering across calls the glyphs already found sound, so that checking each glyph of a font as text first shows it reads every glyph once in all.
 * A check that throws forgets what it marked, so the next check starts from the glyphs found sound before it.
 */
export const createGlyphCheck = (internals: TrueTypeOutlineInternals, glyphCount: number): ((roots: Iterable<number>) => void) => {
  const marks = { state: new Uint8Array(glyphCount), depth: new Uint8Array(glyphCount) };
  return roots => {
    const touched: Array<number> = [];
    try {
      walk(internals, glyphCount, roots, marks, touched);
    } catch (error) {
      for (const glyph of touched) {
        marks.state[glyph] = 0;
        marks.depth[glyph] = 0;
      }
      throw error;
    }
  };
};
