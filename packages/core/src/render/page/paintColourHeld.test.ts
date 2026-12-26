import type { ColorSpaceUse } from '../../content/graphicsState.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { withOperation } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderColours } from '../colour/renderColour.ts';

import { PaintColours } from './paintColour.ts';

const GRAY = { space: pdfName('DeviceGray'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;

// Axial shadings 100 and 102 over exponential functions 101 and 103.
const SHADINGS = textPdfBytes({
  pages: [{ content: '' }],
  objects: [100, 102].flatMap(number => [
    { number, body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function ${String(number + 1)} 0 R>>` },
    { number: number + 1, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
  ]),
});

describe('the shading outputs kept, through held', () => {
  it('gives back an entry dropped to make room for a build, though the build then ends with no entry kept', () => {
    const internals = internalsOf(loadDocument(SHADINGS));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    let current = 0;
    const held = {
      reserve: (bytes: number): void => {
        current += bytes;
      },
      release: (bytes: number): void => {
        current -= bytes;
      },
    };
    // At a keptStateScaleBytes of 61,440 the kept entries and a build may count 7,680 bytes together: each entry of 257 outputs counts 3,603, and the build of the second shading counts more than 4,077 once its outputs are made, so making them drops the first entry.
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined, 61_440, held);
    inOperation(() => {
      paints.shadingPaint(pdfReference(100, 0), GRAY, undefined, undefined);
    });
    const first = [paints.keptBytes, current];
    // Each shading charges 85,979 processed bytes, so a budget of 60,000 ends the second while its outputs are being evaluated, after the first entry was dropped, and the error, which does not bound its function, keeps no entry.
    const second = (): void => {
      withOperation([], { maxProcessedBytes: 60_000, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
        paints.shadingPaint(pdfReference(102, 0), GRAY, undefined, undefined);
      });
    };
    expect(second).toThrow(ResourceLimitError);
    expect(second).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(first).toStrictEqual([3603, 3603]);
    expect([paints.keptBytes, current]).toStrictEqual([0, 0]);
  });
});
