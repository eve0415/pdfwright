import { describe, expect, it } from 'vitest';

import { streamResolutionChain } from './streamResolutionChain.ts';

describe('stream length resolution chains', () => {
  it('keeps data on the first stream and ends each chain with a direct length', () => {
    expect([
      streamResolutionChain(7, 0, '/Type/Metadata', 'abc'),
      streamResolutionChain(7, 1, '/Type/Metadata', 'abc'),
      streamResolutionChain(7, 3, '/Type/Metadata', 'abc'),
    ]).toStrictEqual([
      [],
      [{ number: 7, body: '<</Type/Metadata/Length 3>>\nstream\nabc\nendstream' }],
      [
        { number: 7, body: '<</Type/Metadata/Length 8 0 R>>\nstream\nabc\nendstream' },
        { number: 8, body: '<</Length 9 0 R>>\nstream\n\nendstream' },
        { number: 9, body: '<</Length 0>>\nstream\n\nendstream' },
      ],
    ]);
  });
});
