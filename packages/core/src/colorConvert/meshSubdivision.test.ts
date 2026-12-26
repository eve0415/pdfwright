import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { subdivideMesh } from './meshSubdivision.ts';

const destination = parseIccProfile(fograBytes);
const transform = createColorTransform({ kind: 'icc', profile: parseIccProfile(srgbBytes) }, destination, {
  intent: 'relativeColorimetric',
  blackPointCompensation: true,
});

/** A Type 6 patch (ISO 32000-1:2008, 8.7.4.5.7) over a square whose first side bulges by `bulge`, with 8-bit fields: a flag, twelve points from the lower left corner on, and four colours. */
const patch = (bulge: number, colors: ReadonlyArray<number>): Uint8Array =>
  Uint8Array.from(
    [
      [0],
      [100, 100, 100 - bulge, 133, 100 - bulge, 166, 100, 199],
      [133, 199, 166, 199, 199, 199],
      [199, 166, 199, 133, 199, 100],
      [166, 100, 133, 100],
      colors,
    ].flat(),
  );

const WHITE = Array.from({ length: 12 }, () => 255);
const CORNERS = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];

const refine = (data: Uint8Array): { readonly triangles: number; readonly charged: number; readonly conversions: number } => {
  const convert = vi.spyOn(transform, 'convert');
  try {
    return inOperation(() => {
      const { triangles } = subdivideMesh(data, {
        type: 6,
        coordinateBits: 8,
        componentBits: 8,
        flagBits: 8,
        decode: [0, 255, 0, 255, 0, 1, 0, 1, 0, 1],
        transform,
        destination,
        maxBytes: 4 * 1024 * 1024,
      });
      return { triangles, charged: currentMeter().used, conversions: convert.mock.calls.length };
    });
  } finally {
    convert.mockRestore();
  }
};

describe('the work of refining a mesh', () => {
  // A quad of a patch in one colour is split only while its shape is off, and each of its two triangles converts its three edge midpoints and its centroid once.
  it('is one value for each quad of a patch it looks at and one for each colour it converts', () => {
    const flat = refine(patch(0, WHITE));
    expect(flat).toStrictEqual({ triangles: 2, conversions: 4 + 2 * 4, charged: (1 + 4 + 2 * 4) * VALUE_WEIGHT });
    const bulged = refine(patch(60, WHITE));
    const quads = bulged.triangles / 2;
    expect(quads).toBeGreaterThan(4);
    // Each split adds three leaves to the quads it looks at.
    const looked = quads + (quads - 1) / 3;
    expect(bulged).toStrictEqual({ triangles: quads * 2, conversions: quads * 12, charged: (looked + quads * 12) * VALUE_WEIGHT });
  });

  it('grows with the colours that differ', () => {
    const { triangles, charged, conversions } = refine(patch(0, CORNERS));
    expect(triangles).toBeGreaterThan(100);
    expect([conversions > triangles * 4, charged]).toStrictEqual([true, (1 + conversions) * VALUE_WEIGHT]);
  });
});
