import type { Gradient, GradientPaint, GradientStop, GradientStopColor, SpotColor, Subpath } from '../model/illustratorDocument.ts';
import type { GradientRamp } from '../syntax/gradientRamp.ts';
import type { Cursor, NativeSource } from './nativeCursor.ts';
import type { LineRecord, NativeOutline } from './nativeOutline.ts';

import { InvalidArgumentError, ParseError, UnsupportedFeatureError } from '@pdfwright/core';

import { decodeSpotName, spotNameKey } from '../model/spotName.ts';
import { canonicalLinear, gradientRamp, radialRamp } from '../syntax/gradientRamp.ts';

import { LAYER_LINE_WEIGHT } from './nativeCursor.ts';
import { SPOT_BYTES } from './nativeHeld.ts';
import { numbers, real, unitOf } from './nativeNumbers.ts';
import { cmykOf, readSpotName, spotUnit } from './nativePaints.ts';
import { NativeScanner, matchLiteralLine, parseNativeLiteralBytes } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

/** A gradient definition as read: its name, its stops in ramp order, and the offset of the line that defines each spot stop. */
export interface GradientRead {
  readonly kind: 'linear' | 'radial';
  readonly name: string;
  readonly stops: ReadonlyArray<GradientStop>;
  readonly spotOffsets: ReadonlyArray<readonly [SpotColor, number]>;
}

/** The setup section's gradient definitions, each read when a path first uses it. */
export interface GradientLibrary {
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

export const gradientLibrary = (source: NativeSource, { gradients: found, last }: NativeOutline): GradientLibrary => {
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
export interface GradientLines {
  readonly radial: boolean;
  readonly bg: LineRecord;
  readonly xm: LineRecord;
}

// The absolute corner lies on the start line. Regenerate both lines to reject unsupported placements even when the direction agrees.
export const readGradientFill = (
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
