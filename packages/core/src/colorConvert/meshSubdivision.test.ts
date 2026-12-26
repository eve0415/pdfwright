import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../color/createColorTransform.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';

import { MeshBitWriter } from './meshBitWriter.ts';
import { subdivideMesh } from './meshSubdivision.ts';

// A CMYK destination whose A2B table is a lut8 with a and b varying with cyan alone, and whose B2A table inks cyan against lightness.
const destination = iccProfile({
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
    const transform = createColorTransform({ kind: 'icc', profile: iccProfile() }, destination, {
      intent: 'relativeColorimetric',
      blackPointCompensation: false,
    });
    const refined = subdivideMesh(grayTriangle(), {
      type: 4,
      coordinateBits: 8,
      componentBits: 8,
      flagBits: 8,
      decode: [0, 255, 0, 255, 0, 1, 0, 1, 0, 1],
      transform,
      destination,
      lut8LabEncoding,
      maxBytes: 4096,
    });
    expect(refined.triangles).toBe(triangles);
  });
});
