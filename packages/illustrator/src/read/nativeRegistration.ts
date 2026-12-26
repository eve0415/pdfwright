import type { Paint, ProcessSwatch, SpotColor } from '../model/illustratorDocument.ts';
import type { GradientRead } from './nativeGradients.ts';
import type { LineRecord } from './nativeOutline.ts';

import { IllustratorParseError } from '../error/illustratorParseError.ts';
import { DEFAULT_REGISTRATION_NAME } from '../model/documentLimits.ts';
import { decodeSpotName, spotNameKey } from '../model/spotName.ts';

import { decimalOf, equalsInteger } from './nativeNumbers.ts';
import { spotUnit } from './nativePaints.ts';
import { matchLiteralLine, parseNativeLiteralBytes } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

const REGISTRATION_PAINT = [/^(\S+) (\S+) (\S+) (\S+) /u, /^ (\S+) X[sS]$/u] as const;

/** The registration swatch the native copy names, which Illustrator localizes, as the bytes of its first registration paint, and the spots and process swatches retained so far, which share its names, with the offsets of their definitions. */
export interface RegistrationNames {
  first: { readonly key: string; readonly name: string } | undefined;
  /** Whether a retained path paints registration. */
  painted: boolean;
  readonly keptSpots: Map<SpotColor, number>;
  readonly keptSwatches: Map<ProcessSwatch, number>;
  /** The gradient definitions retained art fills with, whose spots are checked and kept once, however many paths and layers use them. */
  readonly keptGradients: Set<GradientRead>;
}

// Registration: the CMYK components 1 1 1 1, the name of the registration swatch and a tint counted down from full ink, as the spot operators count it, in the colorant All on the page (ISO 32000-1:2008, 8.6.6.4). Illustrator has one registration swatch, so every registration paint names it alike.
export const readRegistration = ({ text, offset }: LineRecord, names: RegistrationNames): Paint => {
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

// The registration name a document read gives, when retained art paints registration under a name other than the default. Illustrator names each swatch of a document once, so a retained spot or process swatch whose decoded name is that name is refused, as the model's validation refuses it; a file that paints no registration names no registration swatch, so none is refused there.
export const keptRegistrationName = ({ first, painted, keptSpots, keptSwatches }: RegistrationNames): string | undefined => {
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
