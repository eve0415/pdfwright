import { expect, it } from 'vitest';

import { pdfDictionary, pdfReference } from '../object/pdfObject.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { fontKey, fontResourceOwner } from './fontKey.ts';

it('keys an indirect font by its reference and a direct font by its owner and resource name', () => {
  expect([fontKey(pdfReference(10, 0), '3.0', latin1Bytes('F1')), fontKey(pdfDictionary(), '3.0', latin1Bytes('F1'))]).toStrictEqual([
    '10.0',
    'direct:3.0:4631',
  ]);
});

it('keys a direct font by its Font subdictionary when that is indirect, else by the resource dictionary owner', () => {
  const name = latin1Bytes('F1');
  expect([
    fontResourceOwner(pdfReference(7, 0), '3.0', name),
    fontResourceOwner(pdfDictionary(), '3.0', name),
    fontResourceOwner(undefined, '3.0', name),
  ]).toStrictEqual([
    { owner: '7.0', name },
    { owner: '3.0', name },
    { owner: '3.0', name },
  ]);
});
