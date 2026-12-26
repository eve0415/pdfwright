import type { InvalidArgumentReason } from './invalidArgumentError.ts';

import { InvalidArgumentError } from './invalidArgumentError.ts';
import { shownValue } from './shownValue.ts';

/** Whether a value from a caller is an array, its items unknown rather than any. */
export const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

/**
 * Reads the options of one call, as `unknown`, since a caller without type checking can pass anything.
 * Throughout the library an option that is undefined is absent and takes its default, and null is a value like any other, refused by every reader here: the readers give undefined for an absent option, so `reader.positive('maxGlyphs', options.maxGlyphs) ?? MAX_GLYPHS` applies a default.
 * `name` is the option's path below the options, such as `size.width`.
 */
export interface OptionReader {
  /** The InvalidArgumentError for an option that is not `expected`, with the call's reason and the argument `options.` and `name`, or `options` for the options themselves, named `options`. For the checks the readers below do not make. */
  readonly refused: (name: string, value: unknown, expected: string) => InvalidArgumentError;
  /** Refuses options that are not an object, an array included. */
  readonly object: (options: unknown) => void;
  /**
   * A limit on the work of the call, such as `maxOperations`: a safe integer of `least`, 0 when it is not given, or more.
   * Its refusal carries the reason `invalid-limit` rather than the call's own, so that a bad limit is told the same way whichever function is given it.
   */
  readonly limit: (name: string, value: unknown, least?: number) => number | undefined;
  /** A limit as `limit` reads it that may also be `Infinity`, which bounds nothing. */
  readonly unboundedLimit: (name: string, value: unknown) => number | undefined;
  /** A non-negative safe integer that is not a limit. */
  readonly nonNegative: (name: string, value: unknown) => number | undefined;
  /** A positive safe integer. */
  readonly positive: (name: string, value: unknown) => number | undefined;
  /** A positive safe integer the call cannot do without, so that undefined is refused too. */
  readonly requiredPositive: (name: string, value: unknown) => number;
  /** One of the strings of `allowed`, which the refusal lists in their order. */
  readonly oneOf: <const T extends string>(name: string, value: unknown, allowed: ReadonlyArray<T>) => T | undefined;
}

const integerFrom = (least: number): string =>
  least === 0 ? 'a non-negative safe integer' : least === 1 ? 'a positive safe integer' : `a safe integer of at least ${String(least)}`;

/** The refusal of the limit `name` of the public function `call`, for a limit that is not `expected`. */
export const refusedLimit = (call: string, name: string, value: unknown, expected: string): InvalidArgumentError =>
  new InvalidArgumentError(`${call}: ${name} ${shownValue(value)} is not ${expected}`, 'invalid-limit', `options.${name}`);

/** The limit `name` of the public function `call`, as `OptionReader.limit` reads it, for a module several functions read their limits through. */
export const readLimit = (call: string, name: string, value: unknown, least = 0): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < least) {
    throw refusedLimit(call, name, value, integerFrom(least));
  }
  return value;
};

/** The option reader of the public function `call`, whose refusals carry `reason`. */
export const optionReader = (call: string, reason: InvalidArgumentReason): OptionReader => {
  const refused = (name: string, value: unknown, expected: string): InvalidArgumentError =>
    new InvalidArgumentError(`${call}: ${name} ${shownValue(value)} is not ${expected}`, reason, name === 'options' ? name : `options.${name}`);
  const nonNegative = (name: string, value: unknown): number | undefined => {
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw refused(name, value, 'a non-negative safe integer');
    }
    return value;
  };
  const requiredPositive = (name: string, value: unknown): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw refused(name, value, 'a positive safe integer');
    }
    return value;
  };
  return {
    refused,
    object: options => {
      if (typeof options !== 'object' || options === null || Array.isArray(options)) {
        throw refused('options', options, 'an object');
      }
    },
    limit: (name, value, least) => readLimit(call, name, value, least),
    unboundedLimit: (name, value) => {
      if (value === Number.POSITIVE_INFINITY) {
        return value;
      }
      if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
        throw refusedLimit(call, name, value, `${integerFrom(0)} or Infinity`);
      }
      return value;
    },
    nonNegative,
    positive: (name, value) => (value === undefined ? undefined : requiredPositive(name, value)),
    requiredPositive,
    oneOf: (name, value, allowed) => {
      if (value === undefined) {
        return undefined;
      }
      const chosen = allowed.find(item => item === value);
      if (chosen === undefined) {
        throw refused(name, value, `one of ${allowed.join(', ')}`);
      }
      return chosen;
    },
  };
};
