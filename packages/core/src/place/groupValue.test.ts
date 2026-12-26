import type { PdfDirectObject } from '../object/pdfObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { latin1, numberOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { DEFAULT_COPY_LIMITS } from '../object/valueWalk.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { parseObject } from '../parse/parseObject.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { groupValue } from './groupValue.ts';

type Dictionary = Extract<PdfDirectObject, { kind: 'dictionary' }>;
type Comparable = string | number | boolean | ReadonlyArray<Comparable>;

const recursiveValue = (value: PdfDirectObject): Comparable => {
  switch (value.kind) {
    case 'dictionary':
      return [
        'dictionary',
        [...value.entries.entries()]
          .map(([key, item]) => [latin1(key), recursiveValue(item)] as const)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      ];
    case 'array':
      return ['array', value.items.map(recursiveValue)];
    case 'reference':
      return ['reference', value.objectNumber, value.generation];
    case 'null':
      return ['null'];
    case 'name':
    case 'string':
    case 'invalid':
      return [value.kind, latin1(value.bytes)];
    case 'real':
      return ['real', Math.fround(numberOf(value) ?? 0)];
    default:
      return [value.kind, value.value];
  }
};

const readValue = (text: string): PdfDirectObject =>
  parseObject(
    new Lexer({ bytes: latin1Bytes(text), base: 0, final: true }, 0, {
      warn: warning => {
        throw new Error(warning.detail);
      },
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
    }),
    256,
  );

const nestedValue = (number: string, item: number): PdfDirectObject => readValue(`[<</Z [${number} ${String(item)}]/A [(x) /N 3 1 R true null]>>]`);

const comparisonGroup = (left: PdfDirectObject, right: PdfDirectObject, reverse = false): Dictionary => {
  const entries = [
    [pdfName('Type').bytes, pdfName('OCG')],
    [pdfName('Left').bytes, left],
    [pdfName('Right').bytes, right],
  ] as const;
  return pdfDictionary(new PdfDictionaryEntries(reverse ? [...entries].reverse() : entries));
};

const nestedGroup = (value: PdfDirectObject, depth: number): Dictionary => {
  let deep = value;
  for (let level = 0; level < depth; level++) {
    deep = pdfArray([deep]);
  }
  return pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('Type').bytes, pdfName('OCG')],
      [pdfName('Deep').bytes, deep],
    ]),
  );
};

const compare = (group: Dictionary, maxProcessedBytes: number) =>
  withOperation([], { maxProcessedBytes, maxImageBytes: 0 }, () => ({ key: groupValue(group), used: currentMeter().used }));

it('compares groups nested 100,000 levels deep within the operation work budget', () => {
  const depth = 100_000;
  const group = nestedGroup(pdfInteger(7), depth);
  const cost = (depth + 3) * VALUE_WEIGHT;
  expect(compare(group, cost)).toStrictEqual({
    key: `["dictionary",[["Deep",${'["array",['.repeat(depth)}["integer",7]${']]'.repeat(depth)}],["Type",["name","OCG"]]]]`,
    used: cost,
  });
  const over = () => compare(group, cost - 1);
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
});

it('bounds repeated values in a deeply nested group', () => {
  const depth = DEFAULT_COPY_LIMITS.recursionDepth;
  const limit = DEFAULT_COPY_LIMITS.maxRepeatedValues;
  const groupWithSharing = (size: number): Dictionary => {
    const shared = pdfArray(Array<PdfDirectObject>(size).fill(pdfInteger(7)));
    return nestedGroup(pdfArray([shared, shared]), depth);
  };
  const sharedKey = `["array",[${'["integer",7],'.repeat(limit - 1)}["integer",7]]]`;
  const cost = (depth + 5 + 2 * limit) * VALUE_WEIGHT;
  expect(compare(groupWithSharing(limit), cost)).toStrictEqual({
    key: `["dictionary",[["Deep",${'["array",['.repeat(depth)}["array",[${sharedKey},${sharedKey}]]${']]'.repeat(depth)}],["Type",["name","OCG"]]]]`,
    used: cost,
  });
  const over = () => compare(groupWithSharing(limit + 1), cost + 2 * VALUE_WEIGHT);
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
});

describe('properties', () => {
  it('agrees with recursive comparison on generated group dictionaries', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 999 }), fc.integer({ min: -999, max: 999 }), (fraction, marker) => {
        const digits = String(fraction).padStart(3, '0');
        const shared = nestedValue(`.${digits}`, marker);
        const base = comparisonGroup(shared, shared);
        const same = nestedValue(`.${digits}`, marker);
        const variants = [
          comparisonGroup(same, same),
          comparisonGroup(same, nestedValue(`.${digits}`, marker + 1)),
          comparisonGroup(same, same, true),
          comparisonGroup(nestedValue(`+00.${digits}00`, marker), nestedValue(`+00.${digits}00000000001`, marker)),
          comparisonGroup(same, nestedValue(`.${digits}`, marker)),
        ];
        const recursive = JSON.stringify(recursiveValue(base));
        const referenceVerdicts = variants.map(value => JSON.stringify(recursiveValue(value)) === recursive);
        const iterative = compare(base, 100 * VALUE_WEIGHT).key;
        expect(referenceVerdicts).toStrictEqual([true, false, true, true, true]);
        expect(variants.map(value => compare(value, 100 * VALUE_WEIGHT).key === iterative)).toStrictEqual(referenceVerdicts);
      }),
    );
  });
});

it.each([
  { name: 'reference generations', values: [pdfReference(8, 1), pdfReference(8, 1), pdfReference(8, 2)] },
  { name: 'fractional real values', values: [pdfReal(1.25), pdfReal(1.25), pdfReal(1.75)] },
])('keeps distinct $name in group keys', ({ values }) => {
  const keys = withOperation([], { maxProcessedBytes: 100_000, maxImageBytes: 0 }, () =>
    values.map(value => groupValue(pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, value]])))),
  );
  expect(keys.map(left => keys.map(right => left === right))).toStrictEqual([
    [true, true, false],
    [true, true, false],
    [false, false, true],
  ]);
});
