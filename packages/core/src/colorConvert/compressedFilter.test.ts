import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ImageEncoding } from './compressedFilter.ts';

import { expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { outcome } from '../testing/streamCuts.ts';

import { imageEncoding } from './compressedFilter.ts';

const NULL: PdfDirectObject = { kind: 'null' };

// Reads `filter`, object 20 being the name DCT, 21 an array that names it and 22 null, with the items it charges.
const read = (filter: PdfDirectObject | undefined): readonly [ImageEncoding, number] => {
  const objects = new Map<number, PdfDirectObject>([
    [20, pdfName('DCT')],
    [21, pdfArray([pdfName('A85'), pdfReference(20, 0)])],
    [22, NULL],
  ]);
  return inOperation(() => {
    const encoding = imageEncoding(filter, value => (value?.kind === 'reference' ? objects.get(value.objectNumber) : value));
    return [encoding, currentMeter().used / VALUE_WEIGHT];
  });
};

const chain = (count: number, last: PdfDirectObject): PdfDirectObject => pdfArray([...Array.from({ length: count - 1 }, () => pdfName('AHx')), last]);
const unknown: PdfDirectObject = { kind: 'name', bytes: latin1Bytes('N'.repeat(300)) };

// ISO 32000-1:2008, 8.9.7, Table 94: DCT abbreviates DCTDecode; 7.3.9: an entry whose value is null is absent.
it.each<readonly [string, PdfDirectObject | undefined, ImageEncoding, number]>([
  ['no entry', undefined, { compressed: undefined, filters: 0, malformed: false }, 0],
  ['a reference to null', pdfReference(22, 0), { compressed: undefined, filters: 0, malformed: false }, 0],
  ['an empty array', pdfArray([]), { compressed: undefined, filters: 0, malformed: false }, 0],
  ['a name', pdfName('FlateDecode'), { compressed: undefined, filters: 1, malformed: false }, 0],
  ['a reference to a name', pdfReference(20, 0), { compressed: 'DCTDecode', filters: 1, malformed: false }, 0],
  ['a reference to an array', pdfReference(21, 0), { compressed: 'DCTDecode', filters: 2, malformed: false }, 2],
  ['both compressed filters', pdfArray([pdfName('DCT'), pdfName('JPXDecode')]), { compressed: 'JPXDecode', filters: 2, malformed: false }, 2],
  ['a value that is not a name', pdfInteger(1), { compressed: undefined, filters: 1, malformed: true }, 0],
  ['an item that is not a name', pdfArray([NULL, unknown, pdfName('DCT')]), { compressed: 'DCTDecode', filters: 3, malformed: true }, 3],
  ['33 filters', chain(33, pdfName('DCTDecode')), { compressed: 'DCTDecode', filters: 33, malformed: false }, 33],
  ['more filters than a decode takes', chain(34, pdfName('DCTDecode')), { compressed: 'DCTDecode', filters: 34, malformed: false }, 34],
])('reads the encoding %s gives, charging each item of an array', (_, filter, encoding, items) => {
  expect(read(filter)).toStrictEqual([encoding, items]);
});

it('charges the items of an array before it reads any', () => {
  const names = pdfArray(Array.from({ length: 34 }, () => pdfReference(20, 0)));
  // The references that reading `names` follows under `maxProcessedBytes`, and how the read ends.
  const follow = (maxProcessedBytes: number) => {
    let follows = 0;
    const result = outcome(() => {
      withOperation([], { maxProcessedBytes, maxImageBytes: 0 }, () => {
        expect(
          imageEncoding(names, value => {
            follows += value?.kind === 'reference' ? 1 : 0;
            return value?.kind === 'reference' ? pdfName('DCT') : value;
          }),
        ).toStrictEqual({ compressed: 'DCTDecode', filters: 34, malformed: false });
      });
    });
    return { result, follows };
  };
  expect(follow(34 * VALUE_WEIGHT)).toStrictEqual({ result: outcome(() => undefined), follows: 34 });
  expect(follow(34 * VALUE_WEIGHT - 1)).toStrictEqual({ result: { type: ResourceLimitError, reason: 'max-processed-bytes' }, follows: 0 });
});
