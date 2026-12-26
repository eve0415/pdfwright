import type {
  Artboard,
  Bleed,
  DashPattern,
  Fill,
  FillRule,
  Gradient,
  GradientPaint,
  GradientStop,
  GradientStopColor,
  IllustratorDocument,
  Item,
  Layer,
  LineCap,
  LineJoin,
  Paint,
  ObjectTransparency,
  PathGeometry,
  PathItem,
  Point,
  ProcessSwatch,
  RasterItem,
  RasterMatrix,
  RasterPlacement,
  Segment,
  SpotColor,
  Stroke,
  Subpath,
} from '../model/illustratorDocument.ts';
import type { CodedBlendMode } from '../native/blendModeCodes.ts';
import type { GradientRamp } from '../native/gradientRamp.ts';
import type { NativeOrigin } from '../native/nativeOrigin.ts';
import type { LayerSpan, LineRecord, NativeOutline } from './nativeOutline.ts';
import type { NativeRecord, RasterPlanes } from './nativeTokenizer.ts';
import type { NativeWork } from './nativeWork.ts';
import type { RefusedNativeKind, SkipLog, SkippedNativeContent, UnsupportedNativeContent } from './skippedNativeContent.ts';
import type { Length, PdfDate } from '@pdfwright/core';

import { InvalidArgumentError, ParseError, UnsupportedFeatureError, pt, subtract } from '@pdfwright/core';

import { IllustratorParseError } from '../error/illustratorParseError.ts';
import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { ARTBOARD_LIMIT } from '../model/artboardPages.ts';
import { invertedSamples } from '../model/invertedSamples.ts';
import { swatchPlate } from '../model/processSwatch.ts';
import { singularMatrix } from '../model/rasterMatrix.ts';
import { sameAlternate } from '../model/spotAlternate.ts';
import { decodeSpotName, pageColorantBytes, spotNameKey } from '../model/spotName.ts';
import { DEFAULT_REGISTRATION_NAME, GROUP_NESTING_LIMIT, rasterWithoutArea } from '../model/validateDocument.ts';
import { blendModeOfCode } from '../native/blendModeCodes.ts';
import { formatNativeNumber, nativeFractionDigits } from '../native/formatNativeNumber.ts';
import { gradientRamp, canonicalLinear, radialRamp } from '../native/gradientRamp.ts';

import { clippedMessage } from './nativeMessage.ts';
import { ARRAY_KEY, POINT_KEY, outlineNative } from './nativeOutline.ts';
import { NativeScanner, matchLiteralLine, parseNativeLiteral, parseNativeLiteralBytes } from './nativeTokenizer.ts';
import { unboundedWork } from './nativeWork.ts';
import { skipLog } from './skippedNativeContent.ts';

export interface NativeReadResult {
  readonly document: IllustratorDocument<Uint8Array>;
  readonly nativeOrigin: NativeOrigin | undefined;
  readonly header: ReadonlyMap<string, string>;
  readonly unknownBlocks: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<SkippedNativeContent>;
}

interface Cursor {
  peek: () => NativeRecord | undefined;
  /** The record `ahead` records past the next one, for a look-ahead of a fixed few. */
  peekAhead: (ahead: number) => NativeRecord | undefined;
  /** The next record, which must be a line, and the lines after it up to the first record that is not one, read again as they are asked for and not kept. */
  linesAhead: () => Generator<LineRecord, void, undefined>;
  takeRecord: () => LineRecord;
  takeLine: () => string;
  takeData: () => RasterPlanes;
  done: () => boolean;
  /** Byte offset of the next record, or of the last record once every record is taken. */
  at: () => number;
  /** Converts a native x coordinate to the model's, undoing the first artboard's shift from the native origin. */
  modelX: (nativeX: number, offset: number) => number;
  /** Converts a native y coordinate to the model's, undoing the first artboard's shift from the native origin. */
  modelY: (nativeY: number, offset: number) => number;
  /** The first artboard's lower-left corner in native coordinates, which a model coordinate is measured from. */
  readonly corner: readonly [x: number, y: number];
  readonly work: NativeWork;
}

/** The native data and the count of what reading it does. */
interface NativeSource {
  readonly native: Uint8Array;
  readonly work: NativeWork;
}

const unsupported = (message: string, offset: number): UnsupportedFeatureError =>
  new UnsupportedFeatureError(`${clippedMessage(message)} at native byte ${String(offset)}`);

type ModelAxes = Pick<Cursor, 'modelX' | 'modelY' | 'corner'>;

// The charge of parsing one line of artwork, beside that of finding it: a line of a few numbers costs about as much as inflating a hundred bytes.
const LAYER_LINE_WEIGHT = 112;

// What the model keeps, in bytes as measured on V8 and rounded up: an object with its geometry, fill, stroke and place in the model, a line segment, a curve segment, and a spot definition or gradient stop with its place in the maps that compare them, beside its text.
const OBJECT_BYTES = 768;
const LINE_BYTES = 144;
const CURVE_BYTES = 288;
const SPOT_BYTES = 640;
const IDENTITY_BYTES = 160;
const DASH_LENGTH_BYTES = 16;

/** What reading a layer holds, in two parts that are given back at different times. */
interface LayerHeld {
  readonly work: NativeWork;
  /** What the items read so far hold: an item left out gives back what it added. */
  itemBytes: number;
  /** What the layer's state lines hold: the end of the layer gives it back, except the definitions that kept items use. */
  lineBytes: number;
}

const holdItem = (held: LayerHeld, bytes: number): void => {
  held.work.hold(bytes);
  held.itemBytes += bytes;
};

// Gives back what the items read since `itemBytes` was `mark` hold, once they are left out.
const releaseItems = (held: LayerHeld, mark: number): void => {
  held.work.release(held.itemBytes - mark);
  held.itemBytes = mark;
};

const holdLine = (held: LayerHeld, bytes: number): void => {
  held.work.hold(bytes);
  held.lineBytes += bytes;
};

// Holds the next record and the few looked at past it, and no more, so that a layer of any number of lines is read in the same memory.
const cursorFrom = ({ native, work }: NativeSource, { start, end }: LayerSpan, { modelX, modelY, corner }: ModelAxes): Cursor => {
  const scanner = new NativeScanner(native, work, start, end);
  const next: Array<NativeRecord> = [];
  let last = start;
  const peekAhead = (ahead: number): NativeRecord | undefined => {
    while (next.length <= ahead) {
      const record = scanner.next();
      if (record === undefined) {
        return undefined;
      }
      work.charge(LAYER_LINE_WEIGHT);
      next.push(record);
    }
    return next[ahead];
  };
  const at = (): number => peekAhead(0)?.offset ?? last;
  const take = (): NativeRecord | undefined => {
    last = at();
    return next.shift();
  };
  const takeRecord = (): LineRecord => {
    const record = take();
    if (record?.kind !== 'line') {
      throw unsupported('expected a native text line', last);
    }
    return record;
  };
  return {
    peek: () => peekAhead(0),
    peekAhead,
    *linesAhead() {
      if (peekAhead(0)?.kind !== 'line') {
        return;
      }
      const ahead = new NativeScanner(native, work, at(), end);
      for (let record = ahead.next(); record?.kind === 'line'; record = ahead.next()) {
        yield record;
      }
    },
    takeRecord,
    takeLine: () => takeRecord().text,
    takeData: () => {
      const record = take();
      if (record?.kind !== 'rasterData') {
        throw unsupported('expected a raster payload', last);
      }
      return record;
    },
    done: () => peekAhead(0) === undefined,
    at,
    modelX,
    modelY,
    corner,
    work,
  };
};

const peekLine = (cursor: Cursor): string | undefined => {
  const record = cursor.peek();
  return record?.kind === 'line' ? record.text : undefined;
};

const expectLine = (cursor: Cursor, expected: string): void => {
  const { text, offset } = cursor.takeRecord();
  if (text !== expected) {
    throw unsupported(`expected native line ${expected}, got ${text}`, offset);
  }
};

// A native number: a sign, digits with a decimal point among them, and an exponent, but none of the hexadecimal, octal and binary forms Number reads too.
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/u;

const real = (token: string | undefined, offset: number): number => {
  const value = Number(token);
  if (token === undefined || token === '' || !DECIMAL.test(token) || !Number.isFinite(value)) {
    throw new ParseError(clippedMessage(`expected a native number, got ${token ?? 'nothing'}`), offset);
  }
  return value === 0 ? 0 : value;
};

const numbers = (tokens: ReadonlyArray<string>, offset: number): Array<number> => tokens.map(token => real(token, offset));

const modelPoint = (cursor: Cursor, values: ReadonlyArray<number>, offset: number): Point => {
  const [x, y] = values;
  if (x === undefined || y === undefined) {
    throw new ParseError('native point is missing coordinates', offset);
  }
  return [cursor.modelX(x, offset), cursor.modelY(y, offset)];
};

const SEGMENT_OPERANDS = new Map([
  ['L', 2],
  ['l', 2],
  ['C', 6],
  ['c', 6],
  ['V', 4],
  ['v', 4],
  ['Y', 4],
  ['y', 4],
]);

// Illustrator writes a curve whose first control point lies on the current point with v (V at a corner anchor) and one whose second control point lies on its end with y (Y), as the PDF operators v and y do; ISO 32000-1:2008, 8.5.2.1, Table 59.
const parseSubpath = (cursor: Cursor, held: LayerHeld): Subpath => {
  const first = cursor.takeRecord();
  // One token more than a line of this kind holds is enough to refuse a longer one, whose tokens would otherwise all be kept.
  const firstTokens = first.text.split(' ', 4);
  if (firstTokens.length !== 3 || firstTokens.at(-1) !== 'm') {
    throw unsupported(`native path must start with m, got ${first.text}`, first.offset);
  }
  const start = modelPoint(cursor, numbers(firstTokens.slice(0, 2), first.offset), first.offset);
  const segments: Array<Segment> = [];
  let current = start;
  while (!cursor.done()) {
    const line = peekLine(cursor);
    // A line commented out with %_ is never a segment.
    if (line === undefined || line.startsWith('%')) {
      break;
    }
    const offset = cursor.at();
    const operator = line.slice(line.lastIndexOf(' ') + 1);
    const operands = SEGMENT_OPERANDS.get(operator);
    if (operands === undefined) {
      break;
    }
    const tokens = line.split(' ', operands + 2);
    // A segment line holds its operands and its operator and nothing else, so a second operator on the line is never dropped.
    if (tokens.length !== operands + 1) {
      throw unsupported(`unsupported native path segment ${line}`, offset);
    }
    holdItem(held, operands === 2 ? LINE_BYTES : CURVE_BYTES);
    const smooth = operator === operator.toLowerCase();
    let segment: Segment;
    if (operator === 'L' || operator === 'l') {
      segment = { kind: 'line', to: modelPoint(cursor, numbers(tokens.slice(0, 2), offset), offset), anchor: smooth ? 'smooth' : 'corner' };
    } else if (operator === 'C' || operator === 'c') {
      const coordinates = numbers(tokens.slice(0, 6), offset);
      segment = {
        kind: 'curve',
        control1: modelPoint(cursor, coordinates.slice(0, 2), offset),
        control2: modelPoint(cursor, coordinates.slice(2, 4), offset),
        to: modelPoint(cursor, coordinates.slice(4, 6), offset),
        anchor: smooth ? 'smooth' : 'corner',
      };
    } else {
      const coordinates = numbers(tokens.slice(0, 4), offset);
      const control = modelPoint(cursor, coordinates.slice(0, 2), offset);
      const to = modelPoint(cursor, coordinates.slice(2, 4), offset);
      const firstOnCurrent = operator === 'V' || operator === 'v';
      segment = {
        kind: 'curve',
        control1: firstOnCurrent ? current : control,
        control2: firstOnCurrent ? control : to,
        to,
        anchor: smooth ? 'smooth' : 'corner',
      };
    }
    cursor.takeLine();
    segments.push(segment);
    current = segment.to;
  }
  return { start, segments };
};

/** A construct the model cannot hold and, for a path, the drawing signature a compound path compares across its members. */
interface Unholdable {
  readonly skip: RefusedNativeKind;
  readonly description: string;
  readonly signature?: string;
}

/** The paint operators that set the fill; their capitalised forms set the stroke. */
const FILL_PAINTS: ReadonlySet<string> = new Set(['k', 'x', 'g', 'Xk', 'Xx', 'Xs']);

/** A native number as the exact decimal its token writes, 0.`digits` × 10^`point`, so that comparing or rounding it never passes through binary floating point and costs one pass over the token. */
interface Decimal {
  readonly negative: boolean;
  /** Empty for zero; otherwise without leading or trailing zeros. */
  readonly digits: string;
  readonly point: number;
}

const decimalOf = (token: string | undefined, offset: number, reason?: 'native-spot-operands'): Decimal => {
  const match = DECIMAL.exec(token ?? '');
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match ?? [];
  if (match === null || whole.length + fraction.length === 0 || !Number.isFinite(Number(token))) {
    const message = clippedMessage(`expected a finite native decimal number, got ${token ?? 'nothing'}`);
    throw reason === undefined ? new ParseError(message, offset) : new IllustratorParseError(message, offset, reason);
  }
  const all = `${whole}${fraction}`;
  let first = 0;
  while (first < all.length && all.charAt(first) === '0') {
    first++;
  }
  let last = all.length;
  while (last > first && all.charAt(last - 1) === '0') {
    last--;
  }
  const digits = all.slice(first, last);
  return { negative: sign === '-' && digits !== '', digits, point: whole.length - first + Number(exponent) };
};

// Whether the decimal is exactly the small whole number n.
const equalsInteger = ({ negative, digits, point }: Decimal, n: number): boolean => {
  if (n === 0) {
    return digits === '';
  }
  const text = String(n);
  return !negative && point === text.length && digits === text.replace(/0+$/u, '');
};

const outsideUnit = (decimal: Decimal): boolean => decimal.negative || (decimal.digits !== '' && decimal.point > 0 && !equalsInteger(decimal, 1));

// A number from 0 to 1. One that reads as 0 or 1 is checked on its decimal digits, so that a value just outside an endpoint cannot round onto it.
const unitOf = (token: string | undefined, offset: number, what: string): number => {
  const value = real(token, offset);
  if (!(value > 0 && value < 1) && outsideUnit(decimalOf(token, offset))) {
    throw new ParseError(`native ${what} is outside 0 to 1`, offset);
  }
  return value;
};

const notNegative = (token: string | undefined, offset: number, what: string): number => {
  const value = real(token, offset);
  if (value <= 0 && decimalOf(token, offset).negative) {
    throw new ParseError(`native ${what} is negative`, offset);
  }
  return value;
};

const cmykOf = (match: ReadonlyArray<string | undefined>, offset: number): readonly [number, number, number, number] => [
  unitOf(match[1], offset, 'CMYK component'),
  unitOf(match[2], offset, 'CMYK component'),
  unitOf(match[3], offset, 'CMYK component'),
  unitOf(match[4], offset, 'CMYK component'),
];

// The black of a gray level, 1 − level, rounded to ten fractional digits half to even, as formatNativeNumber writes a native number.
const blackOf = (level: Decimal, offset: number): number => {
  const { digits, point } = level;
  if (digits === '') {
    return 1;
  }
  if (outsideUnit(level)) {
    throw new ParseError('native gray level is outside 0 to 1', offset);
  }
  if (point > 0) {
    return 0;
  }
  // A level below 1e-11 leaves a black that rounds to 1.
  if (point <= -11) {
    return 1;
  }
  const fraction = `${'0'.repeat(-point)}${digits}`;
  const kept = 10_000_000_000 - Number(fraction.slice(0, 10).padEnd(10, '0'));
  const rest = fraction.slice(10);
  // 1 − level is kept − 0.rest in units of 1e-10: it rounds to kept below a half, to kept − 1 above one, and to the even of the two at a half.
  let units = kept;
  if (rest !== '' && (rest.charAt(0) > '5' || (rest.charAt(0) === '5' && (rest.length > 1 || kept % 2 === 1)))) {
    units = kept - 1;
  }
  return Number(formatNativeNumber({ numerator: BigInt(units), denominator: 10_000_000_000n }));
};

// The lines that hold a PostScript literal string, each as what comes before the string and what comes after it, so that a name never runs into a second command on its line.
const SPOT_PAINT = [/^(\S+) (\S+) (\S+) (\S+) /u, /^ (\S+) [xX]$/u] as const;
const NAMED_PAINT = [/^(\S+) (\S+) (\S+) (\S+) /u, /^ (\S+) (\S+) X[kK]$/u] as const;
const CUSTOM_PAINT = [/^(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) /u, /^ (\S+) (\S+) X[xX]$/u] as const;
const REGISTRATION_PAINT = [/^(\S+) (\S+) (\S+) (\S+) /u, /^ (\S+) X[sS]$/u] as const;

const readSpotName = (literal: string, offset: number): Pick<SpotColor, 'name' | 'nameBytes'> => decodeSpotName(parseNativeLiteralBytes(literal, offset));

// Check the decimal before conversion to a number so values immediately outside an endpoint cannot round onto it.
const spotUnit = (token: string | undefined, offset: number): number => {
  const decimal = decimalOf(token, offset, 'native-spot-operands');
  if (outsideUnit(decimal)) {
    throw new IllustratorParseError('native RGB spot component or tint is outside 0 to 1', offset, 'native-spot-range');
  }
  return Number(token) || 0;
};

const readRgbSpot = ({ text, offset }: LineRecord): Paint => {
  const custom = matchLiteralLine(text, ...CUSTOM_PAINT);
  if (custom === undefined) {
    throw new IllustratorParseError('expected seven components, a name, a tint and a flag in native RGB spot paint', offset, 'native-spot-operands');
  }
  const nativeCmyk = [spotUnit(custom[1], offset), spotUnit(custom[2], offset), spotUnit(custom[3], offset), spotUnit(custom[4], offset)] as const;
  const components = [spotUnit(custom[5], offset), spotUnit(custom[6], offset), spotUnit(custom[7], offset)] as const;
  const name = readSpotName(custom[8] ?? '', offset);
  const inverseTint = spotUnit(custom[9], offset);
  // Flag 1 selects the RGB alternate. The ink tint is the complement of the native operand, as for the CMYK spot operators.
  if (!equalsInteger(decimalOf(custom[10], offset, 'native-spot-operands'), 1)) {
    throw unsupported(`unsupported native spot colour ${text}`, offset);
  }
  return { kind: 'spot', spot: { ...name, alternate: { space: 'rgb', components, nativeCmyk } }, tint: 1 - inverseTint };
};

/** The registration swatch the native copy names, which Illustrator localizes, as the bytes of its first registration paint, and the spots and process swatches retained so far, which share its names, with the offsets of their definitions. */
interface RegistrationNames {
  first: { readonly key: string; readonly name: string } | undefined;
  /** Whether a retained path paints registration. */
  painted: boolean;
  readonly keptSpots: Map<SpotColor, number>;
  readonly keptSwatches: Map<ProcessSwatch, number>;
  /** The gradient definitions retained art fills with, whose spots are checked and kept once, however many paths and layers use them. */
  readonly keptGradients: Set<GradientRead>;
}

// Registration: the CMYK components 1 1 1 1, the name of the registration swatch and a tint counted down from full ink, as the spot operators count it, in the colorant All on the page (ISO 32000-1:2008, 8.6.6.4). Illustrator has one registration swatch, so every registration paint names it alike.
const readRegistration = ({ text, offset }: LineRecord, names: RegistrationNames): Paint => {
  const registration = matchLiteralLine(text, ...REGISTRATION_PAINT);
  if (registration === undefined) {
    throw unsupported(`unsupported native paint ${text}`, offset);
  }
  if (![1, 2, 3, 4].every(index => equalsInteger(decimalOf(registration[index], offset), 1))) {
    throw unsupported(`unsupported native registration colour ${text}`, offset);
  }
  const bytes = parseNativeLiteralBytes(registration[5] ?? '', offset);
  const tint = 1 - spotUnit(registration[6], offset);
  const key = spotNameKey(bytes);
  if (names.first !== undefined && names.first.key !== key) {
    throw new IllustratorParseError('native registration paints name two registration swatches', offset, 'native-spot-identity');
  }
  if (names.first === undefined) {
    const { name, nameBytes } = decodeSpotName(bytes);
    if (name === '' || nameBytes !== undefined) {
      throw unsupported(`native registration name ${registration[5] ?? ''} is not UTF-8 text the model can hold`, offset);
    }
    names.first = { key, name };
  }
  return { kind: 'registration', tint };
};

const parsePaint = ({ text, offset }: LineRecord): Paint => {
  const process = /^(\S+) (\S+) (\S+) (\S+) [kK]$/u.exec(text);
  if (process !== null) {
    return { kind: 'process', cmyk: cmykOf(process, offset) };
  }
  // A gray level v, from 0 for black to 1 for white (ISO 32000-1:2008, 8.6.4.2), is the process black 1 − v with no cyan, magenta or yellow (10.3.3).
  const gray = /^(\S+) [gG]$/u.exec(text);
  if (gray !== null) {
    return { kind: 'process', cmyk: [0, 0, 0, blackOf(decimalOf(gray[1], offset), offset)] };
  }
  const spot = matchLiteralLine(text, ...SPOT_PAINT);
  if (spot !== undefined) {
    const color: SpotColor = { ...readSpotName(spot[5] ?? '', offset), alternate: { space: 'cmyk', components: cmykOf(spot, offset) } };
    return { kind: 'spot', spot: color, tint: 1 - unitOf(spot[6], offset, 'spot tint') };
  }
  // A named process colour: its CMYK components, its name, then two numbers. As observed in files saved by Illustrator 28 to 31, both numbers are 0 and the page paints the components in DeviceCMYK without naming a colorant; what either paints when it is not 0 is not known, so such a line is refused.
  const named = matchLiteralLine(text, ...NAMED_PAINT);
  if (named !== undefined) {
    const cmyk = cmykOf(named, offset);
    parseNativeLiteral(named[5] ?? '', offset);
    if (!equalsInteger(decimalOf(named[6], offset), 0) || !equalsInteger(decimalOf(named[7], offset), 0)) {
      throw unsupported(`unsupported native named process colour ${text}`, offset);
    }
    return { kind: 'process', cmyk };
  }
  throw unsupported(`unsupported native paint ${text}`, offset);
};

/** A gradient definition as read: its name, its stops in ramp order, and the offset of the line that defines each spot stop. */
interface GradientRead {
  readonly kind: 'linear' | 'radial';
  readonly name: string;
  readonly stops: ReadonlyArray<GradientStop>;
  readonly spotOffsets: ReadonlyArray<readonly [SpotColor, number]>;
}

/** The setup section's gradient definitions, each read when a path first uses it. */
interface GradientLibrary {
  /** The definition named by the literal bytes `bytes`, refused at `offset` when the setup section holds none or several. */
  readonly definition: (bytes: Uint8Array, offset: number) => GradientRead;
  /** Whether a path has used every definition the setup section holds. */
  readonly allUsed: () => boolean;
}

const GRADIENT_DEFINITION = [/^/u, /^ (\S+) (\S+) Bd$/u] as const;
// A stop: its colour, the colour type (1 process, 3 a spot with its CMYK alternate), two operands that are 1 6 in the form written, and the midpoint and ramp point as percentages; the line ends in a comment, %_BS, and a twin commented out with %_ that ends in Bs follows it.
const PROCESS_STOP = /^(\S+) (\S+) (\S+) (\S+) 1 (\S+) (\S+) (\S+) (\S+) %_BS$/u;
const SPOT_STOP = [/^(\S+) (\S+) (\S+) (\S+) /u, /^ (\S+) 3 (\S+) (\S+) (\S+) (\S+) %_BS$/u] as const;
// The twin of a spot stop with an RGB alternate: the CMYK components, then the RGB ones, the name, the tint and the types 1 4, as the RGB spot paint operator Xx gives its alternate with its flag 1.
const RGB_SPOT_TWIN = [/^%_(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) /u, /^ (\S+) 1 4 (\S+) (\S+) (\S+) (\S+) Bs$/u] as const;

// The twin a stop line has when it repeats the line itself.
const sameTwin = (line: string): string => `%_${line.slice(0, -' %_BS'.length)} Bs`;

interface StopRead {
  readonly color: GradientStopColor;
  readonly midpoint: number;
  readonly offset: number;
  readonly at: number;
}

// A percentage the model holds as a fraction, refused outside `low` to `high`.
const fractionOf = (percent: number, low: number, high: number, offset: number, what: string): number => {
  if (!(percent >= low && percent <= high)) {
    throw unsupported(`native gradient stop ${what} ${String(percent)} is outside ${String(low)} to ${String(high)}`, offset);
  }
  return percent / 100;
};

// Adobe Illustrator File Format Specification (1998): Bs gives one stop of a gradient's ramp; the operands read here are the form the native writer writes, and any other is refused.
const readStop = (first: LineRecord, twin: LineRecord): StopRead => {
  const { text, offset } = first;
  const ends = (operands: ReadonlyArray<string | undefined>): void => {
    if (operands[0] !== '1' || operands[1] !== '6') {
      throw unsupported(`unsupported native gradient stop operands in ${text}`, offset);
    }
  };
  const process = PROCESS_STOP.exec(text);
  if (process !== null) {
    if (twin.text !== sameTwin(text)) {
      throw unsupported('native gradient stop and its twin disagree', twin.offset);
    }
    ends([process[5], process[6]]);
    return { color: { kind: 'process', cmyk: cmykOf(process, offset) }, midpoint: real(process[7], offset), offset: real(process[8], offset), at: offset };
  }
  const spot = matchLiteralLine(text, ...SPOT_STOP);
  if (spot === undefined) {
    throw unsupported(`unsupported native gradient stop ${text}`, offset);
  }
  ends([spot[7], spot[8]]);
  const ramp = { midpoint: real(spot[9], offset), offset: real(spot[10], offset), at: offset };
  const name = readSpotName(spot[5] ?? '', offset);
  if (twin.text === sameTwin(text)) {
    const color: SpotColor = { ...name, alternate: { space: 'cmyk', components: cmykOf(spot, offset) } };
    return { color: { kind: 'spot', spot: color, tint: 1 - unitOf(spot[6], offset, 'spot tint') }, ...ramp };
  }
  const rgb = matchLiteralLine(twin.text, ...RGB_SPOT_TWIN);
  // The twin repeats the line's CMYK components, name, tint and ramp numbers token for token.
  if (
    rgb === undefined ||
    ![1, 2, 3, 4].every(index => rgb[index] === spot[index]) ||
    rgb[8] !== spot[5] ||
    rgb[9] !== spot[6] ||
    [10, 11, 12, 13].some(index => rgb[index] !== spot[index - 3])
  ) {
    throw unsupported('native gradient stop and its twin disagree', twin.offset);
  }
  const nativeCmyk = [spotUnit(rgb[1], twin.offset), spotUnit(rgb[2], twin.offset), spotUnit(rgb[3], twin.offset), spotUnit(rgb[4], twin.offset)] as const;
  const components = [spotUnit(rgb[5], twin.offset), spotUnit(rgb[6], twin.offset), spotUnit(rgb[7], twin.offset)] as const;
  const color: SpotColor = { ...name, alternate: { space: 'rgb', components, nativeCmyk } };
  return { color: { kind: 'spot', spot: color, tint: 1 - spotUnit(rgb[9], twin.offset) }, ...ramp };
};

// Files saved by Illustrator 28 to 31 list type 0 stops backwards and type 1 stops from the centre out.
// Reads the definition whose %AI5_BeginGradient line starts at `begin`; `last` is the offset of the native data's last record.
const readGradientDefinition = ({ native, work }: NativeSource, begin: number, bytes: Uint8Array, last: number): GradientRead => {
  const scanner = new NativeScanner(native, work, begin);
  const take = (): LineRecord => {
    work.charge(LAYER_LINE_WEIGHT);
    const record = scanner.next();
    if (record?.kind !== 'line') {
      throw unsupported('native gradient definition is unterminated', record?.offset ?? last);
    }
    return record;
  };
  take();
  const head = take();
  const definition = matchLiteralLine(head.text, ...GRADIENT_DEFINITION);
  if (definition === undefined || spotNameKey(parseNativeLiteralBytes(definition[1] ?? '', head.offset)) !== spotNameKey(bytes)) {
    throw unsupported(`unsupported native gradient definition ${head.text}`, head.offset);
  }
  if (definition[2] !== '0' && definition[2] !== '1') {
    throw unsupported(`unsupported native gradient type ${definition[2] ?? ''}`, head.offset);
  }
  const count = Number(definition[3]);
  if (!/^\d+$/u.test(definition[3] ?? '') || count < 2) {
    throw unsupported(`unsupported native gradient stop count ${definition[3] ?? ''}`, head.offset);
  }
  const open = take();
  if (open.text !== '[') {
    throw unsupported(`expected native line [, got ${open.text}`, open.offset);
  }
  const written: Array<StopRead> = [];
  for (let line = take(); line.text !== 'BD'; line = take()) {
    if (written.length === count) {
      throw unsupported(`native gradient holds more than its ${String(count)} stops`, line.offset);
    }
    work.hold(SPOT_BYTES + 4 * line.text.length);
    written.push(readStop(line, take()));
  }
  if (written.length !== count) {
    throw unsupported(`native gradient holds ${String(written.length)} of its ${String(count)} stops`, head.offset);
  }
  const end = take();
  if (end.text !== '%AI5_EndGradient') {
    throw unsupported(`expected native line %AI5_EndGradient, got ${end.text}`, end.offset);
  }
  const { name, nameBytes } = decodeSpotName(bytes);
  if (name === '' || nameBytes !== undefined) {
    throw unsupported('native gradient name is not UTF-8 text the model can hold', head.offset);
  }
  const kind = definition[2] === '0' ? 'linear' : 'radial';
  const ramp = kind === 'linear' ? written.toReversed() : written;
  const stops: Array<GradientStop> = [];
  let previous = 0;
  for (const [position, { color, midpoint, offset, at }] of ramp.entries()) {
    const point = fractionOf(offset, 0, 100, at, 'ramp point');
    if (point < previous) {
      throw unsupported('native gradient stops do not rise along the ramp', at);
    }
    previous = point;
    if (position < ramp.length - 1) {
      stops.push({ offset: point, midpoint: fractionOf(midpoint, 13, 87, at, 'midpoint'), color });
    } else if (midpoint === 50) {
      // The last stop's line carries a midpoint no span uses, which the model does not hold and the native copy writes as 50.
      stops.push({ offset: point, color });
    } else {
      throw unsupported(`native gradient last stop midpoint ${String(midpoint)} is not 50`, at);
    }
  }
  const spotOffsets = ramp.flatMap(({ color, at }) => (color.kind === 'spot' ? [[color.spot, at] as const] : []));
  return { kind, name, stops, spotOffsets };
};

const gradientLibrary = (source: NativeSource, { gradients: found, last }: NativeOutline): GradientLibrary => {
  const read = new Map<string, GradientRead>();
  return {
    definition: (bytes, offset) => {
      const key = spotNameKey(bytes);
      const known = read.get(key);
      if (known !== undefined) {
        return known;
      }
      const begin = found.get(key);
      if (begin === undefined || begin === 'several') {
        throw unsupported(begin === undefined ? 'native gradient has no definition' : 'native gradient has several definitions', offset);
      }
      const definition = readGradientDefinition(source, begin, bytes, last);
      read.set(key, definition);
      return definition;
    },
    allUsed: () => read.size === found.size,
  };
};

const GRADIENT_INSTANCE = [/^1 /u, /^ (\S+) 0 (\S+) (\S+) 1 0 0 1 0 0 1 Bg$/u] as const;
const GRADIENT_MATRIX = /^(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (Xm|Bm)$/u;

/** The lines that paint a gradient path, including the zero highlight of a radial gradient. */
interface GradientLines {
  readonly radial: boolean;
  readonly bg: LineRecord;
  readonly xm: LineRecord;
}

// The absolute corner lies on the start line. Regenerate both lines to reject unsupported placements even when the direction agrees.
const readGradientFill = (
  cursor: Cursor,
  subpath: Subpath,
  { radial, bg, xm }: GradientLines,
  library: GradientLibrary,
): { readonly paint: GradientPaint; readonly gradient: GradientRead } => {
  const instance = matchLiteralLine(bg.text, ...GRADIENT_INSTANCE);
  if (instance === undefined) {
    throw unsupported(`unsupported native gradient instance ${bg.text}`, bg.offset);
  }
  const gradient = library.definition(parseNativeLiteralBytes(instance[1] ?? '', bg.offset), bg.offset);
  const matrix = GRADIENT_MATRIX.exec(xm.text);
  if (matrix === null || matrix[7] !== (radial ? 'Bm' : 'Xm') || radial !== (gradient.kind === 'radial')) {
    throw unsupported('unsupported native gradient matrix', xm.offset);
  }
  const [a = 0, b = 0, , , e = 0, f = 0] = numbers(matrix.slice(1, 7), xm.offset);
  if (a === 0 && b === 0) {
    throw unsupported('empty native gradient matrix', xm.offset);
  }
  const corner = [cursor.modelX(e, xm.offset), cursor.modelY(f, xm.offset)] as const;
  const { stops, name } = gradient;
  let value: Gradient;
  let ramp: GradientRamp | undefined;
  try {
    if (radial) {
      const shape = { kind: 'radial', center: corner, radius: a } as const;
      value = { shape, stops, name };
      ramp = radialRamp(subpath, shape, cursor.corner);
    } else {
      const shape = canonicalLinear(corner, [a, b]);
      value = { shape, stops, name };
      ramp = gradientRamp(subpath, shape.start, shape.end, cursor.corner);
    }
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      throw new ParseError('native gradient ramp is out of range', xm.offset);
    }
    if (error instanceof UnsupportedFeatureError) {
      throw unsupported('unsupported native radial centre', xm.offset);
    }
    throw error;
  }
  if (ramp === undefined) {
    throw unsupported('native gradient has no positive extent', bg.offset);
  }
  if (`${instance[2] ?? ''} 0 ${instance[3] ?? ''} ${instance[4] ?? ''} 1 0 0 1 0 0 1 Bg` !== ramp.bg) {
    throw unsupported(`native gradient instance ${bg.text} is not the one its ramp gives`, bg.offset);
  }
  if (xm.text !== ramp.xm) {
    throw unsupported(`native gradient matrix ${xm.text} is not the one its ramp gives`, xm.offset);
  }
  return { paint: { kind: 'gradient', gradient: value }, gradient };
};

/** A paint or transparency line as read, with an identity that every line of an equal value shares, so that state compares without comparing colorant names. */
interface Tagged<T> {
  readonly value: T;
  readonly id: number;
}

type Transparency =
  | { readonly kind: 'neutral' }
  | { readonly kind: 'object'; readonly transparency: ObjectTransparency }
  | { readonly kind: 'other'; readonly line: string };

/** The paint, stroke and transparency state a painting operator uses. Each value is unset at the start of a layer, and an operator that uses an unset value is refused. */
interface GraphicState {
  fill: Tagged<Paint> | undefined;
  stroke: Tagged<Paint> | undefined;
  overprintFill: boolean | undefined;
  overprintStroke: boolean | undefined;
  strokeWidth: number | undefined;
  cap: LineCap | undefined;
  join: LineJoin | undefined;
  miterLimit: number | undefined;
  dash: Tagged<DashPattern> | undefined;
  transparency: Tagged<Transparency> | undefined;
}

type GraphicKey = keyof GraphicState;

const GRAPHIC_KEYS = [
  'fill',
  'stroke',
  'overprintFill',
  'overprintStroke',
  'strokeWidth',
  'cap',
  'join',
  'miterLimit',
  'dash',
  'transparency',
] as const satisfies Array<GraphicKey>;

/** The offset of the line that defines a colour, and what a kept item that uses the colour holds of it. */
interface Definition {
  readonly offset: number;
  readonly bytes: number;
}

/**
 * The state one layer's native lines set. Groups and compound paths keep the state last set by their items. A clipping group's `Q` keeps the last fill rule and can leave other values ambiguous when the state at `q` differs. The neutral transparency first set inside a clipping group stays in effect when there was no earlier transparency to restore. Each layer starts with its own unset state.
 */
interface LayerState extends LayerHeld {
  readonly graphic: GraphicState;
  lock: boolean;
  /** Set by an item-level `1 Xw` and cleared by `0 Xw`: an object that starts while it is set, or a path that has it set between its anchor count and its first point, is hidden. */
  hidden: boolean;
  /** Whether the end of the object read last was followed by a state line other than an art dictionary that belongs to no object. */
  loose: boolean;
  /** Whether the object read last ended with a named appearance. */
  named: boolean;
  fillRule: FillRule | undefined;
  /** The graphic state at each open `q` and the values ambiguous there, innermost last. */
  readonly saved: Array<{ readonly graphic: GraphicState; readonly ambiguous: ReadonlySet<GraphicKey> }>;
  readonly ambiguous: Set<GraphicKey>;
  /** The identity given to each paint and transparency line text. */
  readonly identities: Map<string, number>;
  /** The dash pattern read first with each text, which every path stroked with an equal one shares. */
  readonly dashes: Map<string, Tagged<DashPattern>>;
  /** Spot paint definitions, in native line order, with each gradient a path uses standing for the spots of its stops. */
  readonly spots: Map<SpotColor | GradientRead, Definition>;
  /** The raster declarations of the process swatches rasters tint. */
  readonly swatches: Map<ProcessSwatch, Definition>;
  /** The registration name and the names it shares, for the whole native copy. */
  readonly registration: RegistrationNames;
  /** The setup section's gradient definitions, for the whole native copy. */
  readonly gradients: GradientLibrary;
  /** The transparency line other than the neutral one that set the transparency in effect when no object has used it yet. */
  unusedTransparency: LineRecord | undefined;
  /** A clipping group with opacity adds an ordinary group to the model, so the layer needs a second depth check. */
  wrapsClip: boolean;
  /** The native opening offset of each group kept in the layer. */
  readonly groupOffsets: WeakMap<Item<Uint8Array>, number>;
}

const initialLayerState = (lock: boolean, registration: RegistrationNames, gradients: GradientLibrary, work: NativeWork): LayerState => ({
  graphic: {
    fill: undefined,
    stroke: undefined,
    overprintFill: undefined,
    overprintStroke: undefined,
    strokeWidth: undefined,
    cap: undefined,
    join: undefined,
    miterLimit: undefined,
    dash: undefined,
    transparency: undefined,
  },
  lock,
  hidden: false,
  loose: false,
  named: false,
  fillRule: undefined,
  saved: [],
  ambiguous: new Set(),
  identities: new Map(),
  dashes: new Map(),
  spots: new Map(),
  swatches: new Map(),
  registration,
  gradients,
  unusedTransparency: undefined,
  wrapsClip: false,
  groupOffsets: new WeakMap(),
  work,
  itemBytes: 0,
  lineBytes: 0,
});

const tagged = <T>(state: LayerState, text: string, value: T): Tagged<T> => {
  const known = state.identities.get(text);
  const id = known ?? state.identities.size;
  if (known === undefined) {
    holdLine(state, IDENTITY_BYTES + 2 * text.length);
    state.identities.set(text, id);
  }
  return { value, id };
};

// Paths under equal dash lines share one pattern, so that an array of many lengths is kept once.
const taggedDash = (state: LayerState, dash: DashPattern): Tagged<DashPattern> => {
  const text = JSON.stringify(dash);
  const known = state.dashes.get(text);
  if (known !== undefined) {
    return known;
  }
  holdLine(state, IDENTITY_BYTES + 2 * text.length + DASH_LENGTH_BYTES * dash.array.length);
  const first = { value: dash, id: state.dashes.size };
  state.dashes.set(text, first);
  return first;
};

const colorDefinition = (state: LayerState, { text, offset }: LineRecord): Definition => {
  const bytes = SPOT_BYTES + 4 * text.length;
  holdLine(state, bytes);
  return { offset, bytes };
};

const setGraphic = <K extends GraphicKey>(state: LayerState, key: K, value: GraphicState[K]): void => {
  state.graphic[key] = value;
  state.ambiguous.delete(key);
};

// A value that compares in constant time: the identity of a paint, dash or transparency line, or the value itself.
const identityOf = (graphic: GraphicState, key: GraphicKey): number | string | boolean | undefined => {
  const value = graphic[key];
  return typeof value === 'object' ? value.id : value;
};

const closeClipState = (state: LayerState): void => {
  const saved = state.saved.pop();
  if (saved === undefined) {
    return;
  }
  // A value ambiguous at q stays ambiguous, since Q may restore it.
  for (const key of GRAPHIC_KEYS) {
    // The first neutral Xy can be shared by later clipping groups: the page paints their objects with full alpha and Normal blending.
    const firstNeutral = key === 'transparency' && saved.graphic.transparency === undefined && state.graphic.transparency?.value.kind === 'neutral';
    if (saved.ambiguous.has(key) || (!firstNeutral && identityOf(saved.graphic, key) !== identityOf(state.graphic, key))) {
      state.ambiguous.add(key);
    }
  }
};

// The value a painting operator uses, refused when it is unset or ambiguous.
const used = <K extends GraphicKey>(state: LayerState, key: K, offset: number): NonNullable<GraphicState[K]> => {
  const value = state.graphic[key];
  if (key === 'transparency') {
    state.unusedTransparency = undefined;
  }
  if (state.ambiguous.has(key)) {
    throw unsupported(`native ${key} state was last set inside a clipping group that has ended`, offset);
  }
  if (value === undefined) {
    throw unsupported(`native ${key} state is not set in its layer`, offset);
  }
  return value;
};

const usedFillRule = (state: LayerState, offset: number): FillRule => {
  if (state.fillRule === undefined) {
    throw unsupported('native fill rule is not set in its layer', offset);
  }
  return state.fillRule;
};

const fillRuleOf = (line: string): FillRule | undefined => {
  if (line === '0 XR') {
    return 'nonzero';
  }
  if (line === '1 XR') {
    return 'evenodd';
  }
  return undefined;
};

// A stroke style line sets any of the line cap (J), line join (j), line width (w), miter limit (M) and dash pattern (d), in that order, as observed in files saved by Illustrator 28 to 31; the PostScript operators of the same names, whose operands any white space separates.
const STYLE_ENTRY = /(\S+)\s+([JjwM])(?:\s+|$)|\[([^\]]*)\]\s*(\S+)\s+d(?:\s+|$)/uy;

// ISO 32000-1:2008, 8.4.3.3 and 8.4.3.4: line cap and line join styles 0, 1 and 2.
const LINE_CAPS = ['butt', 'round', 'projecting'] as const satisfies Array<LineCap>;
const LINE_JOINS = ['miter', 'round', 'bevel'] as const satisfies Array<LineJoin>;

const styleIndex = (value: Decimal, name: string, offset: number): 0 | 1 | 2 => {
  for (const index of [0, 1, 2] as const) {
    if (equalsInteger(value, index)) {
      return index;
    }
  }
  throw new ParseError(`native line ${name} style is not 0, 1 or 2`, offset);
};

// ISO 32000-1:2008, 8.4.3.6: the dash lengths are not negative and not all 0, and an empty array paints a solid line, whatever the phase, so it is read with phase 0.
const dashOf = (lengths: string, phaseToken: string | undefined, offset: number): DashPattern => {
  decimalOf(phaseToken, offset);
  const phase = real(phaseToken, offset);
  const array: Array<number> = [];
  let allZero = true;
  // The tokens are read one at a time, so that a line of any number of them keeps only their values.
  for (const [token] of lengths.matchAll(/\S+/gu)) {
    const { negative, digits } = decimalOf(token, offset);
    if (negative) {
      throw new ParseError('native dash lengths are negative or all 0', offset);
    }
    allZero &&= digits === '';
    array.push(real(token, offset));
  }
  if (allZero && array.length > 0) {
    throw new ParseError('native dash lengths are negative or all 0', offset);
  }
  return array.length === 0 ? { array, phase: 0 } : { array, phase };
};

const applyStyleLine = ({ text, offset }: LineRecord, state: LayerState): boolean => {
  // An entry later on the line replaces an earlier one of its operator, so that a line of any number of them keeps one of each.
  const entries = new Map<string, () => void>();
  STYLE_ENTRY.lastIndex = 0;
  while (STYLE_ENTRY.lastIndex < text.length) {
    const match = STYLE_ENTRY.exec(text);
    if (match === null) {
      return false;
    }
    const [, value, operator, lengths, phase] = match;
    if (operator === undefined) {
      const dash = dashOf(lengths ?? '', phase, offset);
      entries.set('d', () => {
        setGraphic(state, 'dash', taggedDash(state, dash));
      });
      continue;
    }
    const decimal = decimalOf(value, offset);
    if (operator === 'J') {
      const cap = LINE_CAPS[styleIndex(decimal, 'cap', offset)];
      entries.set(operator, () => {
        setGraphic(state, 'cap', cap);
      });
    } else if (operator === 'j') {
      const join = LINE_JOINS[styleIndex(decimal, 'join', offset)];
      entries.set(operator, () => {
        setGraphic(state, 'join', join);
      });
    } else if (operator === 'M') {
      // ISO 32000-1:2008, 8.4.3.5: a miter limit is at least 1.
      if (decimal.negative || decimal.digits === '' || decimal.point < 1) {
        throw new ParseError('native miter limit is below 1', offset);
      }
      const limit = real(value, offset);
      entries.set(operator, () => {
        setGraphic(state, 'miterLimit', limit);
      });
    } else {
      const width = notNegative(value, offset, 'stroke width');
      entries.set(operator, () => {
        setGraphic(state, 'strokeWidth', width);
      });
    }
  }
  for (const apply of entries.values()) {
    apply();
  }
  return entries.size > 0;
};

// Files saved by Illustrator 28 to 31 use a decimal blend code from 0 through 15 (ISO 32000-1:2008, 11.3.5).
const TRANSPARENCY_LINE = /^(?:[0-9]|1[0-5]) (\S+) (\S+) (\S+) (\S+) Xy$/u;
const CLIP_OR_LAYER_OPACITY = /^0 (\S+) 0 2 0 Xy$/u;
// The layer trailer's transparency line under any blend mode code, so that the layer's own line ends the layer's items whatever its code.
const LAYER_TRANSPARENCY = /^(?:[0-9]|1[0-5]) \S+ 0 2 0 Xy$/u;
// A clipping group's and a group's own transparency line under a blend mode code other than 0, in the shape the writer gives their opacity.
const CLIP_BLEND = /^(?:[1-9]|1[0-5]) \S+ 0 2 0 Xy$/u;
const GROUP_BLEND = /^(?:[1-9]|1[0-5]) \S+ [01] 0 0 Xy$/u;

const transparencyOf = ({ text, offset }: LineRecord): Transparency => {
  const [code, alpha, third, fourth, shape] = text.split(' ');
  const blendMode = blendModeOfCode(Number(code));
  const opacity = real(alpha, offset);
  if (blendMode === undefined || third !== '0' || fourth !== '0' || (shape !== '0' && shape !== '1') || opacity < 0 || opacity > 1) {
    return { kind: 'other', line: text };
  }
  const alphaIsShape = shape === '1';
  if (blendMode === 'Normal' && opacity === 1 && !alphaIsShape) {
    return { kind: 'neutral' };
  }
  return { kind: 'object', transparency: { opacity, blendMode, alphaIsShape } };
};

const objectState = (value: Transparency): Pick<PathItem, 'transparency'> => (value.kind === 'object' ? { transparency: value.transparency } : {});

const skipArtDictionary = (cursor: Cursor): void => {
  expectLine(cursor, '%_/ArtDictionary :');
  while (!cursor.done() && peekLine(cursor) !== '%_;') {
    // Every line of an art dictionary is a comment, so a line that is not one would be artwork.
    const { text, offset } = cursor.takeRecord();
    if (!text.startsWith('%')) {
      throw unsupported(`native art dictionary holds the line ${text}`, offset);
    }
  }
  expectLine(cursor, '%_;');
  expectLine(cursor, '%_');
};

// A named appearance: a number, then one non-empty PostScript literal string, then XW, so that a second command on the line is never taken as part of the name.
const NAMED_APPEARANCE = [/^\d+ /u, /^ XW$/u] as const;

const isNamedAppearance = (line: string): boolean => {
  const appearance = matchLiteralLine(line, ...NAMED_APPEARANCE);
  return appearance !== undefined && appearance[1] !== '()';
};

// The text a paint shares with every equal one. JSON gives each byte of nameBytes a key of its own, many characters long, so such a name, which its bytes determine, is given as text.
const paintIdentity = (paint: Paint): string =>
  paint.kind === 'spot' && paint.spot.nameBytes !== undefined
    ? `bytes ${spotNameKey(paint.spot.nameBytes)} ${JSON.stringify([paint.spot.alternate, paint.tint])}`
    : JSON.stringify(paint);

// Reads one line that sets state and reports whether it did; any other line is left unread.
const consumeStateLine = (cursor: Cursor, state: LayerState): boolean => {
  const line = peekLine(cursor);
  if (line === undefined) {
    return false;
  }
  const offset = cursor.at();
  if (line === '%_/ArtDictionary :') {
    skipArtDictionary(cursor);
    return true;
  }
  // A line commented out with %_, such as a copy of art an appearance replaces, sets no state.
  if (line.startsWith('%')) {
    return false;
  }
  if (line === '0 A' || line === '1 A') {
    state.lock = cursor.takeLine() === '1 A';
    return true;
  }
  // Ap and D change neither the model nor the painted page: D is the direction flag of a compound path member, which keeps the direction its points give it.
  if (/^[01] (?:Ap|D)$/u.test(line)) {
    cursor.takeLine();
    return true;
  }
  if (line === '0 Xw' || line === '1 Xw') {
    state.hidden = cursor.takeLine() === '1 Xw';
    return true;
  }
  if (/^[01] [OR]$/u.test(line)) {
    setGraphic(state, line.endsWith('O') ? 'overprintFill' : 'overprintStroke', cursor.takeLine().startsWith('1'));
    return true;
  }
  const rule = fillRuleOf(line);
  if (rule !== undefined) {
    cursor.takeLine();
    state.fillRule = rule;
    return true;
  }
  const paintOperator = /(?:^| )(X[xX])$| (k|K|x|X|g|G|Xk|XK|Xa|XA|Xs|XS)$/u.exec(line);
  if (paintOperator !== null) {
    const record = cursor.takeRecord();
    const operator = paintOperator[1] ?? paintOperator[2] ?? '';
    let paint: Paint;
    if (paintOperator[1] !== undefined) {
      paint = readRgbSpot(record);
    } else if (operator === 'Xs' || operator === 'XS') {
      paint = readRegistration(record, state.registration);
    } else {
      paint = parsePaint(record);
    }
    if (paint.kind === 'spot') {
      state.spots.set(paint.spot, colorDefinition(state, record));
    }
    // A paint is identified by its value, so that the same colour written two ways is one paint.
    const channel = FILL_PAINTS.has(operator) ? 'fill' : 'stroke';
    setGraphic(state, channel, tagged(state, paintIdentity(paint), paint));
    return true;
  }
  if (TRANSPARENCY_LINE.test(line)) {
    numbers(line.split(' ').slice(1, 5), offset);
    const record = cursor.takeRecord();
    const transparency = transparencyOf(record);
    const value = tagged(state, JSON.stringify(transparency), transparency);
    // A transparency line that no object uses before another replaces it would be lost, whether it was meant for the object before it or for the layer.
    const unused = state.unusedTransparency;
    if (unused !== undefined && state.graphic.transparency?.id !== value.id) {
      throw unsupported(`native transparency line ${unused.text} is used by no object`, unused.offset);
    }
    setGraphic(state, 'transparency', value);
    state.unusedTransparency = transparency.kind === 'neutral' ? undefined : record;
    return true;
  }
  const record = cursor.peek();
  if (record?.kind === 'line' && applyStyleLine(record, state)) {
    cursor.takeLine();
    return true;
  }
  return false;
};

/** How a path object ends: painted, filled with a gradient (instance, `f` or `F`, `0 BB`), as a clipping path (`h W n`, or `H W N` for one left open), as a clipping path that also fills (`h W f`), unpainted (`n`, `N` or `H` alone), or as a guide (`(op) *`). */
type PathEnding = 'fill' | 'gradient' | 'stroke' | 'fill-stroke' | 'clip' | 'filled-clip' | 'unpainted' | 'guide';

const isClipEnding = (ending: PathEnding): boolean => ending === 'clip' || ending === 'filled-clip';

interface PathObject {
  readonly subpath: Subpath;
  readonly ending: PathEnding;
  readonly operator: LineRecord;
  /** The gradient a gradient ending paints. */
  readonly gradient?: GradientPaint;
}

// The lower-case operators close the subpath before painting it and the upper-case ones leave it open, as the PostScript-derived operators of Illustrator's native format do: f and F fill, s and S stroke, b and B fill and stroke. Filling or clipping encloses the same area either way (ISO 32000-1:2008, 8.5.3.1), so only a stroke draws the difference.
const PAINT_ENDINGS = new Map<string, { readonly ending: PathEnding; readonly closed: boolean }>([
  ['f', { ending: 'fill', closed: true }],
  ['F', { ending: 'fill', closed: false }],
  ['s', { ending: 'stroke', closed: true }],
  ['S', { ending: 'stroke', closed: false }],
  ['b', { ending: 'fill-stroke', closed: true }],
  ['B', { ending: 'fill-stroke', closed: false }],
]);

interface PathEndingRead {
  readonly ending: PathEnding;
  readonly closed: boolean;
  readonly operator: LineRecord;
  readonly gradient?: GradientLines;
}

// A guide's ending: one PostScript literal string and *.
const GUIDE_ENDING = [/^/u, /^ \*$/u] as const;

const parsePathEnding = (cursor: Cursor): PathEndingRead => {
  const operator = cursor.takeRecord();
  const { text, offset } = operator;
  const painted = PAINT_ENDINGS.get(text);
  if (painted !== undefined) {
    return { ...painted, operator };
  }
  // Adobe Illustrator File Format Specification (1998): Bb … BB paints a gradient instance; the path inside fills it, open or closed, and nothing else is read there.
  if (text === 'Bb') {
    const radial = peekLine(cursor)?.endsWith(' Bh') === true;
    if (radial) {
      expectLine(cursor, '0 0 0 0 Bh');
    }
    const bg = cursor.takeRecord();
    const xm = cursor.takeRecord();
    const fill = cursor.takeRecord();
    if (fill.text !== 'f' && fill.text !== 'F') {
      throw unsupported(`unsupported native gradient path operator ${fill.text}`, fill.offset);
    }
    expectLine(cursor, '0 BB');
    return { ending: 'gradient', closed: fill.text === 'f', operator, gradient: { radial, bg, xm } };
  }
  if ((text === 'h' || text === 'H') && peekLine(cursor) === 'W') {
    cursor.takeLine();
    if (text === 'h' && peekLine(cursor) === 'f') {
      cursor.takeLine();
      return { ending: 'filled-clip', closed: true, operator };
    }
    expectLine(cursor, text === 'h' ? 'n' : 'N');
    return { ending: 'clip', closed: text === 'h', operator };
  }
  if (text === 'n' || text === 'N' || text === 'H') {
    return { ending: 'unpainted', closed: text === 'n', operator };
  }
  if (matchLiteralLine(text, ...GUIDE_ENDING) !== undefined) {
    return { ending: 'guide', closed: true, operator };
  }
  throw unsupported(`unsupported native path operator ${text}`, offset);
};

// A path object starts with its anchor count or, without one, with its first point; a line commented out with %_ starts none.
const isPathStart = (line: string): boolean => /^\d+ As$/u.test(line) || /^[^%\s]\S* \S+ m$/u.test(line);

const parsePathObject = (cursor: Cursor, state: LayerState): PathObject => {
  if (/^\d+ As$/u.test(peekLine(cursor) ?? '')) {
    cursor.takeLine();
  }
  while (consumeStateLine(cursor, state)) {
    // State lines between the anchor count and the first point set state like any other.
  }
  const subpath = parseSubpath(cursor, state);
  const { ending, closed, operator, gradient } = parsePathEnding(cursor);
  if (gradient === undefined) {
    return { subpath: { ...subpath, closed }, ending, operator };
  }
  const read = readGradientFill(cursor, subpath, gradient, state.gradients);
  // The gradient's definition is held for the whole read.
  state.spots.set(read.gradient, { offset: operator.offset, bytes: 0 });
  return { subpath: { ...subpath, closed }, ending, operator, gradient: read.paint };
};

interface Painting {
  readonly transparency?: ObjectTransparency;
  readonly fill?: Fill;
  readonly stroke?: Stroke;
}

const fillOf = (state: LayerState, offset: number): Fill => {
  const paint = used(state, 'fill', offset).value;
  const overprint = used(state, 'overprintFill', offset);
  return { paint, overprint };
};

const strokeOf = (state: LayerState, offset: number): Stroke => {
  const paint = used(state, 'stroke', offset).value;
  const width = used(state, 'strokeWidth', offset);
  const overprint = used(state, 'overprintStroke', offset);
  const cap = used(state, 'cap', offset);
  const join = used(state, 'join', offset);
  const miterLimit = used(state, 'miterLimit', offset);
  const dash = used(state, 'dash', offset).value;
  return { paint, width, overprint, cap, join, miterLimit, dash };
};

/** What a path object's operator draws with: its painting, or none for a clipping path, its fill rule and its lock. */
interface Drawing {
  readonly painting: Painting | undefined;
  readonly fillRule: FillRule;
  readonly locked: boolean;
  /** Equal for two operators that draw alike, built from line identities so that it never holds a colorant name. */
  readonly signature: string;
}

// ISO 32000-1:2008, 8.5.3.2: a subpath of one point paints nothing when open, and a dot only under round caps when closed, which Ghostscript draws and MuPDF and poppler do not; the model has no subpath without a segment.
const POINT_PATH: Unholdable = { skip: 'point-path', description: 'native path with a subpath of a single point' };

const drawingOf = ({ subpath, ending, operator: { offset }, gradient }: PathObject, state: LayerState): Drawing | Unholdable => {
  const { lock } = state;
  // The transparency in effect applies to every path object, even one it changes nothing for.
  state.unusedTransparency = undefined;
  if (gradient !== undefined) {
    const transparency = used(state, 'transparency', offset).value;
    const fillRule = usedFillRule(state, offset);
    if (used(state, 'overprintFill', offset)) {
      throw unsupported('native gradient fill overprints', offset);
    }
    // The gradient sets no fill colour, and what fill state it leaves is not known, so a later path that fills without setting one is refused.
    setGraphic(state, 'fill', undefined);
    if (transparency.kind === 'other') {
      return { skip: 'object-transparency', description: `native path under transparency ${transparency.line}` };
    }
    // A subpath of one point has no extent along the ramp, which readGradientFill has already refused.
    return {
      painting: { ...objectState(transparency), fill: { paint: gradient, overprint: false } },
      fillRule,
      locked: lock,
      signature: JSON.stringify(['gradient', fillRule, lock]),
    };
  }
  if (ending === 'guide') {
    return { skip: 'guide', description: 'native guide' };
  }
  if (ending === 'unpainted') {
    return { skip: 'unpainted-path', description: 'unpainted native path' };
  }
  if (ending === 'clip') {
    const fillRule = usedFillRule(state, offset);
    const signature = `clip ${fillRule} ${String(lock)}`;
    return subpath.segments.length === 0 ? { ...POINT_PATH, signature } : { painting: undefined, fillRule, locked: lock, signature };
  }
  if (ending === 'filled-clip') {
    // A clipping group in the model has no fill, so a clipping path that also fills leaves its clipping group out; every value the fill uses is still refused when it is unset or ambiguous.
    const fillRule = usedFillRule(state, offset);
    used(state, 'transparency', offset);
    fillOf(state, offset);
    const { graphic } = state;
    // Compound clipping path members that also fill are compared on everything the fill uses, as painted members are.
    const signature = JSON.stringify(['filled-clip', fillRule, lock, identityOf(graphic, 'fill'), graphic.overprintFill, identityOf(graphic, 'transparency')]);
    return { skip: 'filled-clip', description: 'native clipping path that also fills', signature };
  }
  // Every value the operator uses is refused when it is unset or ambiguous, before any of them decides that the path is left out.
  const transparency = used(state, 'transparency', offset).value;
  const fill = ending === 'stroke' ? undefined : fillOf(state, offset);
  const stroke = ending === 'fill' ? undefined : strokeOf(state, offset);
  // The stroke is the same under either fill rule, so a stroked path that fills nothing needs none set.
  const fillRule = fill === undefined ? (state.fillRule ?? 'nonzero') : usedFillRule(state, offset);
  if (transparency.kind === 'other') {
    return { skip: 'object-transparency', description: `native path under transparency ${transparency.line}` };
  }
  const { graphic } = state;
  const signature = JSON.stringify([
    ending,
    fillRule,
    lock,
    fill === undefined ? null : [identityOf(graphic, 'fill'), graphic.overprintFill],
    stroke === undefined
      ? null
      : [
          identityOf(graphic, 'stroke'),
          graphic.strokeWidth,
          graphic.overprintStroke,
          graphic.cap,
          graphic.join,
          graphic.miterLimit,
          identityOf(graphic, 'dash'),
        ],
  ]);
  if (subpath.segments.length === 0) {
    return { ...POINT_PATH, signature };
  }
  let painting: Painting;
  if (stroke === undefined) {
    painting = fill === undefined ? {} : { fill };
  } else {
    painting = fill === undefined ? { stroke } : { fill, stroke };
  }
  return { painting: { ...painting, ...objectState(transparency) }, fillRule, locked: lock, signature };
};

const pathItem = (geometry: PathGeometry, painting: Painting, locked: boolean): PathItem => ({ kind: 'path', locked, geometry, ...painting });

const groupDepthError = (offset: number | undefined): IllustratorResourceLimitError => {
  const at = offset === undefined ? '' : ` at native byte ${String(offset)}`;
  return new IllustratorResourceLimitError('native-group-depth', `native group nesting exceeds ${String(GROUP_NESTING_LIMIT)} levels${at}`, offset);
};

// Depth counts the groups and clipping groups around a run of items, as validateDocument counts them, so the reader accepts every nesting the writer can produce and stops hostile nesting before the call stack runs out.
const checkDepth = (offset: number, depth: number): void => {
  if (depth > GROUP_NESTING_LIMIT) {
    throw groupDepthError(offset);
  }
};

const HIDDEN: Unholdable = { skip: 'hidden-object', description: 'hidden native object' };

interface CompoundMember {
  readonly object: PathObject;
  readonly drawing: Drawing | Unholdable;
  readonly hidden: boolean;
}

// Reads compound path members through the line that closes them, flattening a group member (0 Ae u … U) into its paths, as observed in files saved by Illustrator 28 to 31; every path of a group member hidden at its 0 Ae is hidden, whatever Xw lines stand inside it.
const readCompoundMembers = (
  cursor: Cursor,
  state: LayerState,
  closing: '*U' | 'U',
  depth: number,
  members: Array<CompoundMember>,
  hiddenGroup: boolean,
): void => {
  checkDepth(cursor.at(), depth);
  for (;;) {
    const line = peekLine(cursor);
    const offset = cursor.at();
    if (line === closing) {
      cursor.takeLine();
      return;
    }
    if (line === undefined || cursor.done()) {
      throw unsupported('compound path is unterminated', offset);
    }
    if (consumeStateLine(cursor, state)) {
      continue;
    }
    const opener = cursor.peekAhead(1);
    if (line === '0 Ae' && opener?.kind === 'line' && opener.text === 'u') {
      const hidden = hiddenGroup || state.hidden;
      cursor.takeLine();
      cursor.takeLine();
      readCompoundMembers(cursor, state, 'U', depth + 1, members, hidden);
      while (peekLine(cursor) === '%_/ArtDictionary :') {
        skipArtDictionary(cursor);
      }
      if (peekLine(cursor) === '9 () XW') {
        cursor.takeLine();
      }
    } else if (isPathStart(line)) {
      holdItem(state, OBJECT_BYTES);
      const hiddenBefore = state.hidden;
      const object = parsePathObject(cursor, state);
      if (object.gradient !== undefined) {
        throw unsupported('native gradient fill in a compound path', object.operator.offset);
      }
      // How a hidden member is drawn is still checked, and compared with the other members.
      members.push({ object, drawing: drawingOf(object, state), hidden: hiddenGroup || hiddenBefore || state.hidden });
    } else {
      throw unsupported(`unsupported compound path member ${line}`, offset);
    }
  }
};

// Follows 0 Ae and *u. Every member is drawn alike: painted with the same paints, fill rule and lock, or as a clipping path under the same fill rule.
interface CompoundPath {
  readonly geometry: PathGeometry;
  readonly drawing: Drawing;
}

/** A compound path left out because a member is, whole, since the model has no compound path without that member; `clip` tells whether it is a clipping path. */
interface UnholdableCompound extends Unholdable {
  readonly clip: boolean;
}

const parseCompoundPath = (cursor: Cursor, state: LayerState, depth: number): CompoundPath | UnholdableCompound => {
  const members: Array<CompoundMember> = [];
  const opening = cursor.at();
  readCompoundMembers(cursor, state, '*U', depth, members, false);
  const drawn: Array<{ readonly object: PathObject; readonly drawing: Drawing }> = [];
  let unholdable: Unholdable | undefined;
  for (const { object, drawing, hidden } of members) {
    if (!('skip' in drawing)) {
      drawn.push({ object, drawing });
    }
    if (hidden) {
      unholdable ??= HIDDEN;
    } else if ('skip' in drawing) {
      unholdable ??= drawing;
    }
  }
  const [first] = drawn;
  // The model has one transparency for a compound path, so one whose members differ in it is left out.
  if (drawn.some(({ drawing }) => JSON.stringify(drawing.painting?.transparency) !== JSON.stringify(first?.drawing.painting?.transparency))) {
    unholdable ??= { skip: 'object-transparency', description: 'native compound path whose members differ in transparency' };
  }
  // Members drawn differently are refused whether or not another member is left out, and a member painted with a paint the model cannot hold is compared too.
  const signed = members.filter(member => member.drawing.signature !== undefined);
  const mismatch = signed.find(member => member.drawing.signature !== signed[0]?.drawing.signature);
  if (mismatch !== undefined) {
    throw unsupported('compound path members are drawn differently', mismatch.object.operator.offset);
  }
  if (unholdable !== undefined) {
    return { ...unholdable, clip: members.some(member => isClipEnding(member.object.ending)) };
  }
  if (first === undefined) {
    throw unsupported('compound path has no members', opening);
  }
  return { geometry: { subpaths: members.map(member => member.object.subpath), fillRule: first.drawing.fillRule }, drawing: first.drawing };
};

// A raster's source line: the path of its linked file, one PostScript literal string, and a flag.
const RASTER_SOURCE = [/^/u, /^ [01] XG$/u] as const;
// The raster colour declaration of a spot raster: one component in a Separation space with a CMYK alternate.
const SEPARATION_DECLARATION = [/^1 \[(\S+) (\S+) (\S+) (\S+) \/DeviceCMYK /u, /^ \/Separation\] XC$/u] as const;
// One component tinting a named process colour.
const PROCESS_DECLARATION = [/^1 \[(\S+) (\S+) (\S+) (\S+) \/DeviceCMYK /u, /^ \/Process\] XC$/u] as const;

// The swatch a one-component raster in a named process colour tints, when a raster in the model can hold it: one plate at full tint with a name in UTF-8, and the fill in effect, which those files write before the raster, knocking out in the same colour. Any other is left out, since the model has no raster colour for it.
const tintedSwatch = (process: ReadonlyArray<string>, state: LayerState, offset: number): ProcessSwatch | undefined => {
  const { name, nameBytes } = decodeSpotName(parseNativeLiteralBytes(process[5] ?? '', offset));
  const cmyk = cmykOf(process, offset);
  const { fill, overprintFill } = state.graphic;
  const painted =
    fill?.value.kind === 'process' &&
    fill.value.cmyk.every((component, index) => component === cmyk[index]) &&
    overprintFill === false &&
    !state.ambiguous.has('fill') &&
    !state.ambiguous.has('overprintFill');
  return painted && name !== '' && nameBytes === undefined && swatchPlate(cmyk) !== undefined ? { name, cmyk } : undefined;
};

// Whether a matrix read has no area as the native copy would write it again, where an entry the native copy cannot write is out of range.
const matrixWithoutArea = (matrix: RasterMatrix, size: { readonly width: number; readonly height: number }, offset: number): boolean => {
  try {
    return rasterWithoutArea(matrix, size);
  } catch (error) {
    if (error instanceof InvalidArgumentError) {
      throw new ParseError('native raster matrix is out of range', offset);
    }
    throw error;
  }
};

// A view of the native data as a plain array, whatever subclass of Uint8Array the Zstandard decoder returned.
const planeView = (plane: Uint8Array): Uint8Array => new Uint8Array(plane.buffer, plane.byteOffset, plane.length);

const parseRaster = (cursor: Cursor, state: LayerState): RasterItem<Uint8Array> | Unholdable => {
  const transparency = used(state, 'transparency', cursor.at()).value;
  let unholdable: Unholdable | undefined =
    transparency.kind === 'other' ? { skip: 'object-transparency', description: `native raster under transparency ${transparency.line}` } : undefined;
  expectLine(cursor, '%AI5_File:');
  expectLine(cursor, '%AI5_BeginRaster');
  const source = cursor.takeRecord();
  if (matchLiteralLine(source.text, ...RASTER_SOURCE) === undefined) {
    throw unsupported('unsupported raster source', source.offset);
  }
  const declaration = cursor.takeRecord();
  const gray = declaration.text === '/DeviceGray XN';
  const separation = matchLiteralLine(declaration.text, ...SEPARATION_DECLARATION);
  const process = matchLiteralLine(declaration.text, ...PROCESS_DECLARATION);
  let spot: { readonly nameBytes: Uint8Array; readonly components: readonly [number, number, number, number] } | undefined;
  let swatch: ProcessSwatch | undefined;
  if (separation !== undefined) {
    spot = {
      nameBytes: parseNativeLiteralBytes(separation[5] ?? '', declaration.offset),
      components: cmykOf(separation, declaration.offset),
    };
    // In files saved by Illustrator 28 to 31, the page draws a spot raster with overprint exactly where the fill overprint in effect before it is 1 O, which a raster in the model cannot do. Those files set no overprint before a CMYK raster, and this package writes none there, so a CMYK raster knocks out whatever overprint an earlier path set.
    if (used(state, 'overprintFill', declaration.offset)) {
      unholdable ??= { skip: 'raster-overprint', description: 'native spot raster drawn with overprint' };
    }
  } else if (process !== undefined) {
    swatch = tintedSwatch(process, state, declaration.offset);
    if (swatch !== undefined) {
      state.swatches.set(swatch, colorDefinition(state, declaration));
    }
    if (swatch === undefined) {
      unholdable ??= { skip: 'raster-colour', description: 'native raster in a named process colour' };
    }
  } else if (!gray && declaration.text !== '/DeviceCMYK XN') {
    throw unsupported(`unsupported raster colour ${declaration.text}`, declaration.offset);
  }
  const tinted = spot !== undefined || process !== undefined;
  const matrixLine = cursor.takeRecord();
  const matrix = /^\[ (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) \] (\d+) (\d+) ([023]) Xh$/u.exec(matrixLine.text);
  const at = matrixLine.offset;
  // The kind field is 0 on gray and CMYK rasters and 2 or 3 on spot and process rasters, as observed in files saved by Illustrator 28 to 31 and in this package's output.
  if (matrix === null || tinted === (matrix[9] === '0')) {
    throw unsupported('unsupported native raster matrix', at);
  }
  const scaleX = real(matrix[1], at);
  const skewY = real(matrix[2], at);
  const skewX = real(matrix[3], at);
  const scaleY = real(matrix[4], at);
  const width = real(matrix[7], at);
  const height = real(matrix[8], at);
  const left = cursor.modelX(real(matrix[5], at), at);
  const top = cursor.modelY(real(matrix[6], at), at);
  // The native matrix N places sample (i, j), rows counted down, at N·(i, −j), so the image matrix of ISO 32000-1:2008, 8.9.4 is [T0·W T1·W T2·H T3·H T4 − T2·H T5 − T3·H], whose top-left corner is the native one.
  const [a, b, c, d] = [scaleX * width, skewY * width, skewX * height, scaleY * height];
  const matrixRead: RasterMatrix = [a, b, c, d, left - c, top - d];
  const placement: RasterPlacement =
    scaleX > 0 && scaleY > 0 && skewY === 0 && skewX === 0
      ? // The matrix places the raster's top edge; the model keeps its bottom edge.
        { bounds: { x: left, y: top - d, width: a, height: d } }
      : { matrix: matrixRead };
  // A placement without area, of no pixels, or singular as its tokens give it or as the matrix read would be written, cannot be held, whichever way the model gives it.
  if (width === 0 || height === 0 || singularMatrix([scaleX, skewY, skewX, scaleY]) || matrixWithoutArea(matrixRead, { width, height }, at)) {
    unholdable ??= { skip: 'raster-transform', description: 'native raster placed without area' };
  }
  // The size line repeats the pixel size, then gives 8 bits per component and the component count, 4 for CMYK and 1 otherwise.
  const components = gray || tinted ? 1 : 4;
  const sizeLine = cursor.takeRecord();
  const size = /^\[ [^\]]* \] 0 0 (\d+) (\d+) (\d+) (\d+) 8 (\d+) [01] /u.exec(sizeLine.text);
  if (size === null || size[1] !== matrix[7] || size[2] !== matrix[8] || size[3] !== matrix[7] || size[4] !== matrix[8] || size[5] !== String(components)) {
    throw new IllustratorUnsupportedFeatureError(
      `raster size line does not match its placement at native byte ${String(sizeLine.offset)}`,
      'native-raster-format',
    );
  }
  const count = cursor.takeRecord();
  if (!/^%%BeginData: \d+$/u.test(count.text)) {
    throw unsupported('raster data count is missing', count.offset);
  }
  const data = cursor.takeData();
  expectLine(cursor, '%%EndData');
  expectLine(cursor, 'XH');
  // The resolution line only records the raster's resolution in pixels per inch; the matrix alone places the pixels.
  if (peekLine(cursor) === '%AI17_Begin_Content_if_version_gt:24 17') {
    cursor.takeLine();
    const resolution = cursor.takeRecord();
    const values = /^(\S+) (\S+) Xr$/u.exec(resolution.text);
    if (values === null || real(values[1], resolution.offset) <= 0 || real(values[2], resolution.offset) <= 0) {
      throw unsupported('unsupported raster resolution', resolution.offset);
    }
    expectLine(cursor, '%AI17_End_Versioned_Content');
  }
  expectLine(cursor, '%AI5_EndRaster');
  const ending = cursor.takeRecord();
  if (ending.text !== (tinted ? 'F' : 'N')) {
    throw unsupported(`unsupported native raster ending ${ending.text}`, ending.offset);
  }
  if (data.color.length !== width * height * components) {
    throw new ParseError('raster colour plane does not hold one byte for each component of each pixel', data.offset);
  }
  // A spot raster is read when the fill in effect, which this package and files saved by Illustrator 28 to 31 write before it, is the same colorant at full tint; reading one from its declaration alone is outside this reader, and that refusal comes before any skip.
  const fill = spot === undefined ? undefined : used(state, 'fill', ending.offset).value;
  if (
    spot !== undefined &&
    (fill?.kind !== 'spot' ||
      (fill.tint ?? 1) !== 1 ||
      spotNameKey(pageColorantBytes(fill.spot)) !== spotNameKey(spot.nameBytes) ||
      (fill.spot.alternate.space === 'rgb' ? fill.spot.alternate.nativeCmyk : fill.spot.alternate.components).some(
        (component, index) => component !== spot.components[index],
      ))
  ) {
    throw unsupported('unsupported native spot raster', ending.offset);
  }
  if (unholdable !== undefined) {
    return unholdable;
  }
  // The planes are views of the native data, which the read already holds, so only an inverted one is counted.
  const base = {
    kind: 'raster',
    ...objectState(transparency),
    locked: state.lock,
    width,
    height,
    ...placement,
    ...(data.alpha === undefined ? null : { alpha: planeView(data.alpha) }),
  } as const;
  if (!tinted) {
    return { ...base, color: { space: gray ? 'gray' : 'cmyk', samples: planeView(data.color) } };
  }
  // Files saved by Illustrator at compatibility 17 store a one-component raster of kind 2 as 255 less the Separation samples the page draws, which are ink amounts (ISO 32000-1:2008, 8.6.6.4, NOTE 5); by default this package writes a spot raster as kind 3 with the page's samples.
  let samples: Uint8Array;
  if (matrix[9] === '2') {
    cursor.work.charge(data.color.length);
    holdItem(state, data.color.length);
    samples = invertedSamples(data.color);
  } else {
    samples = planeView(data.color);
  }
  if (swatch !== undefined) {
    return { ...base, color: { space: 'process', swatch, samples, samplesAre: 'ink' } };
  }
  if (fill?.kind !== 'spot') {
    throw unsupported('missing spot raster fill', ending.offset);
  }
  return { ...base, color: { space: 'spot', spot: fill.spot, samples, samplesAre: 'ink' } };
};

const isWriterLayerTrailer = (cursor: Cursor): boolean => {
  if (!LAYER_TRANSPARENCY.test(peekLine(cursor) ?? '')) {
    return false;
  }
  const next = cursor.peekAhead(1);
  const appearance = cursor.peekAhead(2);
  return next?.kind === 'line' && next.text === '0 0 Xd' && appearance?.kind === 'line' && appearance.text === '7 () XW';
};

interface Appearance {
  readonly opacity: number;
  readonly isolated: boolean;
  readonly blendMode: CodedBlendMode;
}

// Whether a line starts an object: a path, a group, clipping group, compound path or plugin art after its Ae flag, a raster, a text object, or a sublayer.
const isObjectStart = (line: string): boolean =>
  isPathStart(line) || /^\d+ Ae$/u.test(line) || line === '%AI5_File:' || line === '/AI11Text :' || line === '%AI5_BeginLayer';

// Whether no object stands between the cursor and the layer's LB. Each look-ahead stops at the next object, and the lines it looks at are read once more afterwards, so the read stays linear.
const endsLayer = (cursor: Cursor): boolean => {
  for (const { text } of cursor.linesAhead()) {
    if (text === 'LB' || isObjectStart(text)) {
      return text === 'LB';
    }
  }
  return false;
};

interface ItemScope {
  readonly ending: 'layer' | 'group' | 'clip';
  readonly depth: number;
  /** Whether the scope is a group among a clipping group's items, which may hold that clipping group's clipping path as its only object. */
  readonly clipObject?: boolean;
}

/**
 * Reads what follows a group's `U`, a clipping group's `Q` or another object that ends the same way: art dictionaries, then either `9 () XW`, or state lines and `0 0 Xd` with an `n () XW` line, in which case a transparency line among those state lines belongs to the object, as the writer's `0 a k 0 0 Xy` does. State lines not followed by `0 0 Xd` set state for the objects after the object, except ambiguous non-neutral transparency. The raster state before %AI5_File: belongs to the raster. A named appearance, `n (name) XW`, or a transparency a group cannot hold leaves the object out.
 */
const readGroupEnd = (cursor: Cursor, state: LayerState, kind: 'group' | 'clip', scope: ItemScope['ending'], first: boolean): Appearance | Unholdable => {
  const neutral = { opacity: 1, isolated: false, blendMode: 'Normal' } as const;
  state.loose = false;
  state.named = false;
  while (peekLine(cursor) === '%_/ArtDictionary :') {
    skipArtDictionary(cursor);
  }
  if (peekLine(cursor) === '9 () XW') {
    cursor.takeLine();
    return neutral;
  }
  const before = state.graphic.transparency;
  const beforeAmbiguous = state.ambiguous.has('transparency');
  // A transparency line here may be the object's own, so it is not yet taken to replace a line no object has used.
  const beforeUnused = state.unusedTransparency;
  state.unusedTransparency = undefined;
  let transparency: LineRecord | undefined;
  // The writer's layer opacity lines end the layer, not the group.
  while (!isWriterLayerTrailer(cursor)) {
    const record = cursor.peek();
    if (record?.kind === 'line' && TRANSPARENCY_LINE.test(record.text)) {
      // The writer puts Xy before the raster's stroke defaults, fill rule and source marker, even after a bare U.
      const style = cursor.peekAhead(1);
      const rule = cursor.peekAhead(2);
      const source = cursor.peekAhead(3);
      if (
        style?.kind === 'line' &&
        style.text === '0 J 0 j 1 w 10 M []0 d' &&
        rule?.kind === 'line' &&
        rule.text === '0 XR' &&
        source?.kind === 'line' &&
        source.text === '%AI5_File:'
      ) {
        break;
      }
      transparency = record;
    }
    const line = peekLine(cursor);
    if (!consumeStateLine(cursor, state)) {
      break;
    }
    state.loose ||= line !== '%_/ArtDictionary :';
  }
  if (peekLine(cursor) !== '0 0 Xd') {
    // Without 0 0 Xd, a transparency line here may be the object's or the next object's, so only the neutral one is read, as state for the objects after it.
    if (transparency !== undefined && transparency.text !== '0 1 0 0 0 Xy') {
      throw unsupported(`native transparency line ${transparency.text} after an object's end has no 0 0 Xd`, transparency.offset);
    }
    // The neutral line stays in effect for the objects after the object, so it replaces a line no object has used.
    if (transparency !== undefined && beforeUnused !== undefined) {
      throw unsupported(`native transparency line ${beforeUnused.text} is used by no object`, beforeUnused.offset);
    }
    state.unusedTransparency ??= beforeUnused;
    return neutral;
  }
  state.loose = false;
  cursor.takeLine();
  const appearance = cursor.takeRecord();
  const named = isNamedAppearance(appearance.text);
  if (appearance.text !== '6 () XW' && !named) {
    throw unsupported(`unsupported native appearance ${appearance.text}`, appearance.offset);
  }
  // The transparency line belongs to the group, so the objects after it keep the transparency state in effect before it.
  setGraphic(state, 'transparency', before);
  state.unusedTransparency = beforeUnused;
  if (beforeAmbiguous) {
    state.ambiguous.add('transparency');
  }
  const line = transparency === undefined || transparency.text === '0 1 0 0 0 Xy' ? undefined : transparency;
  const group = line === undefined ? null : /^((?:[0-9]|1[0-5])) (\S+) ([01]) 0 0 Xy$/u.exec(line.text);
  if (line !== undefined && kind === 'clip' && appearance.text === '6 () XW') {
    const clipOpacity = CLIP_OR_LAYER_OPACITY.exec(line.text)?.[1];
    if (clipOpacity !== undefined) {
      // The page applies ca and CA to a non-isolated, non-knockout transparency form containing the clip (ISO 32000-1:2008, 11.6.6).
      return { opacity: unitOf(clipOpacity, line.offset, 'clipping group opacity'), isolated: false, blendMode: 'Normal' };
    }
  }
  // A line under a blend mode code other than 0 in the shape the writer gives the object's opacity is the object's own, as that line is under the code 0, so it leaves the object alone out.
  const ownBlend = line !== undefined && appearance.text === '6 () XW' && (kind === 'clip' ? CLIP_BLEND : GROUP_BLEND).test(line.text);
  // A group's line under the code 0 in that shape is the group's own whatever appearance follows it.
  const own = ownBlend || (kind === 'group' && group?.[1] === '0');
  // Other unsupported transparency at layer end is ambiguous when it could apply to earlier siblings too.
  if (line !== undefined && !own && scope === 'layer' && !first && endsLayer(cursor)) {
    throw unsupported(`unsupported native ${kind === 'clip' ? 'clipping group' : 'group'} transparency ${line.text}`, line.offset);
  }
  if (named) {
    state.named = true;
    return { skip: 'appearance', description: `native ${kind === 'clip' ? 'clipping group' : 'group'} with a named appearance` };
  }
  if (line === undefined) {
    return neutral;
  }
  const blendMode = kind === 'group' && group !== null ? blendModeOfCode(Number(group[1])) : undefined;
  if (group !== null && blendMode !== undefined) {
    return { opacity: unitOf(group[2], line.offset, 'group opacity'), isolated: group[3] === '1', blendMode };
  }
  return { skip: 'object-transparency', description: `native ${kind === 'clip' ? 'clipping group' : 'group'} transparency ${line.text}` };
};

/** The clipping path that ends a clipping group's items, or the construct it is part of, which leaves the whole clipping group out. */
type ClipRead = { readonly geometry: PathGeometry } | Unholdable;

interface ScopeItems {
  readonly items: Array<Item<Uint8Array>>;
  readonly clip: ClipRead | undefined;
  /** The offset of the first line after the state lines that start the scope, where its first object starts, or undefined when the scope holds no object. */
  readonly first: number | undefined;
}

// Checks that a clipping path ends its clipping group's items, as the last object before Q.
const finishClipItems = (cursor: Cursor, ending: ItemScope['ending'], offset: number): void => {
  if (ending !== 'clip') {
    throw unsupported('native clipping path outside a clipping group', offset);
  }
  while (peekLine(cursor) === '%_/ArtDictionary :') {
    skipArtDictionary(cursor);
  }
  if (peekLine(cursor) !== 'Q') {
    throw unsupported('native clipping path is not the last object of its clipping group', cursor.at());
  }
};

// A text object's record in a layer: entry lines up to ; and an empty line. The story, its frame and its styles are in the document's text data, outside the layers, as observed in files saved by Illustrator 28 to 31.
const skipTextRecord = (cursor: Cursor): void => {
  expectLine(cursor, '/AI11Text :');
  for (let entry = cursor.takeRecord(); entry.text !== ';'; entry = cursor.takeRecord()) {
    if (!/^-?\d+ \/[A-Za-z]+ ,$/u.test(entry.text)) {
      throw unsupported(`unsupported native text record line ${entry.text}`, entry.offset);
    }
  }
  expectLine(cursor, '');
};

// Plugin art: its name, one PostScript literal string, and three numbers, after 0 Ae.
const PLUGIN_ART = [/^/u, /^ (\S+) (\S+) (\S+) XP$/u] as const;

const PLUGIN: Unholdable = { skip: 'plugin-art', description: 'native plugin art' };

// Checks a plugin line, which follows its 0 Ae.
const checkPluginLine = (opening: LineRecord): void => {
  const plugin = matchLiteralLine(opening.text, ...PLUGIN_ART);
  if (plugin === undefined) {
    throw unsupported(`unknown native group opener ${opening.text}`, opening.offset);
  }
  parseNativeLiteral(plugin[1] ?? '', opening.offset);
  numbers(plugin.slice(2, 5), opening.offset);
};

// Whether the cursor stands on plugin art's source art: a group commented out with %_, from %_0 Ae and %_u to %_U and %_9 () XW, that no named appearance follows. The look-ahead stops at the end of the commented lines, which are read once more afterwards, so the read stays linear.
const isPluginSource = (cursor: Cursor): boolean => {
  const opener = cursor.peekAhead(1);
  if (peekLine(cursor) !== '%_0 Ae' || opener?.kind !== 'line' || opener.text !== '%_u') {
    return false;
  }
  let count = 0;
  let [beforeLast, last]: [string, string] = ['', ''];
  let after = '';
  for (const { text } of cursor.linesAhead()) {
    if (!text.startsWith('%_')) {
      after = text;
      break;
    }
    count++;
    [beforeLast, last] = [last, text];
  }
  return count >= 4 && beforeLast === '%_U' && last === '%_9 () XW' && !isNamedAppearance(after);
};

/** One object as read: an item, a clipping path with the offset a misplaced one is refused at, or a construct the model cannot hold. */
type ObjectRead = { readonly item: Item<Uint8Array> } | { readonly clip: ClipRead; readonly at: number } | Unholdable;

// Reads the object that starts at the cursor, whole, with every state line in it; `first` tells whether no object precedes it in its run of items.
const readObject = (cursor: Cursor, { ending, depth }: ItemScope, state: LayerState, log: SkipLog, first: boolean): ObjectRead => {
  const line = peekLine(cursor) ?? '';
  const offset = cursor.at();
  if (line === '0 Ae' || line === '1 Ae') {
    cursor.takeLine();
    const opening = cursor.takeRecord();
    const locked = state.lock;
    // 1 Ae before u or q is read without effect, as 0 Ae; what the flag records is not known, so it is refused anywhere else.
    if (line === '1 Ae' && opening.text !== 'u' && opening.text !== 'q') {
      throw unsupported(`unsupported native object flag 1 Ae before ${opening.text}`, offset);
    }
    if (opening.text === 'q') {
      const mark = log.mark();
      state.saved.push({ graphic: { ...state.graphic }, ambiguous: new Set(state.ambiguous) });
      const clipped = parseItems(cursor, { ending: 'clip', depth: depth + 1 }, state, log);
      expectLine(cursor, 'Q');
      closeClipState(state);
      const end = readGroupEnd(cursor, state, 'clip', ending, first);
      if (clipped.clip === undefined) {
        throw unsupported('native clipping group has no clipping path', opening.offset);
      }
      if ('skip' in clipped.clip) {
        return clipped.clip;
      }
      if ('skip' in end) {
        return end;
      }
      const clip = { kind: 'clipGroup', locked, clip: clipped.clip.geometry, items: clipped.items } as const;
      // Return an emptied clip without an opacity group so the caller keeps its inner skip counts.
      if (end.opacity === 1 || (clip.items.length === 0 && log.mark() !== mark)) {
        return { item: clip };
      }
      state.wrapsClip = true;
      state.groupOffsets.set(clip, offset);
      return { item: { kind: 'group', locked, ...end, items: [clip] } };
    }
    if (opening.text === 'u') {
      const grouped = parseItems(cursor, { ending: 'group', depth: depth + 1, clipObject: ending === 'clip' }, state, log);
      expectLine(cursor, 'U');
      if (grouped.clip !== undefined) {
        // A group that holds its clipping group's clipping path clips as that path does, so it ends with no transparency and no appearance of its own.
        while (peekLine(cursor) === '%_/ArtDictionary :') {
          skipArtDictionary(cursor);
        }
        expectLine(cursor, '9 () XW');
        return { clip: grouped.clip, at: offset };
      }
      const end = readGroupEnd(cursor, state, 'group', ending, first);
      return 'skip' in end ? end : { item: { kind: 'group', locked, items: grouped.items, ...end } };
    }
    if (opening.text === '*u') {
      const compound = parseCompoundPath(cursor, state, depth);
      if ('skip' in compound) {
        return compound.clip
          ? { clip: { skip: compound.skip, description: compound.description }, at: offset }
          : { skip: compound.skip, description: compound.description };
      }
      const { geometry, drawing } = compound;
      return drawing.painting === undefined ? { clip: { geometry }, at: offset } : { item: pathItem(geometry, drawing.painting, drawing.locked) };
    }
    checkPluginLine(opening);
    readGroupEnd(cursor, state, 'group', ending, first);
    return PLUGIN;
  }
  if (isPathStart(line)) {
    const object = parsePathObject(cursor, state);
    const drawing = drawingOf(object, state);
    // A 1 Xw between the anchor count and the first point hides the path it stands in, as a lock line there locks it.
    if (state.hidden) {
      return isClipEnding(object.ending) ? { clip: HIDDEN, at: object.operator.offset } : HIDDEN;
    }
    if ('skip' in drawing) {
      // A clipping path left out takes its clipping group with it.
      return isClipEnding(object.ending) ? { clip: drawing, at: object.operator.offset } : drawing;
    }
    const geometry: PathGeometry = { subpaths: [object.subpath], fillRule: drawing.fillRule };
    return drawing.painting === undefined ? { clip: { geometry }, at: object.operator.offset } : { item: pathItem(geometry, drawing.painting, drawing.locked) };
  }
  if (line === '%AI5_File:') {
    const raster = parseRaster(cursor, state);
    return 'skip' in raster ? raster : { item: raster };
  }
  if (line === '/AI11Text :') {
    skipTextRecord(cursor);
    readGroupEnd(cursor, state, 'group', ending, first);
    return { skip: 'text', description: 'native text object' };
  }
  throw unsupported(`unknown native layer operator ${line}`, offset);
};

/** The object read last in a run of items: where it starts, the skip log's position and the bytes the items held before it, and whether its item was kept. */
interface Previous {
  readonly offset: number;
  readonly mark: ReturnType<SkipLog['mark']>;
  readonly itemBytes: number;
  readonly kept: boolean;
  /** Whether a named appearance followed it already. */
  readonly named: boolean;
  /** Whether it is a group left out because skips emptied it, rather than for a kind of its own. */
  readonly emptied: boolean;
}

const parseItems = (cursor: Cursor, scope: ItemScope, state: LayerState, log: SkipLog): ScopeItems => {
  const { ending, depth } = scope;
  checkDepth(cursor.at(), depth);
  const items: Array<Item<Uint8Array>> = [];
  let previous: Previous | undefined;
  // Whether a line other than an art dictionary stands between the previous object and the cursor.
  let apart = false;
  let first: number | undefined;
  // A named appearance belongs to the object right before it, which is left out whole, with any construct counted inside it; an object already left out for a kind of its own stays counted under that kind.
  const leaveOutPrevious = (last: Previous): void => {
    previous = { ...last, kept: false, named: true, emptied: false };
    if (!last.kept && !last.emptied) {
      return;
    }
    if (last.kept) {
      items.pop();
      releaseItems(state, last.itemBytes);
    }
    log.rollback(last.mark);
    log.skip('appearance', last.offset, 'native object with a named appearance');
  };
  for (;;) {
    const line = peekLine(cursor);
    const offset = cursor.at();
    if (line === undefined || cursor.done()) {
      throw unsupported(cursor.done() ? 'native items are unterminated' : 'unexpected raster bytes in layer', offset);
    }
    if ((ending === 'layer' && (line === 'LB' || isWriterLayerTrailer(cursor))) || (ending === 'group' && line === 'U')) {
      return { items, clip: undefined, first };
    }
    if (consumeStateLine(cursor, state)) {
      apart ||= line !== '%_/ArtDictionary :';
      continue;
    }
    first ??= offset;
    if (line === '%AI5_BeginLayer') {
      throw unsupported('sublayers are unsupported', offset);
    }
    if (line === '%_0 Ae' && isPluginSource(cursor)) {
      // Plugin art kept with its source art is that source art commented out with %_ as a group, the lock, hidden and Ap lines of the art the plugin draws, a group holding that art, then 0 Ae, the plugin line, its art dictionaries and 9 () XW. It is left out whole, as one object, hidden when it starts after 1 Xw whatever Xw lines stand inside it. The drawn art is read through, so that its state lines set state as kept art's do, but with a log of its own, so that nothing in it is counted or refused before the plugin line shows the whole to be plugin art.
      const mark = log.mark();
      const { itemBytes } = state;
      const left = state.hidden ? HIDDEN : PLUGIN;
      while (peekLine(cursor)?.startsWith('%_') === true) {
        cursor.takeLine();
      }
      while (/^[01] (?:A|Ap|Xw)$/u.test(peekLine(cursor) ?? '')) {
        consumeStateLine(cursor, state);
      }
      const opener = cursor.peekAhead(1);
      if (peekLine(cursor) !== '0 Ae' || opener?.kind !== 'line' || opener.text !== 'u') {
        throw unsupported(`unknown native layer operator ${line}`, offset);
      }
      const drawnAt = cursor.at();
      cursor.takeLine();
      cursor.takeLine();
      const drawn = parseItems(cursor, { ending: 'group', depth: scope.depth + 1, clipObject: ending === 'clip' }, state, skipLog('skip'));
      releaseItems(state, itemBytes);
      expectLine(cursor, 'U');
      while (peekLine(cursor) === '%_/ArtDictionary :') {
        skipArtDictionary(cursor);
      }
      expectLine(cursor, '9 () XW');
      expectLine(cursor, '0 Ae');
      checkPluginLine(cursor.takeRecord());
      while (peekLine(cursor) === '%_/ArtDictionary :') {
        skipArtDictionary(cursor);
      }
      expectLine(cursor, '9 () XW');
      state.loose = false;
      state.named = false;
      apart = false;
      log.refuse(left.skip, offset, left.description);
      if (drawn.clip !== undefined) {
        finishClipItems(cursor, ending, drawnAt);
        return { items, clip: left, first };
      }
      log.skip(left.skip, offset, left.description);
      previous = { offset, mark, itemBytes, kept: false, named: false, emptied: false };
      continue;
    }
    if (line.startsWith('%_') || isNamedAppearance(line)) {
      // An object with an effect is written as a group holding the art the effect draws, then its source art commented out with %_, then its named appearance, as observed in files saved by Illustrator 28 to 31; one without an effect has the named appearance right after it.
      if (previous === undefined || previous.named || apart) {
        throw unsupported(line.startsWith('%_') ? `unknown native layer operator ${line}` : 'named native appearances are unsupported', offset);
      }
      while (peekLine(cursor)?.startsWith('%_') === true) {
        cursor.takeLine();
      }
      if (!isNamedAppearance(peekLine(cursor) ?? '')) {
        throw unsupported(`unknown native layer operator ${line}`, offset);
      }
      cursor.takeLine();
      leaveOutPrevious(previous);
      continue;
    }
    const mark = log.mark();
    const { hidden, itemBytes } = state;
    // Grammar the reader does not know is refused as such, hidden or not.
    if (hidden && isObjectStart(line)) {
      log.refuse(HIDDEN.skip, offset, HIDDEN.description);
    }
    holdItem(state, OBJECT_BYTES);
    const read = readObject(cursor, scope, state, log, previous === undefined);
    apart = state.loose;
    const { named } = state;
    state.loose = false;
    state.named = false;
    if ('clip' in read) {
      // A clipping group's clipping path may be the only object of a group that is the clipping group's last object.
      if (ending === 'group' && scope.clipObject === true && previous === undefined) {
        while (peekLine(cursor) === '%_/ArtDictionary :') {
          skipArtDictionary(cursor);
        }
        if (peekLine(cursor) !== 'U') {
          throw unsupported('native clipping path is not the only object of its group', cursor.at());
        }
      } else {
        finishClipItems(cursor, ending, read.at);
      }
      // A clipping path is never left out alone: the clipping group goes with it.
      return { items, clip: hidden ? HIDDEN : read.clip, first };
    }
    if (hidden || 'skip' in read) {
      const { skip, description } = 'skip' in read && !hidden ? read : HIDDEN;
      releaseItems(state, itemBytes);
      log.rollback(mark);
      log.skip(skip, offset, description);
      previous = { offset, mark, itemBytes, kept: false, named, emptied: false };
    } else if ((read.item.kind === 'group' || read.item.kind === 'clipGroup') && read.item.items.length === 0 && log.mark() !== mark) {
      releaseItems(state, itemBytes);
      // Keep the inner skip counts for a group emptied by skips.
      log.skip('emptied-group', offset, 'native group whose items were all left out');
      previous = { offset, mark, itemBytes, kept: false, named: false, emptied: true };
    } else {
      if (read.item.kind === 'group' || read.item.kind === 'clipGroup') {
        state.groupOffsets.set(read.item, offset);
      }
      items.push(read.item);
      previous = { offset, mark, itemBytes, kept: true, named: false, emptied: false };
    }
  }
};

// A clipping group's opacity can add a model level after its native items have been read.
const checkModelDepth = (items: ReadonlyArray<Item<Uint8Array>>, offsets: WeakMap<Item<Uint8Array>, number>, depth: number): void => {
  for (const item of items) {
    if (item.kind === 'group' || item.kind === 'clipGroup') {
      if (depth === GROUP_NESTING_LIMIT) {
        throw groupDepthError(offsets.get(item));
      }
      checkModelDepth(item.items, offsets, depth + 1);
    }
  }
};

/** The spots and dash patterns retained items paint with and, for a gradient, the stops that every path it fills shares, which are not walked for each path. */
type KeptDefinitions = Set<DashPattern | SpotColor | GradientRead['stops']>;

const collectKept = (items: ReadonlyArray<Item<Uint8Array>>, kept: KeptDefinitions): void => {
  for (const item of items) {
    if (item.kind === 'path') {
      const fill = item.fill?.paint;
      const { stroke } = item;
      if (fill?.kind === 'spot') {
        kept.add(fill.spot);
      } else if (fill?.kind === 'gradient') {
        kept.add(fill.gradient.stops);
      }
      if (stroke?.paint.kind === 'spot') {
        kept.add(stroke.paint.spot);
      }
      if (stroke?.dash !== undefined) {
        kept.add(stroke.dash);
      }
    } else if (item.kind === 'raster') {
      if (item.color.space === 'spot') {
        kept.add(item.color.spot);
      }
    } else {
      collectKept(item.items, kept);
    }
  }
};

// Each retained spot name with the bytes of its native literal, which give the page colorant for a name that is not UTF-8, and its alternate.
type SpotAlternates = Map<string, { readonly bytes: string; readonly alternate: SpotColor['alternate'] }>;

// Checks each spot of the retained items against those of its name retained before it, and records it with its definition's offset. What the layer's lines held is given back but for the definitions retained.
const checkKeptDefinitions = (items: ReadonlyArray<Item<Uint8Array>>, state: LayerState, spots: SpotAlternates): void => {
  const { registration, work } = state;
  work.release(state.lineBytes);
  state.lineBytes = 0;
  if (state.spots.size === 0 && state.dashes.size === 0) {
    return;
  }
  const check = (spot: SpotColor, offset: number): void => {
    // Before the page is read, a spot's page colorant bytes are the bytes of its native literal, and the writer holds one name to one set of them.
    const bytes = spotNameKey(pageColorantBytes(spot));
    const earlier = spots.get(spot.name);
    if (earlier === undefined) {
      spots.set(spot.name, { bytes, alternate: spot.alternate });
    } else if (earlier.bytes !== bytes) {
      throw new IllustratorParseError('native spot names have conflicting colorant bytes', offset, 'native-spot-identity');
    } else if (!sameAlternate(earlier.alternate, spot.alternate)) {
      throw new IllustratorParseError('native spot colorant bytes have conflicting definitions', offset, 'native-spot-identity');
    }
    registration.keptSpots.set(spot, offset);
  };
  // An entire group can be discarded after its paints are read. Check only retained paints, in the order their definitions appear.
  const kept: KeptDefinitions = new Set();
  collectKept(items, kept);
  for (const { value } of state.dashes.values()) {
    if (kept.has(value)) {
      work.hold(DASH_LENGTH_BYTES * value.array.length);
    }
  }
  for (const [definition, { offset, bytes }] of state.spots) {
    if (!('stops' in definition)) {
      if (kept.has(definition)) {
        work.hold(bytes);
        check(definition, offset);
      }
    } else if (kept.has(definition.stops) && !registration.keptGradients.has(definition)) {
      // Spots found consistent once stay so, since the definitions kept for their names never change.
      registration.keptGradients.add(definition);
      for (const [spot, at] of definition.spotOffsets) {
        check(spot, at);
      }
    }
  }
};

// Records whether the retained items paint registration, and each retained process swatch with its definition's offset.
const noteKeptNames = (items: ReadonlyArray<Item<Uint8Array>>, state: LayerState): void => {
  const { registration } = state;
  for (const item of items) {
    if (item.kind === 'path') {
      registration.painted ||= item.fill?.paint.kind === 'registration' || item.stroke?.paint.kind === 'registration';
    } else if (item.kind === 'raster') {
      if (item.color.space === 'process') {
        const { swatch } = item.color;
        const { offset, bytes } = state.swatches.get(swatch) ?? { offset: 0, bytes: 0 };
        state.work.hold(bytes);
        registration.keptSwatches.set(swatch, offset);
      }
    } else {
      noteKeptNames(item.items, state);
    }
  }
};

// The registration name a document read gives, when retained art paints registration under a name other than the default. Illustrator names each swatch of a document once, so a retained spot or process swatch whose decoded name is that name is refused, as the model's validation refuses it; a file that paints no registration names no registration swatch, so none is refused there.
const keptRegistrationName = ({ first, painted, keptSpots, keptSwatches }: RegistrationNames): string | undefined => {
  if (first === undefined || !painted) {
    return undefined;
  }
  let clash: number | undefined;
  for (const [color, offset] of [...keptSpots, ...keptSwatches]) {
    if (color.name === first.name && (clash === undefined || offset < clash)) {
      clash = offset;
    }
  }
  if (clash !== undefined) {
    throw new IllustratorParseError('a native spot or process swatch has the registration name', clash, 'native-spot-identity');
  }
  return first.name === DEFAULT_REGISTRATION_NAME ? undefined : first.name;
};

const parseLayer = (cursor: Cursor, log: SkipLog, spots: SpotAlternates, registration: RegistrationNames, gradients: GradientLibrary): Layer<Uint8Array> => {
  expectLine(cursor, '%AI5_BeginLayer');
  const lbLine = cursor.takeRecord();
  const lb = lbLine.text.split(' ', 16);
  // Adobe Illustrator File Format Specification (1998), 9.2: the first operands are visible, preview, enabled, printing, dimmed and hasMultiLayerMasks.
  if (
    lb.length !== 15 ||
    lb[14] !== 'Lb' ||
    lb[6] !== lb[0] ||
    lb[1] !== '1' ||
    (lb[2] !== '0' && lb[2] !== '1') ||
    (lb[3] !== '0' && lb[3] !== '1') ||
    lb[4] !== '0' ||
    lb[5] !== '0' ||
    lb[11] !== '0' ||
    lb[12] !== '50' ||
    lb[13] !== '0'
  ) {
    throw unsupported(`unsupported layer state ${lbLine.text}`, lbLine.offset);
  }
  const nameLine = cursor.takeRecord();
  if (!nameLine.text.endsWith(' Ln')) {
    throw unsupported('layer name is missing', nameLine.offset);
  }
  cursor.work.hold(OBJECT_BYTES + 2 * nameLine.text.length);
  const name = parseNativeLiteral(nameLine.text.slice(0, -3), nameLine.offset);
  const activation = cursor.takeRecord();
  if (activation.text !== '0 AE' && activation.text !== '1 AE') {
    throw unsupported('layer activation is missing', activation.offset);
  }
  skipArtDictionary(cursor);
  expectLine(cursor, lb[2] === '0' ? '1 A' : '0 A');
  const hidden = lb[0] === '0';
  if (hidden) {
    expectLine(cursor, '1 Xw');
  }
  let itemLock = lb[2] === '0';
  if (peekLine(cursor) === '0 A') {
    cursor.takeLine();
    itemLock = false;
  }
  // An empty hidden layer may end right after 1 Xw, as observed in files saved by Illustrator 28 to 31.
  if (!hidden || peekLine(cursor) !== 'LB') {
    expectLine(cursor, '0 Xw');
  }
  const state = initialLayerState(itemLock, registration, gradients, cursor.work);
  const mark = log.mark();
  const read = parseItems(cursor, { ending: 'layer', depth: 0 }, state, log);
  let { items } = read;
  if (state.unusedTransparency !== undefined) {
    throw unsupported(`native transparency line ${state.unusedTransparency.text} is used by no object`, state.unusedTransparency.offset);
  }
  let opacity = 1;
  if (isWriterLayerTrailer(cursor)) {
    const trailer = cursor.takeRecord();
    opacity = unitOf(trailer.text.split(' ')[1], trailer.offset, 'layer opacity');
    // The model has no layer blend mode, so the layer's objects are left out as one construct, as a group's are under its blend mode; a layer with no object paints nothing either way.
    if (!CLIP_OR_LAYER_OPACITY.test(trailer.text) && read.first !== undefined) {
      log.rollback(mark);
      log.skip('object-transparency', read.first, `native layer transparency ${trailer.text}`);
      items = [];
      releaseItems(state, 0);
    }
    expectLine(cursor, '0 0 Xd');
    expectLine(cursor, '7 () XW');
  }
  // Items the layer's blend mode left out create no model level.
  if (state.wrapsClip) {
    checkModelDepth(items, state.groupOffsets, 0);
  }
  expectLine(cursor, 'LB');
  expectLine(cursor, '%AI5_EndLayer--');
  const color: readonly [number, number, number] = [real(lb[8], lbLine.offset), real(lb[9], lbLine.offset), real(lb[10], lbLine.offset)];
  checkKeptDefinitions(items, state, spots);
  noteKeptNames(items, state);
  return { name, visible: lb[0] === '1', printable: lb[3] === '1', locked: lb[2] === '0', opacity, color, items };
};

// A number already at native precision can keep its shortest decimal form without exact decimal formatting.
const nativePrecision = (value: number | Length, offset: number): number => {
  try {
    if (typeof value === 'number') {
      if (value === 0) {
        return 0;
      }
      const text = String(value);
      const point = text.indexOf('.');
      const fraction = point === -1 ? 0 : text.length - point - 1;
      if (!text.includes('e') && fraction <= nativeFractionDigits(value)) {
        return value;
      }
    }
    return Number(formatNativeNumber(value));
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      throw new ParseError('native coordinate is out of range', offset);
    }
    throw error;
  }
};

// A native coordinate becomes a model one by subtracting the first artboard's corner. The writer's top-left origin moves every y down by the artboard height and rounds the result to native precision, so the read rounds the restored value the same way, and rounds on every axis, because Illustrator writes more fractional digits than the writer keeps and a value read must write back as itself.
const shiftedAxis =
  (corner: number): Cursor['modelX'] =>
  (value, offset) =>
    nativePrecision(value - corner, offset);

/** An artboard's edges in native coordinates, y up, as its position points or the cropmarks give them. */
interface NativeBox {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
  readonly name: string | undefined;
  readonly offset: number;
}

// %AI3_Cropmarks gives an artboard as left, bottom, right, top in native coordinates, with y increasing upward; the writer's two origins put its lower-left or upper-left corner at 0 0, and other native data may put it anywhere.
const cropmarksOf = (header: ReadonlyMap<string, LineRecord>): NativeBox & { readonly text: string } => {
  const crop = header.get('%AI3_Cropmarks');
  if (crop === undefined) {
    throw new UnsupportedFeatureError('native header has no %AI3_Cropmarks');
  }
  const [left, bottom, right, top, ...rest] = numbers(crop.text.split(' ', 5), crop.offset);
  if (left === undefined || bottom === undefined || right === undefined || top === undefined || rest.length > 0 || right <= left || top <= bottom) {
    throw unsupported(`unsupported artboard cropmarks ${crop.text}`, crop.offset);
  }
  return { left, bottom, right, top, name: undefined, offset: crop.offset, text: crop.text };
};

const ARTBOARD_ARRAY_END = '%_; (ArtboardArray) ,';
const ENTRY_POINT = /^%_(\S+) (\S+) \/RealPointRelToROrigin$/u;
const ENTRY_POINT_KEY = /^%_ \((PositionPoint[12])\) ,$/u;
// A name is written as raw UTF-8, so it can hold U+2028 and U+2029, which `.` does not match; only CR ends a native line, and a raw LF is still refused.
const ENTRY_NAME = /^%_(\([^\r\n]*\)) \/UnicodeString \(Name\) ,$/u;
const ENTRY_DEFAULT_NAME = /^%_([01]) \/Bool \(IsArtboardDefaultName\) ,$/u;
// The lines of the document data that open a structure, a dictionary, an array or binary data among them, and the lines that close one.
const STRUCTURE_OPEN = /^%_\/(Document|Dictionary|XMLNode|Array|Binary) :(?: .*)?$/u;
const STRUCTURE_CLOSE = /^%_;(?: .*)?$/u;
const ENTRY_KEY = /\((?:PositionPoint[12]|Name|IsArtboardDefaultName)\)\s*,\s*$|RealPointRelToROrigin\s*$/u;
// The bytes an open structure takes on the stack that follows them.
const STRUCTURE_BYTES = 64;

/** One artboard's dictionary, given its lines in turn and then asked for the artboard. */
interface ArtboardReader {
  readonly line: (line: LineRecord) => void;
  readonly end: () => NativeBox;
}

const refusedEntry = ({ text, offset }: LineRecord): UnsupportedFeatureError => unsupported(`unsupported native artboard line ${text}`, offset);

// Reads one artboard's dictionary, its lines in any order. PositionPoint1 is its top-left corner and PositionPoint2 its bottom-right one, IsArtboardDefaultName says whether its name is a default one, and Name is its name, needed unless that flag is 1; each is there exactly once, written exactly, and a line that names one of them in any other way is refused rather than passed over.
const artboardReader = (at: number): ArtboardReader => {
  const points = new Map<string, readonly [number, number]>();
  let name: string | undefined;
  let defaultName: boolean | undefined;
  // A point line, whose key is the next line.
  let point: LineRecord | undefined;
  return {
    line: line => {
      const { text, offset } = line;
      if (point !== undefined) {
        const key = ENTRY_POINT_KEY.exec(text)?.[1];
        if (key === undefined) {
          throw refusedEntry(point);
        }
        if (points.has(key)) {
          throw unsupported(`native artboard has a second ${key}`, point.offset);
        }
        const [, x, y] = ENTRY_POINT.exec(point.text) ?? [];
        points.set(key, [real(x, point.offset), real(y, point.offset)]);
        point = undefined;
        return;
      }
      if (ENTRY_POINT.test(text)) {
        point = line;
        return;
      }
      const named = ENTRY_NAME.exec(text);
      const flag = ENTRY_DEFAULT_NAME.exec(text)?.[1];
      if (named !== null && name === undefined) {
        name = parseNativeLiteral(named[1] ?? '', offset);
      } else if (flag !== undefined && defaultName === undefined) {
        defaultName = flag === '1';
      } else if (ENTRY_KEY.test(text)) {
        throw refusedEntry(line);
      }
    },
    end: () => {
      if (point !== undefined) {
        throw refusedEntry(point);
      }
      const topLeft = points.get('PositionPoint1');
      const bottomRight = points.get('PositionPoint2');
      if (topLeft === undefined || bottomRight === undefined || defaultName === undefined || (!defaultName && name === undefined)) {
        throw unsupported('native artboard lacks a position point, its default-name flag or its name', at);
      }
      const [left, top] = topLeft;
      const [right, bottom] = bottomRight;
      if (right <= left || top <= bottom) {
        throw unsupported('native artboard has no area', at);
      }
      return { left, bottom, right, top, name: defaultName ? undefined : name, offset: at };
    },
  };
};

/** Byte offsets of the first line of a part of the native data and of the line after its last. */
type LineRange = Pick<LayerSpan, 'start' | 'end'>;

// The lines of a part of the native data, without the raster data between them.
const linesOf = function* ({ native, work }: NativeSource, { start, end }: LineRange): Generator<LineRecord, void, undefined> {
  const scanner = new NativeScanner(native, work, start, end);
  for (let record = scanner.next(); record !== undefined; record = scanner.next()) {
    if (record.kind === 'line') {
      yield record;
    }
  }
};

// The artboard array is the array directly in the document data's root dictionary whose closing line is exactly `%_; (ArtboardArray) ,`. The document data's structures are followed in one pass; any other line that names ArtboardArray, a second such array, or a structure left open or closed twice is refused. The range returned starts with the line that opens the array and ends before the one that closes it.
const artboardArrayOf = (source: NativeSource, data: LineRange): LineRange => {
  const stack: Array<{ readonly kind: string; readonly offset: number }> = [];
  let found: LineRange | undefined;
  // The first position point of the document data, and the first after the array.
  let firstPoint: number | undefined;
  let laterPoint: number | undefined;
  for (const { text, offset } of linesOf(source, data)) {
    if (POINT_KEY.test(text)) {
      firstPoint ??= offset;
      laterPoint ??= found === undefined ? undefined : offset;
    }
    const opened = STRUCTURE_OPEN.exec(text)?.[1];
    if (opened !== undefined) {
      source.work.hold(STRUCTURE_BYTES);
      stack.push({ kind: opened, offset });
      continue;
    }
    if (STRUCTURE_CLOSE.test(text)) {
      const closed = stack.pop();
      if (closed === undefined) {
        throw unsupported('native document data closes a structure it never opened', offset);
      }
      source.work.release(STRUCTURE_BYTES);
      if (ARRAY_KEY.test(text)) {
        const [document, root, ...deeper] = stack;
        const atRoot = document?.kind === 'Document' && root?.kind === 'Dictionary' && deeper.length === 0;
        if (text !== ARTBOARD_ARRAY_END || closed.kind !== 'Array' || !atRoot || found !== undefined) {
          throw unsupported(`unsupported native artboard array end ${text}`, offset);
        }
        found = { start: closed.offset, end: offset };
      }
      continue;
    }
    if (ARRAY_KEY.test(text)) {
      throw unsupported(`unsupported native artboard array line ${text}`, offset);
    }
  }
  const [open] = stack;
  if (open !== undefined) {
    throw unsupported('native document data leaves a structure open', open.offset);
  }
  if (found === undefined) {
    throw unsupported('native document data has no artboard array', data.start);
  }
  // A position point outside the artboard array would place an artboard the array leaves out.
  const stray = firstPoint !== undefined && firstPoint < found.start ? firstPoint : laterPoint;
  if (stray !== undefined) {
    throw unsupported('native artboard entry outside the artboard array', stray);
  }
  return found;
};

// Every artboard is a dictionary directly in the artboard array, opened by exactly `%_/Dictionary :` and closed by exactly `%_; ,`. The dictionaries are counted before any is read, so the 1001st is refused for the count whatever it holds; then any other line in the array, and a structure inside a dictionary, are refused. Both passes read each line once.
const artboardEntries = (source: NativeSource, array: LineRange): Array<NativeBox> => {
  let depth = 0;
  let count = 0;
  for (const { text, offset } of linesOf(source, array)) {
    // The line that opens the array.
    if (offset === array.start) {
      continue;
    }
    if (STRUCTURE_OPEN.test(text)) {
      count += depth === 0 ? 1 : 0;
      if (count > ARTBOARD_LIMIT) {
        throw new IllustratorResourceLimitError('native-artboard-count', `native data has more than ${String(ARTBOARD_LIMIT)} artboards`);
      }
      depth++;
    } else if (STRUCTURE_CLOSE.test(text)) {
      depth--;
    }
  }
  if (count === 0) {
    throw unsupported('native artboard array holds no artboard', array.start);
  }
  const entries: Array<NativeBox> = [];
  let reader: ArtboardReader | undefined;
  for (const line of linesOf(source, array)) {
    const { text, offset } = line;
    if (offset === array.start) {
      continue;
    }
    if (reader === undefined) {
      if (text !== '%_/Dictionary :') {
        throw unsupported(`native artboard array holds the line ${text}`, offset);
      }
      reader = artboardReader(offset);
    } else if (text === '%_; ,') {
      entries.push(reader.end());
      reader = undefined;
    } else if (STRUCTURE_OPEN.test(text) || STRUCTURE_CLOSE.test(text)) {
      throw unsupported('native artboard dictionary holds a structure of its own', offset);
    } else {
      reader.line(line);
    }
  }
  return entries;
};

// Edges are compared at native precision, as the reader keeps every coordinate.
const sameEdges = (one: NativeBox, other: NativeBox): boolean =>
  (['left', 'bottom', 'right', 'top'] as const).every(edge => nativePrecision(one[edge], one.offset) === nativePrecision(other[edge], other.offset));

/** The artboards and the bleed the native data defines, with the axes that measure from the first artboard's lower-left corner. */
interface ArtboardsRead extends ModelAxes {
  readonly artboards: ReadonlyArray<Artboard>;
  readonly bleed: Bleed;
  readonly origin: NativeOrigin | undefined;
}

// The bleed on one side: its line written exactly, at most once, or none for 0; a line that names it in any other way is refused rather than passed over.
const bleedOf = (named: ReadonlyMap<string, ReadonlyArray<LineRecord>>, side: string): number => {
  const [first, second] = named.get(side) ?? [];
  if (first === undefined) {
    return 0;
  }
  const exact = new RegExp(String.raw`^%_(\S+) /Real \(Bleed${side}Value\) ,$`, 'u').exec(first.text);
  if (exact === null) {
    throw unsupported(`unsupported native bleed line ${first.text}`, first.offset);
  }
  const value = notNegative(exact[1], first.offset, 'bleed');
  if (second !== undefined) {
    throw unsupported(`unsupported native bleed line ${second.text}`, second.offset);
  }
  return value;
};

// The difference of two native numbers from their exact decimals, rounded to native precision, so that an artboard far from the origin keeps its size to native precision.
const exactDifference = (high: number, low: number, offset: number): number => nativePrecision(subtract(pt(high), pt(low)), offset);

const parseArtboards = (source: NativeSource, { header, artboards: named }: NativeOutline): ArtboardsRead => {
  const crop = cropmarksOf(header);
  let boxes: Array<NativeBox> = [];
  // Native data that names no artboard array and no position point anywhere has one artboard, its cropmarks; otherwise the document data must hold exactly one artboard array, between exactly one begin line and the end line after it.
  if (named.firstKey !== undefined) {
    if (!named.namesArray) {
      throw unsupported('native artboard entry outside an artboard array', named.firstKey);
    }
    const { documentData: data } = named;
    if (data === undefined || data.repeated || data.end?.text !== '%AI9_EndDocumentData') {
      throw unsupported('native data has an artboard array outside document data it can read', data?.end?.offset ?? data?.offset ?? 0);
    }
    boxes = artboardEntries(source, artboardArrayOf(source, { start: data.start, end: data.end.offset }));
  }
  // With one artboard the cropmarks place it and name the native origin, and its name is the first Name entry's unless an entry marks it a default one, as when the model held a single artboard; with several, each entry places and names its own, and the cropmarks must be one of them.
  const { firstName } = named;
  const nameMatch = ENTRY_NAME.exec(firstName?.text ?? '');
  const cropName = nameMatch === null || named.defaultName ? undefined : parseNativeLiteral(nameMatch[1] ?? '', firstName?.offset ?? 0);
  if (boxes.length < 2) {
    boxes = [{ ...crop, name: cropName }];
  } else if (!boxes.some(box => sameEdges(box, crop))) {
    throw unsupported(`artboard cropmarks ${crop.text} are no artboard`, crop.offset);
  }
  const [first = crop] = boxes;
  const modelX = shiftedAxis(first.left);
  const modelY = shiftedAxis(first.bottom);
  // One artboard is measured as items are; several from the exact decimals of their edges.
  const measure = boxes.length > 1 ? exactDifference : (high: number, low: number, offset: number): number => shiftedAxis(low)(high, offset);
  const artboards = boxes.map(({ left, bottom, right, top, name, offset }): Artboard => {
    const width = measure(right, left, offset);
    const height = measure(top, bottom, offset);
    if (width <= 0 || height <= 0) {
      throw unsupported('artboard has no area at native precision', offset);
    }
    const artboard: Artboard = { x: measure(left, first.left, offset), y: measure(bottom, first.bottom, offset), width, height };
    return name === undefined ? artboard : { ...artboard, name };
  });
  const [left, right, top, bottom] = ['Left', 'Right', 'Top', 'Bottom'].map(side => bleedOf(named.bleed, side));
  const origin = first.left !== 0 ? undefined : first.bottom === 0 ? 'artboard-bottom-left' : first.top === 0 ? 'artboard-top-left' : undefined;
  return {
    artboards,
    bleed: { left: left ?? 0, right: right ?? 0, top: top ?? 0, bottom: bottom ?? 0 },
    origin,
    modelX,
    modelY,
    corner: [first.left, first.bottom],
  };
};

// The setup section's markers of blocks the reader does not read. Gradient definitions are read only when a path uses them, so their marker is reported while any is unused.
const unknownSetupBlocks = (markers: ReadonlySet<string>, gradientsUsed: boolean): Array<string> =>
  [...markers].filter(marker => marker !== '%AI5_BeginPalette' && marker !== '%AI9_BeginDocumentData' && (marker !== '%AI5_BeginGradient:' || !gradientsUsed));

// The page's artwork lies between %%EndSetup and %%PageTrailer, all of it in top-level layers, as in this package's output and as observed in files saved by Illustrator 28 to 31; a record there other than a comment would be artwork no layer holds, so it is refused rather than left out unreported.
const refuseOutsideLayers = ({ layers: [first], setupEnd, outsideLayers }: NativeOutline): void => {
  // Without %%EndSetup before the first layer nothing tells setup from artwork, so the data is refused rather than read with what lies before the layer unchecked.
  if (setupEnd === undefined || (first !== undefined && setupEnd > first.start)) {
    throw unsupported('native data has no %%EndSetup before its layers', first?.start ?? 0);
  }
  if (outsideLayers !== undefined) {
    throw unsupported('native content outside a layer', outsideLayers);
  }
};

/**
 * Reads the supported native layer grammar into model coordinates, measured from the first artboard's lower-left corner wherever the native data puts it; the full PDF page date supplies the seconds and zone the native header drops.
 *
 * Content the model cannot hold is left out and counted in `skipped` by kind, or raises `IllustratorUnsupportedFeatureError` with the reason that names its kind when `unsupportedContent` is `'refuse'`. Malformed bytes, numbers and strings raise `ParseError` with their offset in the native data, other grammar outside what the reader supports raises `UnsupportedFeatureError`, groups and clipping groups nested deeper than the writer allows, more than `ARTBOARD_LIMIT` artboards and a line longer than `NATIVE_LINE_LIMIT` raise `ResourceLimitError`, as does a read past the limits of `work`, which counts the bytes and lines read and what the document read holds.
 */
export const readNative = (
  native: Uint8Array,
  lastModified: PdfDate,
  unsupportedContent: UnsupportedNativeContent = 'skip',
  work: NativeWork = unboundedWork(),
): NativeReadResult => {
  const source = { native, work };
  const outline = outlineNative(native, work);
  const { header } = outline;
  const frame = parseArtboards(source, outline);
  const { artboards, bleed } = frame;
  if (outline.openLayer !== undefined) {
    throw new ParseError('native layer is unterminated', outline.openLayer);
  }
  refuseOutsideLayers(outline);
  const log = skipLog(unsupportedContent);
  const spots: SpotAlternates = new Map();
  const registration: RegistrationNames = { first: undefined, painted: false, keptSpots: new Map(), keptSwatches: new Map(), keptGradients: new Set() };
  const gradients = gradientLibrary(source, outline);
  const layers = outline.layers.map(span => parseLayer(cursorFrom(source, span, frame), log, spots, registration, gradients));
  const title = header.get('%%Title');
  const registrationName = keptRegistrationName(registration);
  const read: IllustratorDocument<Uint8Array> = {
    artboards,
    bleed,
    layers,
    lastModified,
    title: parseNativeLiteral(title?.text ?? '()', title?.offset ?? 0),
  };
  const document = registrationName === undefined ? read : { ...read, registrationName };
  const values = new Map([...header].map(([key, line]) => [key, line.text]));
  return {
    document,
    nativeOrigin: frame.origin,
    header: values,
    unknownBlocks: unknownSetupBlocks(outline.setupMarkers, gradients.allUsed()),
    skipped: log.report(),
  };
};
