import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderColours } from '../colour/renderColour.ts';

import { PaintColours } from './paintColour.ts';

const GRAY = { space: pdfName('DeviceGray'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;

const keptBytes = (objects: ReadonlyArray<TestObject>, painted: ReadonlyArray<number>): number =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
    for (const number of painted) {
      try {
        paints.shadingColour(pdfReference(number, 0), GRAY, undefined, false);
      } catch {
        // kept as failed
      }
    }
    return paints.keptBytes;
  });

// An axial shading, object 100, whose Function entry is `entry`.
const axial = (entry: string): TestObject => ({ number: 100, body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function ${entry}>>` });

// A sampled function, object 101, of the stream `data` with the dictionary entries `extra`, and a string of `pad` bytes as object 102, which only makes the file longer.
const sampled = (data: string, extra: string, pad: number): Array<TestObject> => [
  axial('101 0 R'),
  { number: 101, body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8${extra}`, data) },
  { number: 102, body: `(${'x'.repeat(pad)})` },
];

const fileSize = (objects: ReadonlyArray<TestObject>): number => textPdfBytes({ pages: [{ content: '' }], objects }).length;

describe("the bytes a shading's sampled function is counted as holding", () => {
  it('counts an unfiltered stream at its own length, whatever the length of the file its data is a view of', () => {
    // The data is a view of the document's bytes, which the document holds whatever the shading does: one more data byte counts one more byte, and a longer file counts the same.
    const base = keptBytes(sampled('\u0000\u00ff', '', 0), [100]);
    const longer = keptBytes(sampled('\u0000\u00ff\u0000', '', 0), [100]);
    const padded = keptBytes(sampled('\u0000\u00ff', '', 5000), [100]);
    expect([longer - base, padded - base]).toStrictEqual([1, 0]);
  });

  it('counts a stream whose Filter leaves its data a view of the whole file at the length of the file', () => {
    // An empty Filter array decodes to the stream's own bytes, a view of a buffer that holds the whole file, which a kept function keeps alive: 5,000 more padding bytes in the file count that many more, and the file grows by a little more than the padding.
    const short = sampled('\u0000\u00ff', '/Filter[]', 0);
    const long = sampled('\u0000\u00ff', '/Filter[]', 5000);
    const growth = fileSize(long) - fileSize(short);
    expect([growth > 5000, keptBytes(long, [100]) - keptBytes(short, [100])]).toStrictEqual([true, growth]);
  });
});

describe('the bytes a failed function is counted as holding', () => {
  // A shading whose Function is not a function the renderer reads, and one whose calculator program pushes 101 values, one more than a calculator stack holds.
  const unsupported = (shading: number): Array<TestObject> => [
    { ...axial(`${String(shading + 1)} 0 R`), number: shading },
    { number: shading + 1, body: '<</FunctionType 9>>' },
  ];
  const overflowing: Array<TestObject> = [
    axial('101 0 R'),
    { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{ ${'1 '.repeat(101)} }`) },
  ];

  it('keeps a function that cannot be built as its error, counted at 256 bytes', () => {
    expect([keptBytes(unsupported(100), [100]), keptBytes([...unsupported(100), ...unsupported(102)], [100, 102])]).toStrictEqual([256, 512]);
  });

  it('keeps a function whose evaluation fails as its error, counted at 256 bytes in place of the function it replaces', () => {
    expect(keptBytes(overflowing, [100])).toBe(256);
  });
});
