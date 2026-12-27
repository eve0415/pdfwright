import { createBudget, loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

// A one-page PDF 100 by 70 points that paints `line` `draws` times, with ExtGState /A at ca 0.6 under blend mode `mode` and forms /G and /H beside it, transparency groups holding a full-page fill, /H a non-isolated one whose fill is under Multiply, so that its buffer takes in its backdrop.
const blendPage = (mode: string, line: string, draws: number): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 70]/Resources<</ExtGState<</A<</ca 0.6/BM/${mode}>>/M<</BM/Multiply>>>>/XObject<</G 5 0 R/H 6 0 R>>>>/Contents 4 0 R>>`,
        },
        { number: 4, body: streamBody('', Array.from({ length: draws }, () => line).join('\n')) },
        { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 70]/Group<</S/Transparency>>`, '0.6 0.2 0.4 rg 0 0 100 70 re f') },
        { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 70]/Group<</S/Transparency>>`, '/M gs 0.6 0.2 0.4 rg 0 0 100 70 re f') },
      ],
    },
  ]).bytes;

// The processed bytes renderPage charges a budget for the first page of `bytes`, drawn at 72 pixels per inch so that each point is one pixel.
const charged = (bytes: Uint8Array<ArrayBuffer>): number => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }));
  return budget.processedBytes.spent;
};

// What one more of `line` charges on the page of `mode`.
const perDraw = (mode: string, line: string): number => charged(blendPage(mode, line, 3)) - charged(blendPage(mode, line, 2));

describe('the charges of blending', () => {
  it('charges each pixel a paint or a group blends under a blend mode other than Normal 2 bytes, whatever the mode', () => {
    // The page is 100 by 70 pixels, 7,000. A full-page fill at ca 0.6 charges 3,675 bytes under Normal, and a group holding one, drawn at ca 0.6, 8,047, its buffer, its compositing back and the fill inside it among them. Under any other blend mode each charges 2 bytes more for each pixel it blends, 14,000.
    const fill = '/A gs 0.2 0.4 0.6 rg 0 0 100 70 re f';
    const group = 'q /A gs /G Do Q';
    expect(['Normal', 'Multiply', 'SoftLight', 'Hue'].map(mode => [perDraw(mode, fill), perDraw(mode, group)])).toStrictEqual([
      [3675, 8047],
      [17_675, 22_047],
      [17_675, 22_047],
      [17_675, 22_047],
    ]);
  });

  it('charges each pixel of a group whose buffer took in its backdrop 2 bytes more under a blend mode other than Normal too, as one that holds its own content alone', () => {
    const group = 'q /A gs /H Do Q';
    const normal = perDraw('Normal', group);
    expect(['Multiply', 'Hue'].map(mode => perDraw(mode, group) - normal)).toStrictEqual([14_000, 14_000]);
  });
});
