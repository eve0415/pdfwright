import { expect, it } from 'vitest';

import { byteView } from '../object/spanView.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { atEveryCut } from '../testing/streamCuts.ts';

import { asciiHexEnd } from './asciiHex.ts';

it('ends empty ASCIIHex data at the first byte', () => {
  const bytes = latin1Bytes('>41 42>');
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(asciiHexEnd(byteView(input))).toBe(1);
  }
});
