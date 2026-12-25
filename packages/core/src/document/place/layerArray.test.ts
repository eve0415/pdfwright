import { expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { pdfArray, pdfInteger } from '../../object/pdfObject.ts';
import { currentMeter, withOperation } from '../../operation/operation.ts';

import { layerArray, layerArrayLength } from './layerArray.ts';

it('counts and charges appended and replaced layer entries without changing the prior array', () => {
  const prior = pdfArray([pdfInteger(17), pdfInteger(29)]);
  const read = (limit: number) =>
    withOperation([], { maxProcessedBytes: limit, maxImageBytes: 0 }, () => {
      const array = layerArray(prior, [pdfInteger(43)], false, new Map([[1, pdfInteger(71)]]));
      return { length: layerArrayLength(array), items: array.items, used: currentMeter().used };
    });
  expect(read(256)).toStrictEqual({ length: 3, items: [pdfInteger(17), pdfInteger(71), pdfInteger(43)], used: 256 });
  expect(prior).toStrictEqual(pdfArray([pdfInteger(17), pdfInteger(29)]));
  const over = () => read(255);
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
});
