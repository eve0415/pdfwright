import type { FillRule, LineCap, LineJoin, Gradient, Paint, PathGeometry, PathItem, Point, Stroke, Subpath } from '../model/illustratorDocument.ts';
import type { NativeCompatibility } from './nativeCompatibility.ts';
import type { NativeToken, NativeWriter } from './nativeWriter.ts';

import { InvalidArgumentError } from '@pdfwright/core';

import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { cubicSegments } from '../geometry/cubicSegments.ts';
import { DEFAULT_GRADIENT_NAME } from '../model/gradientDefinitions.ts';
import { DEFAULT_REGISTRATION_NAME } from '../model/validateDocument.ts';
import { objectLine } from '../syntax/blendModeCodes.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';
import { gradientRamp, radialRamp } from '../syntax/gradientRamp.ts';

import { subpathAnchors } from './subpathAnchors.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';

/** The fill rule selected by the last `XR` operator written in one layer, which later path objects inherit until another `XR` changes it. */
export interface FillRuleState {
  value: FillRule | undefined;
}

export interface NativePathOptions {
  /** The form the path is written in, `'pdf'` when omitted. */
  readonly compatibility?: NativeCompatibility | undefined;
  readonly yOffset?: number;
  /** Updated to the fill rule this path selects; a fresh state is used when omitted. */
  readonly fillRuleState?: FillRuleState;
  /** The name of the registration swatch a registration paint names, `'[Registration]'` when omitted. */
  readonly registrationName?: string | undefined;
  /** The name each gradient is written under, from `gradientDefinitions`; a gradient missing from it takes its own name, or `'Unnamed gradient'`. */
  readonly gradientNames?: ReadonlyMap<Gradient, string> | undefined;
}

interface NativeGeometryOptions {
  readonly compatibility: NativeCompatibility;
  readonly yOffset: number;
  /** Writes the state lines of the first path object, which follow its anchor count where the form has one. */
  readonly writeState: () => void;
  /** The lines that end a path object, given whether its subpath is closed, each a string or the tokens of one line. */
  readonly ending: (closed: boolean) => ReadonlyArray<string | ReadonlyArray<NativeToken>>;
}

const number = coordinateNumber;
/** Formats a point as the native copy stores it, with y moved by `yOffset` before rounding. */
export const formatNativePoint = (point: Point, yOffset: number): readonly [string, string] => [
  formatNativeNumber(point[0]),
  yOffset === 0 ? formatNativeNumber(point[1]) : formatNativeNumber(number(point[1]) + yOffset),
];

interface FormattedPoint {
  readonly point: Point;
  readonly text: readonly [string, string];
}

/** A subpath's start and, when it is closed, its last point, each formatted once for the subpath, and whether a closing line repeats the start. */
interface SubpathEnds {
  readonly start: FormattedPoint;
  readonly last: FormattedPoint | undefined;
  readonly closingLine: boolean;
}

// A closed subpath needs a closing line when its last point is written with other numbers than its start.
const subpathEnds = (subpath: Subpath, yOffset: number): SubpathEnds => {
  const start = { point: subpath.start, text: formatNativePoint(subpath.start, yOffset) };
  const lastPoint = subpath.segments.at(-1)?.to;
  if (lastPoint === undefined || subpath.closed === false) {
    return { start, last: undefined, closingLine: false };
  }
  const last = lastPoint === subpath.start ? start : { point: lastPoint, text: formatNativePoint(lastPoint, yOffset) };
  return { start, last, closingLine: last.text[0] !== start.text[0] || last.text[1] !== start.text[1] };
};

const formatSegmentEnd = (point: Point, ends: SubpathEnds, yOffset: number): readonly [string, string] => {
  if (point === ends.start.point) {
    return ends.start.text;
  }
  return point === ends.last?.point ? ends.last.text : formatNativePoint(point, yOffset);
};

// The anchors of a subpath: on a closed one the last point lies on the start and is the same anchor, and on an open one both ends count, as in a save of open paths by Illustrator 31.0.1.
const anchorCount = (subpath: Subpath, ends: SubpathEnds): number => subpath.segments.length + (subpath.closed === false || ends.closingLine ? 1 : 0);

/** Writes a subpath's operators and, for a closed subpath, repeats the first point when its segments do not end there. */
const writeSubpath = (writer: NativeWriter, subpath: Subpath, ends: SubpathEnds, yOffset: number): void => {
  const [startX, startY] = ends.start.text;
  writer.line(`${startX} ${startY} m`);
  const segments = cubicSegments(subpath);
  const anchors = subpathAnchors(subpath, segments, {
    closingLine: ends.closingLine,
    written: point => {
      const [x, y] = formatNativePoint(point, yOffset);
      return [Number(x), Number(y)];
    },
  });
  for (const [index, segment] of segments.entries()) {
    const [x, y] = formatSegmentEnd(segment.to, ends, yOffset);
    const smooth = anchors[index] === 'smooth';
    if (segment.kind === 'line') {
      writer.line(`${x} ${y} ${smooth ? 'l' : 'L'}`);
    } else {
      const [x1, y1] = formatNativePoint(segment.control1, yOffset);
      const [x2, y2] = formatNativePoint(segment.control2, yOffset);
      writer.line(`${x1} ${y1} ${x2} ${y2} ${x} ${y} ${smooth ? 'c' : 'C'}`);
    }
  }
  if (ends.closingLine) {
    writer.line(`${startX} ${startY} ${anchors.at(-1) === 'smooth' ? 'l' : 'L'}`);
  }
};

/** The `XR` line selecting a fill rule. Illustrator 30.8.2 saves write `0 XR` on ordinary paths and `1 XR` only on a compound path, so `1` is taken to be the even-odd rule; no file using it has been opened in Illustrator. */
export const fillRuleLine = (rule: FillRule): string => (rule === 'evenodd' ? '1 XR' : '0 XR');

/**
 * Writes geometry as one native path object, or, for several subpaths, as a compound path: `*u`, one path object per subpath, then `*U`.
 * Files saved by Illustrator 28 to 31 write `0 Ae` before `*u`, give every member its own ending operator, and write the paint state once, on the first member.
 * PDFs they save with editing capabilities also give every path object its anchor count, `N As`, an operator their saves at compatibility 17 never contain.
 */
export const writeNativeGeometry = (writer: NativeWriter, geometry: PathGeometry, options: NativeGeometryOptions): void => {
  const compound = geometry.subpaths.length > 1;
  if (compound) {
    writer.line('0 Ae');
    writer.line('*u');
  }
  for (const [index, subpath] of geometry.subpaths.entries()) {
    const ends = subpathEnds(subpath, options.yOffset);
    if (options.compatibility === 'pdf') {
      writer.line(`${String(anchorCount(subpath, ends))} As`);
    }
    if (index === 0) {
      options.writeState();
    }
    writeSubpath(writer, subpath, ends, options.yOffset);
    for (const line of options.ending(subpath.closed ?? true)) {
      if (typeof line === 'string') {
        writer.line(line);
      } else {
        writer.line(...line);
      }
    }
  }
  if (compound) {
    writer.line('*U');
  }
};

/** Writes a registration fill or stroke, or the palette's full-tint registration swatch: the CMYK components 1 1 1 1, the swatch name and the tint counted down from full ink, as the spot operators count it. */
export const writeRegistrationPaint = (writer: NativeWriter, name: string, tint: number, channel: 'fill' | 'stroke'): void => {
  writer.line('1 1 1 1', { utf8: name }, formatNativeNumber(1 - tint), channel === 'fill' ? 'Xs' : 'XS');
};

const writePaint = (writer: NativeWriter, paint: Paint, channel: 'fill' | 'stroke', registrationName: string): void => {
  if (paint.kind === 'process') {
    writer.line(...paint.cmyk.map(component => formatNativeNumber(component)), channel === 'fill' ? 'k' : 'K');
  } else if (paint.kind === 'registration') {
    writeRegistrationPaint(writer, registrationName, paint.tint ?? 1, channel);
  } else {
    writeSpotPaint(writer, paint.spot, paint.tint ?? 1, channel);
  }
};

// ISO 32000-1:2008, 8.4.3.3, Table 54 and 8.4.3.4, Table 55: line cap and line join styles 0, 1 and 2.
const CAP_CODES = { butt: '0', round: '1', projecting: '2' } as const satisfies Record<LineCap, string>;
const JOIN_CODES = { miter: '0', round: '1', bevel: '2' } as const satisfies Record<LineJoin, string>;

/**
 * The stroke style line, which sets the line cap, line join, line width, miter limit and dash in the order of Illustrator 30.8.2 saves, `0 J 0 j 1 w 10 M []0 d` for a path that is not stroked.
 * The dash is spelled `[3 2 ]0 d`, with a space after each length, as in files saved by Illustrator 28 to 31, and an empty array, a solid line whatever its phase (ISO 32000-1:2008, 8.4.3.6), is written with phase 0.
 */
export const strokeStyleLine = (stroke: Stroke | undefined): string => {
  if (stroke === undefined) {
    return '0 J 0 j 1 w 10 M []0 d';
  }
  const lengths = stroke.dash?.array ?? [];
  const phase = lengths.length === 0 || stroke.dash === undefined ? '0' : formatNativeNumber(stroke.dash.phase);
  return [
    `${CAP_CODES[stroke.cap ?? 'butt']} J`,
    `${JOIN_CODES[stroke.join ?? 'miter']} j`,
    `${formatNativeNumber(stroke.width)} w`,
    `${formatNativeNumber(stroke.miterLimit ?? 10)} M`,
    `[${lengths.map(length => `${formatNativeNumber(length)} `).join('')}]${phase} d`,
  ].join(' ');
};

/**
 * Writes one native filled, stroked or fill-and-stroke path object, or a compound path of one such object per subpath.
 * A closed subpath ends with `f`, `s` or `b` and an open one with `F`, `S` or `B`, which fill, stroke or fill and stroke it without closing it, the grammar the reader accepts from files saved by Illustrator 28 to 31.
 */
export const writePath = (writer: NativeWriter, item: PathItem, options: NativePathOptions = {}): void => {
  const rule = item.geometry.fillRule ?? 'nonzero';
  const registrationName = options.registrationName ?? DEFAULT_REGISTRATION_NAME;
  let operators: readonly [closed: string, open: string] = ['b', 'B'];
  if (item.fill === undefined) {
    operators = ['s', 'S'];
  } else if (item.stroke === undefined) {
    operators = ['f', 'F'];
  }
  const fillPaint = item.fill?.paint;
  const writeState = (): void => {
    if (item.fill !== undefined) {
      writer.line(item.fill.overprint === true ? '1 O' : '0 O');
      // A gradient fill sets no fill colour; its Bb … BB ending paints it.
      if (item.fill.paint.kind !== 'gradient') {
        writePaint(writer, item.fill.paint, 'fill', registrationName);
      }
    }
    if (item.stroke !== undefined) {
      writer.line(item.stroke.overprint === true ? '1 R' : '0 R');
      writePaint(writer, item.stroke.paint, 'stroke', registrationName);
    }
    writer.line(objectLine(item.transparency));
    writer.line(strokeStyleLine(item.stroke));
    writer.line(fillRuleLine(rule));
  };
  const yOffset = options.yOffset ?? 0;
  writeNativeGeometry(writer, item.geometry, {
    compatibility: options.compatibility ?? 'pdf',
    yOffset,
    writeState,
    ending: closed => {
      const operator = closed ? operators[0] : operators[1];
      if (fillPaint?.kind !== 'gradient') {
        return [operator];
      }
      const { gradient } = fillPaint;
      const [subpath] = item.geometry.subpaths;
      const ramp =
        subpath === undefined
          ? undefined
          : gradient.shape.kind === 'radial'
            ? radialRamp(subpath, gradient.shape, [0, yOffset])
            : gradientRamp(subpath, gradient.shape.start, gradient.shape.end, [0, yOffset]);
      if (ramp === undefined) {
        throw new InvalidArgumentError('a gradient-filled path has no extent along its ramp');
      }
      const name = options.gradientNames?.get(gradient) ?? gradient.name ?? DEFAULT_GRADIENT_NAME;
      // Files saved by Illustrator 28 to 31 place the matrix immediately after Bg.
      return ['Bb', ...(gradient.shape.kind === 'radial' ? ['0 0 0 0 Bh'] : []), ['1', { utf8: name }, ramp.bg], ramp.xm, operator, '0 BB'];
    },
  });
  if (options.fillRuleState !== undefined) {
    options.fillRuleState.value = rule;
  }
};
