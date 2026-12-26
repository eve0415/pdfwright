import type { ProcedureSummary } from './type3Procedures.ts';

import { describe, expect, it } from 'vitest';

import { inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';

import { objectIn } from './testing/fontDocument.ts';
import { readProcedure as readProcedureRaw } from './type3Procedures.ts';

const readProcedure = inOperationOf(readProcedureRaw);

// The summary of a glyph procedure written as the stream object 10.
const summaryOf = (dictionary: string, content: string): ProcedureSummary => {
  const { document, object } = objectIn(streamBody(dictionary, content));
  if (object.kind !== 'stream') {
    throw new Error('object 10 is not a stream');
  }
  return readProcedure(document, object);
};

describe('Type 3 glyph procedures', () => {
  it.each([
    { label: 'a d1 that paints', content: '500 0 0 0 750 750 d1 0 0 750 750 re f', summary: { paints: true, box: [0, 0, 750, 750] } },
    { label: 'a d1 with its corners reversed', content: '500 0 750 750 0 0 d1 0 0 m 1 1 l n', summary: { paints: false, box: [0, 0, 750, 750] } },
    { label: 'a d1 with five operands', content: '0 0 0 750 750 d1 0 0 m 1 1 l n', summary: { paints: false, box: undefined } },
    { label: 'a d1 that is not the first operator', content: 'q 500 0 0 0 750 750 d1 Q', summary: { paints: false, box: undefined } },
    { label: 'bytes that cannot be lexed after its d1', content: '500 0 0 0 750 750 d1 <zz>', summary: { paints: undefined, box: [0, 0, 750, 750] } },
  ])('reads a procedure with $label', ({ content, summary }) => {
    // ISO 32000-1:2008, 9.6.5 and Table 113: d1's operands are "wx wy llx lly urx ury", and it is the procedure's first operator.
    expect(summaryOf('', content)).toStrictEqual(summary);
  });

  // ISO 32000-1:2008, Table 60's path-painting operators other than n, sh (8.7.4.2), the text-showing operators of Table 109, Do and an inline image (8.9.7); each content holds no other operator that paints.
  it.each([
    { operator: 'S', content: '0 0 1 1 re S', paints: true },
    { operator: 's', content: '0 0 m 1 1 l s', paints: true },
    { operator: 'f', content: '0 0 1 1 re f', paints: true },
    { operator: 'F', content: '0 0 1 1 re F', paints: true },
    { operator: 'f*', content: '0 0 1 1 re f*', paints: true },
    { operator: 'B', content: '0 0 1 1 re B', paints: true },
    { operator: 'B*', content: '0 0 1 1 re B*', paints: true },
    { operator: 'b', content: '0 0 m 1 1 l b', paints: true },
    { operator: 'b*', content: '0 0 m 1 1 l b*', paints: true },
    { operator: 'sh', content: '/Sh0 sh', paints: true },
    { operator: 'Tj', content: '(a) Tj', paints: true },
    { operator: 'TJ', content: '[(a)] TJ', paints: true },
    { operator: "'", content: "(a) '", paints: true },
    { operator: '"', content: '0 0 (a) "', paints: true },
    { operator: 'Do', content: '/Im0 Do', paints: true },
    { operator: 'BI', content: 'BI /W 1 /H 1 /CS /G /BPC 8 ID \u0000 EI', paints: true },
    { operator: 'n', content: '0 0 1 1 re n', paints: false },
    { operator: 'W', content: '0 0 1 1 re W n', paints: false },
    { operator: 'q', content: 'q Q', paints: false },
  ])('reads whether a procedure whose operator is $operator paints', ({ content, paints }) => {
    expect(summaryOf('', `100 0 d0 ${content}`)).toStrictEqual({ paints, box: undefined });
  });

  it('reads a procedure that cannot be decoded as of unknown paint and box', () => {
    expect(summaryOf('/Filter/Foo', '500 0 0 0 750 750 d1 0 0 750 750 re f')).toStrictEqual({ paints: undefined, box: undefined });
  });
});
