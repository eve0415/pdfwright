import type { SpotColor } from './illustratorDocument.ts';

import { isUtf8 } from '../native/nativeString.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/** The colorant name bytes on the visible page: `nameBytes` when given, otherwise `name` in UTF-8; the native copy always holds `name` in UTF-8. */
export const pageColorantBytes = (spot: SpotColor): Uint8Array => spot.nameBytes ?? encoder.encode(spot.name);

// The bytes given to one call of String.fromCharCode, well within the arguments every engine accepts.
const KEY_CHUNK = 8192;

/** The key of a name in a Map or Set, one character a byte. It is joined from chunks, so that the key of a name of any length takes no more memory than the name. */
export const spotNameKey = (bytes: Uint8Array): string => {
  const chunks: Array<string> = [];
  for (let start = 0; start < bytes.length; start += KEY_CHUNK) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + KEY_CHUNK)));
  }
  return chunks.join('');
};

/** The name of colorant bytes decoded as UTF-8, with invalid sequences, C0 controls and U+007F replaced by U+FFFD, and the bytes themselves when that name does not encode back to them. */
export const decodeSpotName = (nameBytes: Uint8Array): Pick<SpotColor, 'name' | 'nameBytes'> => {
  const decoded = decoder.decode(nameBytes);
  // The Cc category holds the C0 controls and U+007F, which are replaced, and the C1 controls, which are kept.
  const name = decoded.replaceAll(/\p{Cc}/gu, control => (control.charCodeAt(0) < 128 ? '\uFFFD' : control));
  return name !== decoded || (decoded.includes('\uFFFD') && !isUtf8(nameBytes)) ? { name, nameBytes } : { name };
};

/**
 * Whether the writer accepts a spot of a name `readColorantName` read from these page colorant bytes: a non-empty name without C0 controls or U+007F, which the native copy cannot hold, from at most 127 bytes (ISO 32000-1:2008, Annex C, Table C.1).
 * The writer's other rules then hold as well: only no bytes read as an empty name, a NUL byte, which 7.3.5 excludes, reads as U+0000 in either encoding, and neither decoding gives a lone surrogate.
 */
export const isWritableSpotName = (name: string, bytes: Uint8Array): boolean => {
  for (let index = 0; index < name.length; index++) {
    const unit = name.charCodeAt(index);
    if (unit < 32 || unit === 127) {
      return false;
    }
  }
  return name.length > 0 && bytes.length <= 127;
};
