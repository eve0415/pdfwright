import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

// ISO 32000-1:2008, 7.3.5 defines a name as "a sequence of any characters (8-bit values) except null"; Annex C, Table C.1 limits a name to 127 bytes.
export const acceptsName = (bytes: Uint8Array): boolean => bytes.length <= 127 && !bytes.includes(0);

/** Refuses the bytes of a name from a caller that `acceptsName` does not accept. */
export const assertNameBytes = (bytes: Uint8Array): void => {
  if (!acceptsName(bytes)) {
    throw new InvalidArgumentError('a name must have at most 127 bytes and no null byte');
  }
};

/** Whether a name written as `bytes` is `text`, a name of ASCII characters: their lengths are compared first and then their bytes, so that comparing a name of any length with `text` takes at most as many steps as `text` has characters. */
export const nameIs = (bytes: Uint8Array, text: string): boolean => {
  if (bytes.length !== text.length) {
    return false;
  }
  for (const [index, byte] of bytes.entries()) {
    if (byte !== text.charCodeAt(index)) {
      return false;
    }
  }
  return true;
};
