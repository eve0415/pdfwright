import type { SpotColor } from './illustratorDocument.ts';

import { isUtf8 } from '../native/nativeString.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/** The colorant name bytes on the visible page: `nameBytes` when given, otherwise `name` in UTF-8; the native copy always holds `name` in UTF-8. */
export const pageColorantBytes = (spot: SpotColor): Uint8Array => spot.nameBytes ?? encoder.encode(spot.name);

export const spotNameKey = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

/** The name of colorant bytes decoded as UTF-8, with invalid sequences, C0 controls and U+007F replaced by U+FFFD, and the bytes themselves when that name does not encode back to them. */
export const decodeSpotName = (nameBytes: Uint8Array): Pick<SpotColor, 'name' | 'nameBytes'> => {
  const decoded = decoder.decode(nameBytes);
  let name = '';
  for (const character of decoded) {
    const code = character.charCodeAt(0);
    name += code < 32 || code === 127 ? '\uFFFD' : character;
  }
  return name !== decoded || (decoded.includes('\uFFFD') && !isUtf8(nameBytes)) ? { name, nameBytes } : { name };
};
