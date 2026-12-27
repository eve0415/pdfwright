import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from './invalidArgumentError.ts';
import { optionReader } from './optionReader.ts';

const reader = optionReader('encodePng', 'png-options');

const MODES = ['strict', 'normal'] as const;

interface Refusal {
  readonly reason: string | undefined;
  readonly argument: string | undefined;
  readonly message: string;
}

// The fields of the refusal a reading throws, or undefined when it throws none; an error of another class is thrown on.
const refusal = (read: () => number | string | undefined): Refusal | undefined => {
  try {
    read();
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      return { reason: error.reason, argument: error.argument, message: error.message };
    }
    throw error;
  }
  return undefined;
};

const refusedAs = (name: string, message: string): Refusal => ({ reason: 'png-options', argument: `options.${name}`, message });

describe('optionReader', () => {
  it('reads an integer from the least it takes to the largest safe integer', () => {
    const largest = Number.MAX_SAFE_INTEGER;
    expect([
      [0, 1, largest].map(value => reader.nonNegative('limit', value)),
      [1, 2, largest].map(value => reader.positive('limit', value)),
      [1, 2, largest].map(value => reader.requiredPositive('limit', value)),
    ]).toStrictEqual([
      [0, 1, largest],
      [1, 2, largest],
      [1, 2, largest],
    ]);
  });

  it.each([
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Infinity],
    ['9007199254740992', Number.MAX_SAFE_INTEGER + 1],
    ['"1"', '1'],
    ['null', null],
    ['bigint', 1n],
  ])('refuses %s as an integer', (shown, value) => {
    const refused = refusedAs('limit', `encodePng: limit ${shown} is not a positive safe integer`);
    expect([
      refusal(() => reader.nonNegative('limit', value)),
      refusal(() => reader.positive('limit', value)),
      refusal(() => reader.requiredPositive('limit', value)),
    ]).toStrictEqual([refusedAs('limit', `encodePng: limit ${shown} is not a non-negative safe integer`), refused, refused]);
  });

  it('refuses 0 as a positive integer', () => {
    const refused = refusedAs('limit', 'encodePng: limit 0 is not a positive safe integer');
    expect([refusal(() => reader.positive('limit', 0)), refusal(() => reader.requiredPositive('limit', 0))]).toStrictEqual([refused, refused]);
  });

  it('gives undefined for an absent option, except one the call cannot do without', () => {
    expect([
      reader.nonNegative('limit', undefined),
      reader.positive('limit', undefined),
      reader.oneOf('mode', undefined, MODES),
      refusal(() => reader.requiredPositive('size.width', undefined)),
    ]).toStrictEqual([undefined, undefined, undefined, refusedAs('size.width', 'encodePng: size.width undefined is not a positive safe integer')]);
  });

  it('reads one of the listed strings and refuses every other value, null included', () => {
    expect([reader.oneOf('mode', 'strict', MODES), reader.oneOf('mode', 'normal', MODES)]).toStrictEqual(['strict', 'normal']);
    expect([refusal(() => reader.oneOf('mode', 'Strict', MODES)), refusal(() => reader.oneOf('mode', null, MODES))]).toStrictEqual([
      refusedAs('mode', 'encodePng: mode "Strict" is not one of strict, normal'),
      refusedAs('mode', 'encodePng: mode null is not one of strict, normal'),
    ]);
  });

  it('names the options themselves without a path', () => {
    expect(reader.refused('options', null, 'an object')).toMatchObject({
      reason: 'png-options',
      argument: 'options',
      message: 'encodePng: options null is not an object',
    });
  });
});
