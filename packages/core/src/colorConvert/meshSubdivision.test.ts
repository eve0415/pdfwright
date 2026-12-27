import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { MeshBitWriter } from './meshBitWriter.ts';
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
        lut8LabEncoding: undefined,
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

// A CMYK destination whose A2B table is a lut8 with a and b varying with cyan alone, and whose B2A table inks cyan against lightness.
const lut8Destination = iccProfile({
  header: { profileClass: 'output', colorSpace: 'CMYK', pcs: 'Lab' },
  deviceToPcs: { 1: lut8(4, 3, ([cyan = 0]) => [200, 128 + 11 * cyan, 128 - 11 * cyan]) },
  pcsToDevice: { 1: lut8(3, 4, ([lightness = 0]) => [255 - 255 * lightness, 0, 0, 0]) },
});

// A free-form triangle mesh of one triangle (ISO 32000-1:2008, 8.7.4.5.5): each vertex a flag, two coordinates and three equal components, all of 8 bits and padded to a byte.
const grayTriangle = (): Uint8Array => {
  const writer = new MeshBitWriter();
  for (const [x, y, gray] of [
    [0, 0, 89],
    [255, 0, 255],
    [0, 255, 255],
  ] as const) {
    writer.write(8, 0);
    writer.write(8, x);
    writer.write(8, y);
    writer.write(8, gray);
    writer.write(8, gray);
    writer.write(8, gray);
  }
  return writer.finish(4096);
};

describe('mesh subdivision', () => {
  // The `adobe` encoding reads a and b in steps of 256 to the unit where ICC.1:2022, 6.3.4.2, Table 13 gives 255, which brings this triangle's interpolation error within 0.5.
  it.each([
    { lut8LabEncoding: 'icc', triangles: 4 },
    { lut8LabEncoding: 'adobe', triangles: 1 },
  ] as const)('measures the interpolation error with the $lut8LabEncoding encoding of a lut8 destination', ({ lut8LabEncoding, triangles }) => {
    const toDestination = createColorTransform({ kind: 'icc', profile: iccProfile() }, lut8Destination, {
      intent: 'relativeColorimetric',
      blackPointCompensation: false,
    });
    const refined = inOperation(() =>
      subdivideMesh(grayTriangle(), {
        type: 4,
        coordinateBits: 8,
        componentBits: 8,
        flagBits: 8,
        decode: [0, 255, 0, 255, 0, 1, 0, 1, 0, 1],
        transform: toDestination,
        destination: lut8Destination,
        lut8LabEncoding,
        maxBytes: 4096,
      }),
    );
    expect(refined.triangles).toBe(triangles);
  });
});
