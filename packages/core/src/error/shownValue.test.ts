import { expect, it } from 'vitest';

import { shownValue } from './shownValue.ts';

it('quotes a string, shows a number or boolean as it is written and null as null and anything else by its type, without serializing it', () => {
  const circular: Array<unknown> = [];
  circular.push(circular);
  const values: ReadonlyArray<unknown> = ['once', 1.5, Number.NaN, false, null, undefined, 10n, Symbol('s'), circular, [1, 2], () => 0];
  expect(values.map(value => shownValue(value))).toStrictEqual([
    '"once"',
    '1.5',
    'NaN',
    'false',
    'null',
    'undefined',
    'bigint',
    'symbol',
    'object',
    'object',
    'function',
  ]);
});
