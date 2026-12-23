import type { MemoryStreamBytes, SegmentedStreamBytes } from '../object/streamBytes.ts';
import type { Arbitrary } from 'fast-check';

import * as fc from 'fast-check';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';

export const atEveryCut = function* (data: Uint8Array): Generator<SegmentedStreamBytes> {
  for (let cut = 1; cut < data.length; cut++) {
    yield { byteLength: data.length, spans: [data.subarray(0, cut), data.subarray(cut)] };
  }
};

export const cutPositions: Arbitrary<Array<number>> = fc.array(fc.nat(), { minLength: 1, maxLength: 24 });

export const atCuts = (data: Uint8Array, positions: ReadonlyArray<number>): MemoryStreamBytes => {
  if (data.length < 2 || positions.length === 0) {
    return data;
  }
  const cuts = [...new Set(positions.map(position => 1 + (position % (data.length - 1))))].sort((a, b) => a - b);
  let start = 0;
  const spans = [...cuts, data.length].map(end => {
    const span = data.subarray(start, end);
    start = end;
    return span;
  });
  return { byteLength: data.length, spans };
};

type Outcome<T> =
  | { readonly value: T }
  | { readonly type: new (...args: Array<never>) => Error; readonly reason: ParseError['reason']; readonly offset: number }
  | { readonly type: new (...args: Array<never>) => Error; readonly reason: ResourceLimitError['reason'] | UnsupportedFeatureError['reason'] };

export const outcome = <T>(decode: () => T): Outcome<T> => {
  try {
    return { value: decode() };
  } catch (error) {
    if (error instanceof ParseError) {
      return { type: ParseError, reason: error.reason, offset: error.offset };
    }
    if (error instanceof ResourceLimitError || error instanceof UnsupportedFeatureError) {
      return { type: error instanceof ResourceLimitError ? ResourceLimitError : UnsupportedFeatureError, reason: error.reason };
    }
    throw error;
  }
};
