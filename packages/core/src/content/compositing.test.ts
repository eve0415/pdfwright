import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { isSoftMaskedImage, isTransparentState, stateCompositing } from './compositing.ts';

const objects = new Map<number, PdfObject>([
  [1, pdfName('Multiply')],
  [2, pdfReal(0.5)],
  [3, { kind: 'null' }],
  [4, pdfInteger(2)],
]);

const deref = (value: PdfDirectObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? objects.get(value.objectNumber) : value);

const entries = (fields: Readonly<Record<string, PdfDirectObject>>) =>
  new PdfDictionaryEntries(Object.entries(fields).map(([name, value]) => [pdfName(name).bytes, value]));

// ISO 32000-1:2008, Table 58, 11.3.5.2, Table 136, and 11.6.3, which selects the first mode of an array that a reader recognises.
describe('the compositing of a graphics state', () => {
  it.each<[string, Readonly<Record<string, PdfDirectObject>>, 'blendMode' | 'alpha' | 'softMask' | undefined]>([
    ['nothing', {}, undefined],
    ['opaque values', { BM: pdfName('Compatible'), ca: pdfInteger(1), CA: pdfReal(1), SMask: pdfName('None') }, undefined],
    ['a blend mode', { BM: pdfName('Multiply') }, 'blendMode'],
    ['a blend mode that is no standard one', { BM: pdfName('Multiplied') }, undefined],
    ['a blend mode before Normal in an array', { BM: pdfArray([pdfReference(1, 0), pdfName('Normal')]) }, 'blendMode'],
    ['a blend mode after one that is no standard one in an array', { BM: pdfArray([pdfName('Multiplied'), pdfReference(1, 0)]) }, 'blendMode'],
    ['a blend mode after Normal in an array', { BM: pdfArray([pdfName('Normal'), pdfReference(1, 0)]) }, undefined],
    ['an array of opaque blend modes', { BM: pdfArray([pdfName('Normal'), pdfName('Compatible')]) }, undefined],
    ['an indirect fill alpha', { ca: pdfReference(2, 0) }, 'alpha'],
    ['a stroke alpha held as an exact length', { CA: pdfReal(pt(0.5)) }, 'alpha'],
    ['a soft mask dictionary', { SMask: pdfDictionary() }, 'softMask'],
    ['a soft mask that names the null object', { SMask: pdfReference(3, 0) }, undefined],
  ])('is read from %s', (_, state, flag) => {
    expect(inOperation(() => [stateCompositing(entries(state), deref), isTransparentState(entries(state), deref)])).toStrictEqual([
      { blendMode: flag === 'blendMode', alpha: flag === 'alpha', softMask: flag === 'softMask' },
      flag !== undefined,
    ]);
  });

  it.each([
    ['Normal alone', ['Normal', 'Compatible'], false],
    ['a blend mode', ['Multiply', 'Normal'], true],
  ] as const)('reads a BM array of %s that two states name once when its answer is kept', (_, names, transparent) => {
    const modes = pdfArray(names.map(name => pdfName(name)));
    const states = [entries({ BM: modes }), entries({ BM: modes, LW: pdfInteger(1) })];
    const charged = (known?: Map<ReadonlyArray<PdfDirectObject>, boolean>) =>
      inOperation(() => {
        const answers = states.map(state => isTransparentState(state, deref, known));
        return [answers, currentMeter().used];
      });
    expect([charged(), charged(new Map())]).toStrictEqual([
      [[transparent, transparent], 4 * VALUE_WEIGHT],
      [[transparent, transparent], 2 * VALUE_WEIGHT],
    ]);
  });
});

// ISO 32000-1:2008, 11.6.5.3 and Table 89.
describe('the soft mask of an image', () => {
  it.each<[string, Readonly<Record<string, PdfDirectObject>>, boolean]>([
    ['no entry', {}, false],
    ['an SMask stream', { SMask: pdfReference(9, 0) }, true],
    ['SMaskInData 0', { SMaskInData: pdfInteger(0) }, false],
    ['SMaskInData 1', { SMaskInData: pdfInteger(1) }, true],
    ['an indirect SMaskInData 2', { SMaskInData: pdfReference(4, 0) }, true],
    ['a colour key Mask', { Mask: pdfArray([pdfInteger(0), pdfInteger(0)]) }, false],
  ])('is read from %s', (_, image, masked) => {
    expect(isSoftMaskedImage(entries(image), deref)).toBe(masked);
  });
});
