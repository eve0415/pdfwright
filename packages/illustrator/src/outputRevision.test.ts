import type { IllustratorDocument, PathGeometry } from '@pdfwright/illustrator';

import { pdfDate } from '@pdfwright/core';
import { OUTPUT_REVISION, writeIllustratorPdf } from '@pdfwright/illustrator';
import { assert, expect, it } from 'vitest';

const expected = {
  revision: 1,
  hashes: {
    layered: '4e8b53506dfe5f214cad01584a9349683c9963353bf7eed2f5c09b59d67c7346',
    layeredRawBlocks: 'b0a098461f4a2d03014ddfea451e4e172e92faeac11d73a9e92cc032383c380f',
  },
};

const revisionMessage = 'Raise OUTPUT_REVISION and record the new hashes when a change to written bytes is intended.';

const geometry: PathGeometry = {
  subpaths: [
    {
      start: [4.2, 5.6],
      segments: [
        { kind: 'line', to: [25.1, 10.7] },
        { kind: 'curve', control1: [26.3, 11.8], control2: [31.5, 25.2], to: [28, 28] },
        { kind: 'line', to: [7, 25.6] },
      ],
    },
  ],
};
const artwork: IllustratorDocument = {
  artboards: [{ name: 'Front', width: 40, height: 35 }],
  bleed: 2,
  lastModified: pdfDate({ year: 2026, month: 3, day: 2, hour: 1, minute: 4, second: 5, offset: 'Z' }),
  layers: [
    {
      name: 'Artwork',
      items: [
        {
          kind: 'clipGroup',
          clip: geometry,
          items: [
            {
              kind: 'group',
              opacity: 0.68,
              isolated: true,
              items: [
                {
                  kind: 'raster',
                  width: 2,
                  height: 1,
                  bounds: { x: 6, y: 8, width: 21, height: 15 },
                  color: { space: 'cmyk', samples: Uint8Array.of(40, 30, 20, 10, 3, 94, 28, 50) },
                  alpha: Uint8Array.of(103, 255),
                },
              ],
            },
          ],
        },
      ],
    },
    {
      name: 'Varnish',
      items: [
        {
          kind: 'path',
          geometry,
          fill: {
            paint: { kind: 'spot', spot: { name: 'Varnish #1', alternate: { space: 'cmyk', components: [0.12345678901234, 0, 0.27, 0.01] } }, tint: 0.64 },
          },
          stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 0.8] }, width: 1.3 },
        },
      ],
    },
  ],
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

it('pins the Illustrator output revision and written PDF bytes', async () => {
  expect(OUTPUT_REVISION).toBe(expected.revision);
  assert.deepEqual(
    {
      layered: await sha256(writeIllustratorPdf(artwork, { info: { title: 'Layered proof' } })),
      layeredRawBlocks: await sha256(writeIllustratorPdf(artwork, { compression: 'zstandard-raw-blocks', nativeOrigin: 'artboard-top-left' })),
    },
    expected.hashes,
    revisionMessage,
  );
});
