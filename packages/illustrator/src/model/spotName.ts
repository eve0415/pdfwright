import type { SpotColor } from './illustratorDocument.ts';

import { isUtf8 } from '../native/nativeString.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

export const spotNameBytes = (spot: SpotColor): Uint8Array => spot.nameBytes ?? encoder.encode(spot.name);

export const spotNameKey = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

export const decodeSpotName = (nameBytes: Uint8Array): Pick<SpotColor, 'name' | 'nameBytes'> => {
  const decoded = decoder.decode(nameBytes);
  let name = '';
  for (const character of decoded) {
    const code = character.charCodeAt(0);
    name += code < 32 || code === 127 ? '\uFFFD' : character;
  }
  return name !== decoded || (decoded.includes('\uFFFD') && !isUtf8(nameBytes)) ? { name, nameBytes } : { name };
};
