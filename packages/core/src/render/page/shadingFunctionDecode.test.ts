import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { buildPdf, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { renderPage } from '../renderPage.ts';

const CAP = 4_194_304;
// More than the 4 MiB building the functions of one shading may count, so that a function stream is decoded under what the build has left rather than under the document's limit.
const MAX_DECODED = 5_242_880;

// A 4 by 3 page on which sh paints the clip 1 1 2 1 with shading 100, whose sampled Function 101 holds `samples` zero bytes, FlateDecode-compressed, and names its Filter as object 50, /FlateDecode, in object stream 90 beside object 51, a string of `padding` bytes; loaded under a maxDecodedBytes of 5 MiB and rendered under `maxProcessedBytes`, which the document's own limit caps.
const render = (samples: number, padding: number, maxProcessedBytes = Number.MAX_SAFE_INTEGER): RenderedPage => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'stream',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 4 3]/Resources<</Shading<</S1 100 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '1 1 2 1 re W n /S1 sh') },
          { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
          {
            number: 101,
            body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter 50 0 R', latin1Text(deflateZlib(new Uint8Array(samples)))),
          },
        ],
        objectStreams: [
          {
            number: 90,
            encoding: 'flate',
            members: [
              { number: 50, body: '/FlateDecode' },
              { number: 51, body: `(${'x'.repeat(padding)})` },
            ],
          },
        ],
      },
    ]).bytes,
    { maxDecodedBytes: MAX_DECODED },
  );
  return renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, maxProcessedBytes });
};

// Each pixel that is not white, as its index and its RGBA, and the kind and reason of each warning other than the shading's own.
const outcome = (page: RenderedPage) => ({
  drawn: Array.from({ length: page.width * page.height }, (_, pixel) => [pixel, ...page.rgba.subarray(pixel * 4, pixel * 4 + 4)]).filter(
    ([, red, green, blue]) => red !== 255 || green !== 255 || blue !== 255,
  ),
  warnings: page.warnings.filter(({ kind }) => kind !== 'shading-approximated').map(({ kind, reason }) => ({ kind, reason })),
});

describe('a decode limit met while a function stream is decoded', () => {
  it("skips the shading whose function's decoded data passes what the build has left, with shading-function-bytes", () => {
    expect([outcome(render(2, 10)), outcome(render(CAP, 10))]).toStrictEqual([
      {
        drawn: [
          [5, 0, 0, 0, 255],
          [6, 0, 0, 0, 255],
        ],
        warnings: [],
      },
      { drawn: [], warnings: [{ kind: 'paint-not-drawn', reason: 'shading-function-bytes' }] },
    ]);
  });

  it("ends the call where the object stream holding the function's Filter decodes past the document's maxDecodedBytes", () => {
    expect(() => render(2, MAX_DECODED)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(() => render(2, MAX_DECODED)).toThrow(ResourceLimitError);
  });

  it('ends the call where the processed bytes run out while the decoded data is still within what the build has left', () => {
    // 1,000,000 samples fit the 4 MiB the build may count, and their decode passes the 500,000 processed bytes the call allows.
    expect(() => render(1_000_000, 10, 500_000)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(() => render(1_000_000, 10, 500_000)).toThrow(ResourceLimitError);
  });
});
