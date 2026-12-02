import { expect, it } from 'vitest';

import { byteView } from '../bytes/spanView.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { atEveryCut } from '../testing/streamCuts.ts';

import { ascii85End } from './ascii85.ts';

it('refuses a tilde followed by a byte other than the ASCII85 terminator', () => {
  const bytes = latin1Bytes('5sb~x5sb~>');
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(ascii85End(byteView(input))).toBeUndefined();
  }
});
