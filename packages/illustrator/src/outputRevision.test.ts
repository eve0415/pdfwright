import type { IllustratorDocument, PathGeometry, SpotColor } from '@pdfwright/illustrator';

import { pdfDate } from '@pdfwright/core';
import { OUTPUT_REVISION, writeIllustratorPdf } from '@pdfwright/illustrator';
import { assert, expect, it } from 'vitest';

const expected = {
  revision: 1,
  hashes: {
    layered: '1aee018ef3b171c7d336cdfb3b8802aba9f3d8db24545b8a296ff385d4b381f9',
    layeredRawBlocks: '4eab45ab8c6f3b956ce7ac7851a76c5adda73014e2b4ed63eb52233fcaafe7a0',
    layeredExternalFrame: 'db907551e21a78a26df904f6b94b0fec0832eba430d274144e125a42984ee1fc',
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
const varnish: SpotColor = { name: 'Varnish #1', alternate: { space: 'cmyk', components: [0.123454999996, 0, 0.27, 0.01] } };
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
        { kind: 'clipGroup', clip: geometry, items: [] },
        {
          kind: 'path',
          geometry,
          fill: {
            paint: { kind: 'spot', spot: varnish, tint: 0.64 },
          },
          stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 0.8] }, width: 1.3 },
        },
      ],
    },
    {
      name: 'Foil',
      opacity: 0.71,
      locked: true,
      items: [
        { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0.24, 0.65, 0.1] } } },
        { kind: 'path', geometry, stroke: { paint: { kind: 'process', cmyk: [0.1, 0, 0.4, 0.5] }, width: 0.6 } },
        {
          kind: 'raster',
          width: 2,
          height: 1,
          bounds: { x: 12, y: 11, width: 6, height: 3 },
          color: { space: 'spot', spot: varnish, samples: Uint8Array.of(41, 203) },
          alpha: Uint8Array.of(255, 77),
        },
      ],
    },
  ],
};

const rawFrame = (bytes: Uint8Array): Uint8Array => {
  // RFC 8878, 3.1.1: one raw block in a single-segment frame with a two-byte content size.
  const size = bytes.length - 256;
  const block = (bytes.length << 3) | 1;
  assert.isAtLeast(size, 0);
  assert.isAtMost(size, 65_535);
  const frame = new Uint8Array(10 + bytes.length);
  frame.set([0x28, 0xb5, 0x2f, 0xfd, 0x60, size & 255, size >>> 8, block & 255, (block >>> 8) & 255, block >>> 16]);
  frame.set(bytes, 10);
  return frame;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

it('pins the Illustrator output revision and written PDF bytes', async () => {
  expect(OUTPUT_REVISION).toBe(expected.revision);
  assert.deepEqual(
    {
      layered: await sha256(writeIllustratorPdf(artwork, { info: { title: 'Layered proof' } })),
      layeredRawBlocks: await sha256(writeIllustratorPdf(artwork, { compression: 'zstandard-raw-blocks', nativeOrigin: 'artboard-top-left' })),
      layeredExternalFrame: await sha256(writeIllustratorPdf(artwork, { compression: { zstandard: rawFrame } })),
    },
    expected.hashes,
    revisionMessage,
  );
});
