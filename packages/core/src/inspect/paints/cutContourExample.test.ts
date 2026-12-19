import { describe, expect, it } from 'vitest';

import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { cutLines } from './cutContourExample.ts';

const CUT = '[/Separation/CutContour/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>]';

describe('readme cut line example', () => {
  it('gives the page-space paths of the strokes in the CutContour spot, a form at each draw, and leaves out its fills, other strokes and hidden strokes', () => {
    const resources = `/ColorSpace<</Cut ${CUT}/Other ${CUT.replace('CutContour', 'Other')}>>/XObject<</F 100 0 R>>/Properties<</Off 101 0 R>>`;
    const content = [
      '/Cut CS /Cut cs 1 SC 1 sc',
      '10 10 m 50 10 l S',
      '0 0 20 20 re f',
      '/Other CS 1 SC 10 20 m 50 20 l S /Cut CS',
      '/OC /Off BDC 10 30 m 50 30 l S EMC',
      '/F Do 1 0 0 1 100 0 cm /F Do',
    ].join(' ');
    const objects = [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Matrix[2 0 0 2 0 0]', '1 1 4 4 re S') },
      { number: 101, body: '<</Type/OCG/Name(Off)>>' },
    ];
    const bytes = textPdfBytes({ pages: [{ content, resources }], objects, catalog: '/OCProperties<</OCGs[101 0 R]/D<</OFF[101 0 R]>>>>' });
    expect(cutLines(bytes, 0)).toStrictEqual({
      paths: [
        { segments: 'ml', points: [10, 10, 50, 10], rule: 'nonzero' },
        { segments: 'mlllh', points: [2, 2, 10, 2, 10, 10, 2, 10], rule: 'nonzero' },
        { segments: 'mlllh', points: [102, 2, 110, 2, 110, 10, 102, 10], rule: 'nonzero' },
      ],
      complete: true,
    });
  });
});
