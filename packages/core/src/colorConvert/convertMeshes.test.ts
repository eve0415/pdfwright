import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { MeshConversionReport } from './convertMeshes.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;

const CAL_GRAY = '[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]';
// A triangle whose vertices are each a flag, x, y and one component, a byte each.
const TRIANGLE = '\u0000\u0000\u0000\u0000\u0000\u0001\u0000\u0040\u0000\u0000\u0001\u0080';

/** A page that paints mesh 5, whose vertices hold one component each, in `space` with the further `entries`. */
const meshPage = (space: string, entries: string, objects: ReadonlyArray<TestObject> = [], content = '/Sh sh'): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Shading<</Sh 5 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', content) },
          {
            number: 5,
            body: streamBody(`/ShadingType 4/ColorSpace${space}/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8${entries}`, TRIANGLE),
          },
          ...objects,
        ],
      },
    ]).bytes,
  );

describe('the approximations that a report lists for meshes', () => {
  const step = { number: 7, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{ .5 lt { 1 0 0 } { 0 0 1 } ifelse }') };
  const ramp = '<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 1 1]/N 1>>';
  const stitching = (child: string): TestObject => ({
    number: 6,
    body: `<</FunctionType 3/Domain[0 1]/Functions[${ramp}${child}]/Bounds[.5]/Encode[0 1 0 1]>>`,
  });
  const shading = pdfReference(5, 0);

  it.each<{ name: string; space: string; entries: string; objects: ReadonlyArray<TestObject>; expected: MeshConversionReport['approximations'] }>([
    {
      name: 'a stitching function with a step in its second subfunction',
      space: '/DeviceRGB',
      entries: '/Decode[0 1 0 1 0 1]/Function 6 0 R',
      objects: [stitching('7 0 R'), step],
      expected: [{ shading, kind: 'function-sampling' }],
    },
    {
      name: 'a stitching function of one colour',
      space: '/DeviceRGB',
      entries: '/Decode[0 1 0 1 0 1]/Function 6 0 R',
      objects: [stitching(ramp)],
      expected: [],
    },
    {
      name: 'vertices in calibrated gray, between which no error is measured',
      space: CAL_GRAY,
      entries: '/Decode[0 1 0 1 0 1]',
      objects: [],
      expected: [{ shading, kind: 'mesh-interpolation' }],
    },
  ])('are $expected.length for $name', ({ space, entries, objects, expected }) => {
    expect(convertToCmyk(meshPage(space, entries, objects), OPTIONS).meshes).toStrictEqual({ meshes: 1, approximations: expected });
  });
});
