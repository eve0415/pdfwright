import type { FillRule, LineCap, LineJoin, Paint, PathGeometry, PathItem, Point, Stroke, Subpath } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { cubicSegments } from '../model/cubicSegments.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';

/** The fill rule selected by the last `XR` operator written in one layer, which later path objects inherit until another `XR` changes it. */
export interface FillRuleState {
  value: FillRule | undefined;
}

export interface NativePathOptions {
  readonly yOffset?: number;
  /** Updated to the fill rule this path selects; a fresh state is used when omitted. */
  readonly fillRuleState?: FillRuleState;
  /** Shared by every path of one write so that a point is formatted once; a fresh formatter is used when omitted. */
  readonly formatPoint?: NativePointFormatter;
}

interface NativeGeometryOptions {
  readonly yOffset: number;
  /** Writes the state lines that follow the first path object's anchor count. */
  readonly writeState: () => void;
  /** The lines that end a path object, given whether its subpath is closed. */
  readonly ending: (closed: boolean) => ReadonlyArray<string>;
  readonly formatPoint: NativePointFormatter;
}

const number = coordinateNumber;
/** Formats a point as the native copy stores it, with y moved by `yOffset` before rounding. */
export const formatNativePoint = (point: Point, yOffset: number): readonly [string, string] => [
  formatNativeNumber(point[0]),
  yOffset === 0 ? formatNativeNumber(point[1]) : formatNativeNumber(number(point[1]) + yOffset),
];

/** Formats a point as `formatNativePoint` does, remembering the result for each point object so that the same point, met again in the same write, is not formatted twice. */
export type NativePointFormatter = (point: Point, yOffset: number) => readonly [string, string];

/** Returns a formatter whose memory holds for one write; it keeps the results for the last `yOffset` it was asked for. */
export const createPointFormatter = (): NativePointFormatter => {
  let offset = 0;
  let formatted = new Map<Point, readonly [string, string]>();
  return (point, yOffset) => {
    if (yOffset !== offset) {
      offset = yOffset;
      formatted = new Map();
    }
    let result = formatted.get(point);
    if (result === undefined) {
      result = formatNativePoint(point, yOffset);
      formatted.set(point, result);
    }
    return result;
  };
};

const needsClosingLine = (subpath: Subpath, yOffset: number, formatPoint: NativePointFormatter): boolean => {
  const last = subpath.segments.at(-1)?.to;
  if (last === undefined || subpath.closed === false) {
    return false;
  }
  const [startX, startY] = formatPoint(subpath.start, yOffset);
  const [lastX, lastY] = formatPoint(last, yOffset);
  return lastX !== startX || lastY !== startY;
};

// The anchors of a subpath: on a closed one the last point lies on the start and is the same anchor, and on an open one both ends count, as in a save of open paths by Illustrator 31.0.1.
const anchorCount = (subpath: Subpath, yOffset: number, formatPoint: NativePointFormatter): number =>
  subpath.segments.length + (subpath.closed === false || needsClosingLine(subpath, yOffset, formatPoint) ? 1 : 0);

/** Writes a subpath's operators and, for a closed subpath, repeats the first point when its segments do not end there. */
const writeSubpath = (writer: NativeWriter, subpath: Subpath, yOffset: number, formatPoint: NativePointFormatter): void => {
  const [startX, startY] = formatPoint(subpath.start, yOffset);
  writer.line(`${startX} ${startY} m`);
  for (const segment of cubicSegments(subpath)) {
    const [x, y] = formatPoint(segment.to, yOffset);
    const smooth = segment.anchor === 'smooth';
    if (segment.kind === 'line') {
      writer.line(`${x} ${y} ${smooth ? 'l' : 'L'}`);
    } else {
      const [x1, y1] = formatPoint(segment.control1, yOffset);
      const [x2, y2] = formatPoint(segment.control2, yOffset);
      writer.line(`${x1} ${y1} ${x2} ${y2} ${x} ${y} ${smooth ? 'c' : 'C'}`);
    }
  }
  if (needsClosingLine(subpath, yOffset, formatPoint)) {
    writer.line(`${startX} ${startY} L`);
  }
};

/** The `XR` line selecting a fill rule. Illustrator 30.8.2 saves write `0 XR` on ordinary paths and `1 XR` only on a compound path, so `1` is taken to be the even-odd rule; no file using it has been opened in Illustrator. */
export const fillRuleLine = (rule: FillRule): string => (rule === 'evenodd' ? '1 XR' : '0 XR');

/**
 * Writes geometry as one native path object, or, for several subpaths, as a compound path: `*u`, one path object per subpath, then `*U`.
 * Illustrator 30.8.2 saves write `0 Ae` before `*u`, give every member its own anchor count and ending operator, and write the paint state once, on the first member.
 */
export const writeNativeGeometry = (writer: NativeWriter, geometry: PathGeometry, options: NativeGeometryOptions): void => {
  const compound = geometry.subpaths.length > 1;
  if (compound) {
    writer.line('0 Ae');
    writer.line('*u');
  }
  for (const [index, subpath] of geometry.subpaths.entries()) {
    writer.line(`${String(anchorCount(subpath, options.yOffset, options.formatPoint))} As`);
    if (index === 0) {
      options.writeState();
    }
    writeSubpath(writer, subpath, options.yOffset, options.formatPoint);
    for (const line of options.ending(subpath.closed ?? true)) {
      writer.line(line);
    }
  }
  if (compound) {
    writer.line('*U');
  }
};

const writePaint = (writer: NativeWriter, paint: Paint, channel: 'fill' | 'stroke'): void => {
  if (paint.kind === 'process') {
    writer.line(...paint.cmyk.map(component => formatNativeNumber(component)), channel === 'fill' ? 'k' : 'K');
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
  let operators: readonly [closed: string, open: string] = ['b', 'B'];
  if (item.fill === undefined) {
    operators = ['s', 'S'];
  } else if (item.stroke === undefined) {
    operators = ['f', 'F'];
  }
  const writeState = (): void => {
    if (item.fill !== undefined) {
      writer.line(item.fill.overprint === true ? '1 O' : '0 O');
      writePaint(writer, item.fill.paint, 'fill');
    }
    if (item.stroke !== undefined) {
      writer.line(item.stroke.overprint === true ? '1 R' : '0 R');
      writePaint(writer, item.stroke.paint, 'stroke');
    }
    writer.line('0 1 0 0 0 Xy');
    writer.line(strokeStyleLine(item.stroke));
    writer.line(fillRuleLine(rule));
  };
  writeNativeGeometry(writer, item.geometry, {
    yOffset: options.yOffset ?? 0,
    writeState,
    ending: closed => [closed ? operators[0] : operators[1]],
    formatPoint: options.formatPoint ?? createPointFormatter(),
  });
  if (options.fillRuleState !== undefined) {
    options.fillRuleState.value = rule;
  }
};
