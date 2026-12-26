import { expect, it } from 'vitest';

import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { atEveryCut } from '../testing/streamCuts.ts';

import { decodeAsciiHex } from './asciiHex.ts';
import { BoundedOutput } from './boundedOutput.ts';

it('ends empty ASCIIHex data at the first byte', () => {
  const bytes = latin1Bytes('>41 42>');
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(decodeAsciiHex(input, new BoundedOutput(0, 'ASCIIHexDecode', undefined))).toStrictEqual({ data: new Uint8Array(), end: 1 });
  }
});
