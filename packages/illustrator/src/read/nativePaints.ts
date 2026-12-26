import type { Paint, SpotColor } from '../model/illustratorDocument.ts';
import type { Decimal } from './nativeNumbers.ts';
import type { LineRecord } from './nativeOutline.ts';

import { ParseError } from '@pdfwright/core';

import { IllustratorParseError } from '../error/illustratorParseError.ts';
import { decodeSpotName, spotNameKey } from '../model/spotName.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';

import { decimalOf, equalsInteger, outsideUnit, unitOf } from './nativeNumbers.ts';
import { matchLiteralLine, parseNativeLiteral, parseNativeLiteralBytes } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

export const cmykOf = (match: ReadonlyArray<string | undefined>, offset: number): readonly [number, number, number, number] => [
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

export const readSpotName = (literal: string, offset: number): Pick<SpotColor, 'name' | 'nameBytes'> =>
  decodeSpotName(parseNativeLiteralBytes(literal, offset));

// Check the decimal before conversion to a number so values immediately outside an endpoint cannot round onto it.
export const spotUnit = (token: string | undefined, offset: number): number => {
  const decimal = decimalOf(token, offset, 'native-spot-operands');
  if (outsideUnit(decimal)) {
    throw new IllustratorParseError('native RGB spot component or tint is outside 0 to 1', offset, 'native-spot-range');
  }
  return Number(token) || 0;
};

export const readRgbSpot = ({ text, offset }: LineRecord): Paint => {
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

export const parsePaint = ({ text, offset }: LineRecord): Paint => {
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

// The text a paint shares with every equal one. JSON gives each byte of nameBytes a key of its own, many characters long, so such a name, which its bytes determine, is given as text.
export const paintIdentity = (paint: Paint): string =>
  paint.kind === 'spot' && paint.spot.nameBytes !== undefined
    ? `bytes ${spotNameKey(paint.spot.nameBytes)} ${JSON.stringify([paint.spot.alternate, paint.tint])}`
    : JSON.stringify(paint);
