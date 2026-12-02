import type { StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput } from './boundedOutput.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { ParseError } from '../error/parseError.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { isWhitespace } from '../parse/characterClass.ts';

const hexValue = (byte: number): number => {
  if (byte >= 0x30 && byte <= 0x39) {
    return byte - 0x30;
  }
  if (byte >= 0x41 && byte <= 0x46) {
    return byte - 0x37;
  }
  if (byte >= 0x61 && byte <= 0x66) {
    return byte - 0x57;
  }
  return -1;
};

/** Where ASCIIHexDecode data ends: the offset after its EOD marker `>`, or undefined where none comes (ISO 32000-1:2008, 7.4.2). */
export const asciiHexEnd = (data: StreamBytes): number | undefined => {
  if (isUint8Array(data)) {
    const marker = data.indexOf(0x3e);
    return marker >= 0 ? marker + 1 : undefined;
  }
  let offset = 0;
  for (const span of data.spans) {
    const marker = span.indexOf(0x3e);
    if (marker >= 0) {
      return offset + marker + 1;
    }
    offset += span.length;
  }
  return undefined;
};

/**
 * Decodes ASCIIHexDecode data into `output`, which refuses output past its limit; ParseError for a character that is not a hexadecimal digit.
 * ISO 32000-1:2008, 7.4.2: "All white-space characters ... shall be ignored. A GREATER-THAN SIGN (3Eh) indicates EOD. Any other characters shall cause an error. If the filter encounters the EOD marker after reading an odd number of hexadecimal digits, it shall behave as if a 0 (zero) followed the last digit."
 */
export const decodeAsciiHex = (data: StreamBytes, output: BoundedOutput): Uint8Array => {
  let high = -1;
  let base = 0;
  spans: for (const span of streamSpans(data)) {
    for (let offset = 0; offset < span.length; offset++) {
      const byte = span[offset] ?? 0;
      if (byte === 0x3e) {
        break spans;
      }
      if (isWhitespace(byte)) {
        continue;
      }
      const value = hexValue(byte);
      if (value < 0) {
        throw new ParseError('ASCIIHexDecode data holds a character that is not a hexadecimal digit', base + offset);
      }
      if (high < 0) {
        high = value;
      } else {
        output.push(high * 16 + value);
        high = -1;
      }
    }
    base += span.length;
  }
  if (high >= 0) {
    output.push(high * 16);
  }
  return output.toUint8Array();
};
