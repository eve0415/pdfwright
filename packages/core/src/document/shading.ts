import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { DeviceColor } from './color.ts';
import type { ContentNumber } from './contentBuilder.ts';
import type { IccBased, IccColor } from './iccBased.ts';
import type { Separation } from './separation.ts';

import { ValidationError } from '../error/validationError.ts';
import { formatLength } from '../length/length.ts';
import { deterministicLog } from '../number/deterministicMath.ts';
import { formatNumber } from '../number/formatNumber.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';

import { copyColor, DEVICE_COMPONENTS } from './color.ts';

/** A colour at a place along a gradient, from 0 at its start to 1 at its end, placed to the nearest 1/100,000. Two stops at one offset make a hard edge; of several at 0 only the last shows, and of several at 1 only the first, past the ends too. */
export interface ShadingStop {
  readonly offset: number;
  /** A device or ICCBased colour, or a Separation at `tint`. */
  readonly color: DeviceColor | IccColor | Separation;
  /** The tint of a Separation from 0 to 1, which it needs and no other colour takes. */
  readonly tint?: number;
  /**
   * Where between this stop and the next the two colours mix half and half, as a fraction of the distance between them from 0.01 to 0.99, 0.5 by default; the last stop takes none.
   * At a fraction u of the distance the colours a and b mix as a + (b − a)·w, with w = u^(ln 0.5 / ln m) for a midpoint m from 0.5 up and w = 1 − (1 − u)^(ln 0.5 / ln(1 − m)) below.
   */
  readonly midpoint?: number;
}

/** What an axial and a radial shading have in common. */
export interface ShadingCommon {
  /** At least two stops in the order of their offsets, all in one colour space; the colour runs along a line of that space from each stop to the next, evenly but for a stop's `midpoint`, and between an end and the nearest stop is that stop's. */
  readonly stops: ReadonlyArray<ShadingStop>;
  /** Whether the first and last colours go on past the start and past the end; neither does by default, and what lies there is not painted. */
  readonly extend?: readonly [start: boolean, end: boolean];
}

/** A gradient along the line between two points, or between two circles (ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4), in the coordinates of the content that paints it. */
export type ShadingOptions = ShadingCommon &
  (
    | { readonly kind: 'axial'; readonly start: readonly [x: ContentNumber, y: ContentNumber]; readonly end: readonly [x: ContentNumber, y: ContentNumber] }
    | {
        readonly kind: 'radial';
        readonly start: readonly [x: ContentNumber, y: ContentNumber, radius: ContentNumber];
        readonly end: readonly [x: ContentNumber, y: ContentNumber, radius: ContentNumber];
      }
  );

/** A gradient created by, and usable only in, the document that returned it; `ContentBuilder.shading` paints it. */
export interface PdfShading {
  readonly kind: 'PdfShading';
}

/** The colour space a shading's stops share. */
export type ShadingSpace = DeviceColor['kind'] | IccBased | Separation;

const refuse = (message: string): never => {
  throw new ValidationError(message, 'shading-definition');
};

// Places along a gradient are whole numbers of this many parts, so that no precision a save writes reals at can make two of them one.
const PARTS = 100_000;

interface Stop {
  readonly at: number;
  readonly components: ReadonlyArray<number>;
  /** 0.5 where the stop gives none. */
  readonly midpoint: number;
}

type SpaceValue = (space: ShadingSpace) => PdfDirectObject;

// A caller without type checking can pass anything where the types name an object or an array.
const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null;
const isArray = (value: unknown): boolean => Array.isArray(value);

const readStop = (given: ShadingStop, spaceValue: SpaceValue): { readonly space: ShadingSpace; readonly stop: Stop } => {
  if (!isObject(given) || !isObject(given.color)) {
    return refuse('a gradient stop is an object with an offset and a colour');
  }
  const { offset, color, tint, midpoint = 0.5 } = given;
  if (typeof offset !== 'number' || !(offset >= 0 && offset <= 1)) {
    return refuse('a gradient stop offset must be in [0, 1]');
  }
  if (typeof midpoint !== 'number' || !(midpoint >= 0.01 && midpoint <= 0.99)) {
    return refuse('a gradient stop midpoint must be in [0.01, 0.99]');
  }
  const at = Math.round(offset * PARTS);
  if (color.kind === 'Separation') {
    if (typeof tint !== 'number' || !(tint >= 0 && tint <= 1)) {
      return refuse('a gradient stop in a separation needs a tint in [0, 1]');
    }
    return { space: color, stop: { at, components: [tint], midpoint } };
  }
  if (tint !== undefined) {
    return refuse('only a gradient stop in a separation takes a tint');
  }
  if (!isArray(color.components)) {
    return refuse('the components of a gradient colour are an array');
  }
  if (color.kind === 'ICCBased') {
    const { space } = color;
    const family: unknown = isObject(space) ? space.kind : undefined;
    if (family !== 'ICCBased') {
      return refuse('an ICCBased gradient colour needs the space that made it');
    }
    // Refuses a space this document did not create before its method is called.
    spaceValue(space);
    // A colour built by hand is checked as its space checks one.
    return { space, stop: { at, components: space.color(...color.components).components, midpoint } };
  }
  // A caller without type checking can pass any kind, one that only converts to a name included, and a colour built by hand any number of components.
  const kind: unknown = color.kind;
  if (
    typeof kind !== 'string' ||
    !Object.hasOwn(DEVICE_COMPONENTS, kind) ||
    color.components.length !== DEVICE_COMPONENTS[color.kind] ||
    ![...color.components].every(component => typeof component === 'number')
  ) {
    return refuse('a gradient stop needs a device or ICCBased colour with the components of its space, or a separation');
  }
  return { space: color.kind, stop: { at, components: copyColor(color).components, midpoint } };
};

const reals = (values: ReadonlyArray<number>): PdfDirectObject => pdfArray(values.map(value => pdfReal(value)));

const UNIT = pdfArray([pdfInteger(0), pdfInteger(1)]);

// The colours from one stop to the next, and whether the function runs from the second to the first, for a midpoint before the middle.
interface Between {
  readonly value: PdfDirectObject;
  readonly reversed: boolean;
}

// ISO 32000-1:2008, 7.10.3, Table 40: an exponential function gives C0 + x^N × (C1 − C0), linear for an exponent of 1. An exponent of ln 0.5 / ln m gives the half at m, and is at least 1 from 0.5 up, so that no slope is infinite at an end; a midpoint before the middle is that of the colours run backwards.
const between = (from: Stop, to: Stop): Between => {
  const reversed = from.midpoint < 0.5;
  const [start, end] = reversed ? [to, from] : [from, to];
  const middle = reversed ? 1 - from.midpoint : from.midpoint;
  const exponent = middle === 0.5 ? pdfInteger(1) : pdfReal(deterministicLog(0.5) / deterministicLog(middle));
  const value = pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('FunctionType').bytes, pdfInteger(2)],
      [pdfName('Domain').bytes, UNIT],
      [pdfName('C0').bytes, reals(start.components)],
      [pdfName('C1').bytes, reals(end.components)],
      [pdfName('N').bytes, exponent],
    ]),
  );
  return { value, reversed };
};

// The function that gives the colour at each place, and the Domain of the gradient's variable it takes (ISO 32000-1:2008, Tables 80 and 81), 0 to 1 when absent.
// 7.10.4, Table 41: a stitching function's Bounds rise, so two stops at one offset end one range and start the next, and stops before the first range or after the last add none.
const colorFunction = (
  stops: ReadonlyArray<Stop>,
  first: Stop,
  last: Stop,
): { readonly value: PdfDirectObject; readonly domain: PdfDirectObject | undefined } => {
  const padded = [...(first.at > 0 ? [{ ...first, at: 0, midpoint: 0.5 }] : []), ...stops, ...(last.at < PARTS ? [{ ...last, at: PARTS }] : [])];
  const functions: Array<Between> = [];
  const bounds: Array<number> = [];
  for (const [index, to] of padded.entries()) {
    const from = padded[index - 1];
    if (from !== undefined && to.at > from.at) {
      functions.push(between(from, to));
      bounds.push(to.at);
    }
  }
  const [only] = functions;
  if (functions.length === 1 && only?.reversed === false) {
    return { value: only.value, domain: undefined };
  }
  const domain = pdfArray([pdfInteger(0), pdfInteger(PARTS)]);
  const value = pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('FunctionType').bytes, pdfInteger(3)],
      [pdfName('Domain').bytes, domain],
      [pdfName('Functions').bytes, pdfArray(functions.map(({ value: part }) => part))],
      [pdfName('Bounds').bytes, pdfArray(bounds.slice(0, -1).map(bound => pdfInteger(bound)))],
      [pdfName('Encode').bytes, pdfArray(functions.flatMap(({ reversed }) => (reversed ? [pdfInteger(1), pdfInteger(0)] : [pdfInteger(0), pdfInteger(1)])))],
    ]),
  );
  return { value, domain };
};

const negative = (value: ContentNumber | undefined): boolean => (typeof value === 'number' ? value < 0 : value !== undefined && value.numerator < 0n);

const isCoordinate = (value: unknown): boolean =>
  typeof value === 'number' ||
  (typeof value === 'object' &&
    value !== null &&
    'numerator' in value &&
    typeof value.numerator === 'bigint' &&
    'denominator' in value &&
    typeof value.denominator === 'bigint');

// The spread gives an array's holes as undefined, which iteration with every would skip.
const isPlace = (value: ReadonlyArray<ContentNumber>, size: number): boolean =>
  isArray(value) && value.length === size && [...value].every(coordinate => isCoordinate(coordinate));

/** The shading dictionary of a gradient, its colour space given by `spaceValue`, which refuses a space of another document. */
export const shadingObject = (options: ShadingOptions, fractionDigits: number, spaceValue: SpaceValue): PdfDirectObject => {
  if (!isObject(options)) {
    return refuse('the options of a gradient are an object');
  }
  const written = (value: ContentNumber): number =>
    Number(typeof value === 'number' ? formatNumber(value, fractionDigits) : formatLength(value, fractionDigits));
  // A caller without type checking can pass any kind, for which the coordinates have no meaning.
  const kind: string = options.kind;
  const size = kind === 'axial' ? 2 : 3;
  if ((kind !== 'axial' && kind !== 'radial') || !isPlace(options.start, size) || !isPlace(options.end, size)) {
    return refuse('a gradient is axial between two points or radial between two circles');
  }
  const [start, end] = [options.start.map(value => written(value)), options.end.map(value => written(value))];
  // ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4: nothing is painted when the points, or the circles, coincide, or when both radii are 0, and a radius is not negative.
  if (start.every((value, index) => value === end[index])) {
    return refuse('the start and end of a gradient must differ at the written precision');
  }
  if (kind === 'radial' && (negative(options.start[2]) || negative(options.end[2]) || (start[2] === 0 && end[2] === 0))) {
    return refuse('the radii of a gradient must be non-negative, and one of them positive');
  }
  if (!isArray(options.stops)) {
    return refuse('the stops of a gradient are an array');
  }
  // Reads a hole as undefined, unlike map, and refuses the first one before it reads on, unlike a spread, which would copy every hole of a sparse array first.
  const read = Array.from(options.stops, stop => readStop(stop, spaceValue));
  const [first, last] = [read[0], read.at(-1)];
  if (first === undefined || last === undefined || read.length < 2) {
    return refuse('a gradient needs at least two stops');
  }
  if (read.some(({ space }) => space !== first.space)) {
    return refuse('the stops of a gradient must share one colour space');
  }
  if (options.stops.at(-1)?.midpoint !== undefined) {
    return refuse('the last stop of a gradient has no midpoint');
  }
  const stops = read.map(({ stop }) => stop);
  if (options.stops.some(({ offset }, index) => offset < (options.stops[index - 1]?.offset ?? 0))) {
    return refuse('the offsets of gradient stops must not fall');
  }
  const given: unknown = options.extend === undefined ? [false, false] : options.extend;
  const extend: ReadonlyArray<unknown> = Array.isArray(given) ? given : [];
  const [extendStart, extendEnd] = extend;
  if (extend.length !== 2 || typeof extendStart !== 'boolean' || typeof extendEnd !== 'boolean') {
    return refuse('extend says for the start and the end of a gradient whether it goes on');
  }
  const { value, domain } = colorFunction(stops, first.stop, last.stop);
  // ISO 32000-1:2008, 8.7.4.3, Table 78, and Tables 80 and 81.
  const entries = new PdfDictionaryEntries([
    [pdfName('ShadingType').bytes, pdfInteger(kind === 'axial' ? 2 : 3)],
    [pdfName('ColorSpace').bytes, spaceValue(first.space)],
    [pdfName('Coords').bytes, pdfArray([...options.start, ...options.end].map(value => pdfReal(value)))],
    [pdfName('Function').bytes, value],
    [
      pdfName('Extend').bytes,
      pdfArray([
        { kind: 'boolean', value: extendStart },
        { kind: 'boolean', value: extendEnd },
      ]),
    ],
  ]);
  if (domain !== undefined) {
    entries.set(pdfName('Domain').bytes, domain);
  }
  return pdfDictionary(entries);
};

/** Where a document wrote a shading. */
export interface ShadingRecord {
  readonly reference: PdfReference;
}
