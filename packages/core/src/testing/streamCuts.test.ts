import { describe, expect, it } from 'vitest';

import { atEveryCut } from './streamCuts.ts';

describe('stream cuts', () => {
  it('visits every interior byte boundary exactly once', () => {
    expect([
      [...atEveryCut(new Uint8Array())],
      [...atEveryCut(Uint8Array.of(17))],
      [...atEveryCut(Uint8Array.of(17, 29))],
      [...atEveryCut(Uint8Array.of(17, 29, 43))],
    ]).toStrictEqual([
      [],
      [],
      [{ byteLength: 2, spans: [Uint8Array.of(17), Uint8Array.of(29)] }],
      [
        { byteLength: 3, spans: [Uint8Array.of(17), Uint8Array.of(29, 43)] },
        { byteLength: 3, spans: [Uint8Array.of(17, 29), Uint8Array.of(43)] },
      ],
    ]);
  });
});
