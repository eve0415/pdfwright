import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { expect, it } from 'vitest';

import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { boundedReal, createBoundedFunctionReader } from './boundedFunction.ts';

const numbers = (values: ReadonlyArray<number>): PdfDirectObject => pdfArray(values.map(value => pdfReal(value)));

const functionObject = (type: number, entries: Readonly<Record<string, PdfDirectObject>>): PdfDirectObject =>
  pdfDictionary(
    new PdfDictionaryEntries(
      Object.entries({ FunctionType: pdfInteger(type), Domain: numbers([0, 1]), ...entries }).map(([name, value]) => [pdfName(name).bytes, value]),
    ),
  );

// A stitching function that takes its subfunctions from the array of the object numbered.
const stitching = (array: number): PdfDirectObject =>
  functionObject(3, { Functions: pdfReference(array, 0), Bounds: numbers([0.25, 0.5, 0.75]), Encode: numbers([0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1]) });

const four = (make: () => PdfDirectObject): PdfDirectObject => pdfArray(Array.from({ length: 4 }, () => make()));

// Object 1 is an array of four exponential functions, and each object after it one of four stitching functions written directly, which all name the array before it as Functions, so that 4^levels paths lead from the function returned to an exponential one.
const sharedArrays = (levels: number): { readonly objects: ReadonlyMap<number, PdfDirectObject>; readonly root: PdfDirectObject } => {
  const objects = new Map([[1, four(() => functionObject(2, { C0: numbers([1]), C1: numbers([0]), N: pdfInteger(1) }))]]);
  for (let level = 1; level <= levels; level++) {
    objects.set(
      level + 1,
      four(() => stitching(level)),
    );
  }
  return { objects, root: stitching(levels + 1) };
};

// The value at 0.3125 of the function of `levels` levels on bounds, the times its arrays are read and what building it charges.
const built = (levels: number): { readonly value: number | undefined; readonly reads: number; readonly charged: number } =>
  inOperation(() => {
    const { objects, root } = sharedArrays(levels);
    let reads = 0;
    const resolve = (value: PdfDirectObject): PdfObject => {
      reads++;
      return (value.kind === 'reference' ? objects.get(value.objectNumber) : value) ?? { kind: 'null' };
    };
    const before = currentMeter().used;
    const bounded = createBoundedFunctionReader(resolve)(root);
    const charged = currentMeter().used - before;
    const input = boundedReal(0.3125);
    const [output] = (input === undefined ? undefined : bounded([input])) ?? [];
    return { value: output?.low === output?.high ? output?.low : undefined, reads, charged };
  });

it('builds each function once however many paths of shared arrays lead to it, charging each read of an array after its first', () => {
  // The root reads one array, and the four functions of each level the array before theirs; each level so reads one array three times more, at 128 bytes for each of its 4 items.
  expect([1, 2, 3, 4].map(levels => built(levels))).toStrictEqual(
    [1, 2, 3, 4].map(levels => ({ value: 0.6875, reads: 1 + 4 * levels, charged: levels * 3 * 4 * 128 })),
  );
});
