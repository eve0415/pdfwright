import type { PdfDirectObject } from '../../object/pdfObject.ts';

import { latin1, numberOf } from '../../font/fontValues.ts';
import { VALUE_WEIGHT } from '../../parse/parseObject.ts';
import { currentMeter } from '../operation.ts';

// Compare dictionary values independently of key order and of the spelling of names and strings.
type Comparable = string | number | boolean | ReadonlyArray<Comparable>;

const comparable = (value: PdfDirectObject): Comparable => {
  currentMeter().charge(VALUE_WEIGHT);
  switch (value.kind) {
    case 'dictionary':
      return [
        'dictionary',
        [...value.entries.entries()]
          .map(([key, item]) => [latin1(key), comparable(item)] as const)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      ];
    case 'array':
      return ['array', value.items.map(comparable)];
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

/** A key for comparing group dictionaries as PDF values, including any references they contain. */
export const groupValue = (value: Extract<PdfDirectObject, { kind: 'dictionary' }>): string => JSON.stringify(comparable(value));
