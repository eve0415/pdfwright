import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ParseError } from '../error/parseError.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { chargedFunction } from './functionBuild.ts';

// The object numbered `number`, parsed.
const objectAt = (internals: DocumentInternals, number: number): PdfObject => {
  const object = internals.objects.deref(pdfReference(number, 0));
  if (object === undefined) {
    throw new Error('the object is missing');
  }
  return object;
};

describe('chargedFunction', () => {
  // Object 100 is a stitching function of two parts, both the exponential function 101, the second encoded backwards, so that 0.2 gives 0.4 and 0.6 gives 0.8.
  const functionObjects: ReadonlyArray<TestObject> = [
    { number: 100, body: '<</FunctionType 3/Domain[0 1]/Functions[101 0 R 101 0 R]/Bounds[0.5]/Encode[0 1 1 0]>>' },
    { number: 101, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
  ];
  // Builds `value` from the objects above, each parsed before, and gives what the build charged, the evaluation cost and the outputs at 0.2 and 0.6.
  const built = (
    value: (internals: DocumentInternals) => PdfObject,
  ): { readonly charged: number; readonly cost: number; readonly outputs: Array<Array<number>> } =>
    inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: functionObjects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const object = value(internals);
      internals.objects.deref(pdfReference(100, 0));
      internals.objects.deref(pdfReference(101, 0));
      const before = currentMeter().used;
      const { fn, cost } = chargedFunction(internals, object, 4_194_304);
      return { charged: currentMeter().used - before, cost, outputs: [fn([0.2]), fn([0.6])] };
    });

  it('charges a direct function what its object counts before its build, and one evaluation as the content interpreter does', () => {
    // 101 counts 2,135: its dictionary 352; its keys 343, 64 each and their 12, 6, 2, 2 and 1 bytes; and its values 1,440, 160 each for 2, Domain and its 2 numbers, C0 and C1 and a number each, and N. The walk of the evaluation cost charges 1 for its one function object. An evaluation charges 192 and 96 for its one output.
    expect(built(internals => objectAt(internals, 101))).toStrictEqual({
      charged: 2135 + 1,
      cost: 288,
      outputs: [[0.2], [0.6]],
    });
  });

  it('charges an object read through a reference what it counts, and a function object named twice once, since the reader builds it once', () => {
    // 100 counts 2,951: its dictionary 352, its keys 359 and its 14 values 2,240, 160 each for 3, Domain and 2 numbers, Functions and 2 references, Bounds and a number, Encode and 4 numbers; 101 counts 2,135, read once; and the walk of the evaluation cost charges 4, for 100, its 2 subfunctions and 101 once. An evaluation charges 192, 16 for the stitching function and 5 for each of its 2 subfunctions, and 288 − 192 for the costlier one.
    expect(built(() => pdfReference(100, 0))).toStrictEqual({ charged: 2951 + 2135 + 4, cost: 192 + 16 + 10 + 96, outputs: [[0.4], [0.8]] });
  });

  it('charges an array that two subfunctions name as C1 what it counts each time the reader reads it', () => {
    // 100 stitches the exponential functions 101 and 102, which both name the array 103 as C1, so that 0.25 gives 0.5 and 0.75 gives 0.625.
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: '<</FunctionType 3/Domain[0 1]/Functions[101 0 R 102 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
      { number: 101, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1 103 0 R/N 1>>' },
      { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[0.5]/C1 103 0 R/N 2>>' },
      { number: 103, body: '[1]' },
    ];
    const result = inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      for (const { number } of objects) {
        internals.objects.deref(pdfReference(number, 0));
      }
      const before = currentMeter().used;
      const { fn } = chargedFunction(internals, pdfReference(100, 0), 4_194_304);
      return { charged: currentMeter().used - before, outputs: [fn([0.25]), fn([0.75])] };
    });
    // 100 counts 2,951; 101 and 102 1,975 each, 2,135 less the 160 of the array C1 names; and 103, an array and its number, 320 each of the 2 times it is read; and 5 for the walk of the evaluation cost, for 100, its 2 subfunctions, 101 and 102.
    expect(result).toStrictEqual({ charged: 2951 + 2 * 1975 + 2 * 320 + 5, outputs: [[0.5], [0.625]] });
  });

  it('throws a ParseError for a function object it cannot read', () => {
    expect(() => built(() => pdfReference(999, 0))).toThrow(ParseError);
    expect(() => built(() => pdfReference(999, 0))).toThrow(expect.objectContaining({ offset: 0, reason: undefined }));
  });
});
