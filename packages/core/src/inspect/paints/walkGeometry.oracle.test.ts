import type { Matrix } from '../../content/matrix.ts';
import type { GeometryClip, GeometryPaint, PaintClip, PaintLine } from './walkGeometry.ts';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked } from '../../../../../scripts/readerOracle.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { walkGeometry } from './walkGeometry.ts';

// One page of every path construction operator (ISO 32000-1:2008, 8.5.2, Table 59) under every painting operator (8.5.3, Table 60), clips made by W n, W* n and W f (8.5.4), a dashed stroke with projecting caps and round joins and one with round caps and bevel joins (8.4.3), a form with a BBox and a sheared Matrix drawn under a rotated matrix and under none (8.10.1), a text clip in render mode 7 under a skewed matrix and a sheared text matrix (9.3.6, 9.4.2), and a line width and dash set by a graphics state parameter dictionary (8.4.5, Table 58).
// No operand puts a point on its neighbour, apart from the control point that v and y place on an end point by definition (8.5.2, Table 59), so no path holds a degenerate line a renderer may drop.
const CONTENT = [
  'q 0 2 -2 0 300 100 cm',
  '10 20 m 30 40 l 50 60 70 80 90 100 c S',
  '10 10 m 20 30 40 50 v f',
  '10 10 m 20 30 40 50 y F',
  '10 20 30 40 re f*',
  '5 5 m 15 5 l 15 15 l s',
  '5 5 m 15 5 l 15 15 l B',
  '5 5 m 15 5 l 15 15 l B*',
  '5 5 m 15 5 l 15 15 l b',
  '5 5 m 15 5 l 15 15 l b*',
  '0 0 m 100 0 l 100 100 l 0 100 l h 20 20 m 80 20 l 80 80 l 20 80 l h W* n',
  '3 w 2 J 1 j 4 M [6 2 1] 1.5 d 30 30 m 60 30 l 60 60 l S',
  '10 10 m 90 10 l 50 90 l h W n',
  '0 0 80 80 re W f',
  '1 J 2 j [] 0 d 40 40 m 70 40 l S',
  '/Fm1 Do',
  'Q',
  '/Fm1 Do',
  'q 2 0 0.5 1.5 50 50 cm BT /F1 24 Tf 7 Tr 1 0.25 0 1 50 300 Tm (Hi) Tj ET 0 0 0 1 k 40 290 80 40 re f Q',
  '/GS1 gs 100 700 m 200 700 l S',
].join('\n');

const PAGE = textPdfBytes({
  pages: [{ content: CONTENT, resources: '/XObject<</Fm1 13 0 R>>/Font<</F1 14 0 R>>/ExtGState<</GS1<</LW 4/D[[2 2]1]>>>>' }],
  objects: [
    { number: 13, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 20 20]/Matrix[2 0 0.5 1 40 30]', '0 0 m 30 25 l S') },
    { number: 14, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
  ],
});

// One fill, stroke, clipping path or text clip in the order it is painted, with its points in the page's default user space: the glyphs of a text clip each as the six numbers of the matrix mapping its text space to the page, so that a, b, c and d are compared at the font size rather than at a thousandth of it. `clips` gives the clips in force, outermost first, by their positions in the list; `transform` is the matrix that maps a paint's user space, and so its line width, to the page.
interface Drawn {
  readonly kind: string;
  readonly rule: 'nonzero' | 'even-odd' | undefined;
  readonly segments: string;
  readonly points: ReadonlyArray<number>;
  readonly line: Line | undefined;
  readonly transform: ReadonlyArray<number> | undefined;
  readonly clips: ReadonlyArray<number>;
}

interface Line {
  readonly width: number;
  readonly cap: string | undefined;
  readonly join: string | undefined;
  readonly miterLimit: number;
  readonly dash: ReadonlyArray<number>;
  readonly dashPhase: number;
}

const CAPS = ['butt', 'round', 'projecting-square'] as const satisfies ReadonlyArray<PaintLine['cap']>;
const JOINS = ['miter', 'round', 'bevel'] as const satisfies ReadonlyArray<PaintLine['join']>;
const SEGMENT_LETTERS = new Map([
  ['moveto', 'm'],
  ['lineto', 'l'],
  ['curveto', 'c'],
  ['closepath', 'h'],
]);
const POINT_ATTRIBUTES = new Map([
  ['moveto', ['x', 'y']],
  ['lineto', ['x', 'y']],
  ['curveto', ['x1', 'y1', 'x2', 'y2', 'x3', 'y3']],
  ['closepath', []],
]);
const KINDS = new Map<string, 'fill' | 'stroke' | 'clip' | 'text-clip'>([
  ['fill_path', 'fill'],
  ['stroke_path', 'stroke'],
  ['clip_path', 'clip'],
  ['clip_text', 'text-clip'],
]);
// Elements of the trace that say nothing of geometry.
const IGNORED = new Set(['document', 'page', 'set_default_colorspaces', 'layer']);

// MuPDF holds coordinates and matrices in single precision, which is within a ten-thousandth of a unit for the values here below 1,000; a swapped axis or a lost translation is off by far more.
const TOLERANCE = 0.001;

// A number of walkGeometry's within the tolerance of MuPDF's counts as equal to it and is replaced by it, so that the comparison shows only the differences past the tolerance.
const snap = (values: ReadonlyArray<number>, to: ReadonlyArray<number> | undefined): Array<number> =>
  values.map((value, at) => {
    const target = to?.[at];
    return target !== undefined && Math.abs(value - target) <= TOLERANCE ? target : value;
  });

const snapped = (item: Drawn, to: Drawn | undefined): Drawn => ({
  ...item,
  points: snap(item.points, to?.points),
  transform: item.transform === undefined ? undefined : snap(item.transform, to?.transform),
});

const numbers = (text: string): Array<number> =>
  text
    .split(/[\s,]+/u)
    .filter(word => word !== '')
    .map(Number);

// MuPDF gives the caps of the start, the dashes and the end of a line, which PDF sets together (8.4.3.3).
const capOf = (caps: ReadonlyArray<number>): string | undefined =>
  caps.length === 3 && new Set(caps).size === 1 ? CAPS[caps[0] ?? -1] : `caps ${caps.join(',')}`;

// The trace's matrix arithmetic is written out rather than taken from content/matrix.ts, which walkGeometry uses, so that a defect there cannot move both sides of the comparison alike.
// ISO 32000-1:2008, 8.3.4: x′ = a × x + c × y + e and y′ = b × x + d × y + f.
const mapPoint = ([a, b, c, d, e, f]: Matrix, x: number, y: number): [number, number] => [a * x + c * y + e, b * x + d * y + f];

const matrixOf = (text: string): Matrix => {
  const [a = Number.NaN, b = Number.NaN, c = Number.NaN, d = Number.NaN, e = Number.NaN, f = Number.NaN] = numbers(text);
  return [a, b, c, d, e, f];
};

interface Element {
  readonly name: string;
  readonly closing: boolean;
  readonly attributes: ReadonlyMap<string, string>;
}

const elementsOf = (xml: string): Array<Element> =>
  [...xml.matchAll(/<(\/?)([a-z_]+)((?:\s+[a-z_0-9]+="[^"]*")*)\s*(\/?)>/gu)].map(([, closing = '', name = '', attributes = '']) => ({
    name,
    closing: closing === '/',
    attributes: new Map([...attributes.matchAll(/([a-z_0-9]+)="([^"]*)"/gu)].map(([, key = '', value = '']) => [key, value])),
  }));

const attribute = (element: Element, key: string): string => {
  const value = element.attributes.get(key);
  if (value === undefined) {
    throw new Error(`the trace's ${element.name} has no ${key}`);
  }
  return value;
};

// What MuPDF's trace device (`mutool trace`, MuPDF 1.25.1) reports of page 1: each path in the user space it was built in, with `transform` the current transformation matrix times the flip of the page to MuPDF's device space, whose y axis runs down from the top of the MediaBox.
const traced = (xml: string): Array<Drawn> => {
  const elements = elementsOf(xml);
  const page = elements.find(element => element.name === 'page');
  if (page === undefined) {
    throw new Error('the trace has no page');
  }
  const [x0 = Number.NaN, , , y1 = Number.NaN] = numbers(attribute(page, 'mediabox'));
  // The flip [1 0 0 -1 -x0 y1] is its own inverse when x0 is 0, as on this page.
  expect(x0).toBe(0);
  const drawn: Array<Drawn> = [];
  const stack: Array<number> = [];
  let open:
    | { kind: 'fill' | 'stroke' | 'clip' | 'text-clip'; element: Element; transform: Matrix; segments: string; points: Array<number>; trm: Matrix }
    | undefined;
  for (const element of elements) {
    if (IGNORED.has(element.name)) {
      continue;
    }
    if (element.name === 'pop_clip') {
      stack.pop();
      continue;
    }
    const kind = KINDS.get(element.name);
    if (kind !== undefined) {
      if (!element.closing) {
        // The trace's transform followed by the unflip [1 0 0 -1 0 y1].
        const [a, b, c, d, e, f] = matrixOf(attribute(element, 'transform'));
        open = { kind, element, transform: [a, -b, c, -d, e, y1 - f], segments: '', points: [], trm: [1, 0, 0, 1, 0, 0] };
        continue;
      }
      if (open === undefined) {
        throw new Error(`the trace closes ${element.name} it did not open`);
      }
      const { element: start, transform, segments, points } = open;
      const line =
        kind === 'stroke'
          ? {
              width: Number(attribute(start, 'linewidth')),
              cap: capOf(numbers(attribute(start, 'linecap'))),
              join: JOINS[Number(attribute(start, 'linejoin'))],
              miterLimit: Number(attribute(start, 'miterlimit')),
              dash: numbers(start.attributes.get('dash') ?? ''),
              dashPhase: Number(start.attributes.get('dash_phase') ?? '0'),
            }
          : undefined;
      const winding = start.attributes.get('winding');
      drawn.push({
        kind,
        rule: kind === 'stroke' || winding === undefined ? undefined : winding === 'eofill' ? 'even-odd' : 'nonzero',
        segments,
        points,
        line,
        transform: kind === 'fill' || kind === 'stroke' ? [...transform] : undefined,
        clips: [...stack],
      });
      if (kind === 'clip' || kind === 'text-clip') {
        stack.push(drawn.length - 1);
      }
      open = undefined;
      continue;
    }
    if (open === undefined) {
      throw new Error(`the trace has ${element.name} outside a path or text`);
    }
    const letter = SEGMENT_LETTERS.get(element.name);
    if (letter !== undefined && open.kind !== 'text-clip') {
      open.segments += letter;
      const keys = POINT_ATTRIBUTES.get(element.name) ?? [];
      for (let at = 0; at < keys.length; at += 2) {
        const [x, y] = mapPoint(open.transform, Number(attribute(element, keys[at] ?? '')), Number(attribute(element, keys[at + 1] ?? '')));
        open.points.push(x, y);
      }
      continue;
    }
    if (element.name === 'span' && open.kind === 'text-clip' && !element.closing) {
      // trm is the text rendering matrix without its translation and the current transformation matrix (9.4.4).
      const [a = Number.NaN, b = Number.NaN, c = Number.NaN, d = Number.NaN] = numbers(attribute(element, 'trm'));
      open.trm = [a, b, c, d, 0, 0];
      continue;
    }
    if (element.name === 'span' && open.kind === 'text-clip') {
      continue;
    }
    if (element.name === 'g' && open.kind === 'text-clip') {
      // The glyph's origin is given in user space, so trm followed by the transform maps text space to the page, and the origin maps as a point.
      const [a, b, c, d] = open.trm;
      const [a2, b2, c2, d2] = open.transform;
      open.points.push(
        a * a2 + b * c2,
        a * b2 + b * d2,
        c * a2 + d * c2,
        c * b2 + d * d2,
        ...mapPoint(open.transform, Number(attribute(element, 'x')), Number(attribute(element, 'y'))),
      );
      continue;
    }
    throw new Error(`the trace has an element this test does not read: ${element.name}`);
  }
  return drawn;
};

// The same of walkGeometry's paints and clip events, its clip nodes linked to their events by position.
const walked = (bytes: Uint8Array): Array<Drawn> => {
  const drawn: Array<Drawn> = [];
  const positions = new Map<PaintClip, number>();
  const chain = (clip: PaintClip | undefined): Array<number> => (clip === undefined ? [] : [...chain(clip.parent), positions.get(clip) ?? -1]);
  const visit = (item: GeometryPaint | GeometryClip): undefined => {
    if (item.operation === 'clip') {
      const { clip } = item;
      // MuPDF reports a BBox as a clipping path like any other, so `path` and `bbox` nodes both compare as `clip`.
      drawn.push({
        kind: clip.kind === 'glyphs' ? 'text-clip' : 'clip',
        rule: clip.path?.rule,
        segments: clip.path?.segments ?? '',
        // Glyph space is 1,000 units to the text space unit (9.2.4).
        points: clip.path?.points ?? clip.glyphs?.flatMap(({ matrix: [a, b, c, d, e, f] }) => [a * 1000, b * 1000, c * 1000, d * 1000, e, f]) ?? [],
        line: clip.line,
        transform: undefined,
        clips: chain(clip.parent),
      });
      positions.set(clip, drawn.length - 1);
      return undefined;
    }
    // Every paint of this page is a fill or a stroke of a path; anything else fails the comparison.
    drawn.push({
      kind: item.operation,
      rule: item.operation === 'stroke' ? undefined : item.path?.rule,
      segments: item.path?.segments ?? `${item.operation} without a path`,
      points: item.path?.points ?? [],
      line: item.line,
      transform: item.transform,
      clips: chain(item.clip),
    });
    return undefined;
  };
  const walk = walkGeometry(loadDocument(bytes), 0, visit);
  expect(walk).toMatchObject({ complete: true, warnings: [] });
  return drawn;
};

describe('walkGeometry against MuPDF', () => {
  it("gives the paths, line parameters and clips of mutool trace's fills, strokes and clips, in its order", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-geometry-'));
    try {
      const file = path.join(directory, 'geometry.pdf');
      await writeFile(file, PAGE);
      const trace = traced(new TextDecoder().decode((await runChecked('mutool', ['trace', file])).stdout));
      // The page's 9 fills, 11 strokes, 5 clipping paths (two of them the form's BBox) and text clip.
      expect(trace.map(({ kind }) => kind).join(' ')).toBe(
        'stroke fill fill fill stroke fill stroke fill stroke fill stroke fill stroke clip stroke clip fill clip stroke clip stroke clip stroke text-clip fill stroke',
      );
      expect(walked(PAGE).map((item, at) => snapped(item, trace[at]))).toStrictEqual(trace);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
