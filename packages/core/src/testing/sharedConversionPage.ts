// Two pages on which colour conversion meets one object along several routes: one Resources object with a Separation space and a shading written directly in it, two names for one DeviceN space with an RGB Colorants entry, two forms without Resources that paint a copy of a third, two appearances without Resources whose conversion adds overprint states, and an inline image that names a ColorSpace resource.

import { buildPdf, streamBody } from './pdfBuilder.ts';

const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]';
const SPOT = '[/Separation/A/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const OVERPRINTED = '/GS gs 1 0 0 rg 0 0 5 5 re f';

const RESOURCES = [
  '/ExtGState<</GS<</op true/OPM 1>>>>',
  '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]/N0 12 0 R/N1 12 0 R/C1/DeviceRGB/S0[/Separation/B/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0.5 1]/N 1>>]>>',
  '/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>>>',
  '/XObject<</Fm 5 0 R/A 6 0 R/B 7 0 R>>',
].join('');

const CONTENT = [
  '0.2 0.4 0.6 rg /Fm Do',
  '/CR cs 0.1 0.2 0.3 sc /A Do /B Do',
  '/N0 cs 1 0.5 scn 0 0 5 5 re f /N1 cs 0.5 1 scn 5 0 5 5 re f',
  'BI /W 1 /H 1 /BPC 8 /CS /C1 ID \u0010\u0080\u00C0 EI',
].join('\n');

/** The bytes of the pages' file, whose trailer has `entries` beside its Root. */
export const sharedConversionPage = (entries = ''): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: `/Root 1 0 R${entries}`,
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 15 0 R]/Count 2>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 80]/Resources 14 0 R/Contents 4 0 R/Annots[8 0 R 9 0 R]>>' },
        { number: 4, body: streamBody('', CONTENT) },
        { number: 5, body: streamBody(`${FORM}/Resources<<>>`, '0.9 0.5 0.1 sc 0 0 10 10 re f') },
        { number: 6, body: streamBody(FORM, '/Fm Do') },
        { number: 7, body: streamBody(FORM, 'q /Fm Do Q') },
        { number: 8, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 10 0 R>>>>' },
        { number: 9, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 11 0 R>>>>' },
        { number: 10, body: streamBody(FORM, OVERPRINTED) },
        { number: 11, body: streamBody(FORM, `q ${OVERPRINTED} Q`) },
        { number: 12, body: `[/DeviceN[/A/B]/DeviceRGB 13 0 R<</Colorants<</A ${SPOT}>>>>]` },
        { number: 13, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ pop 1 exch sub dup dup }') },
        { number: 14, body: `<<${RESOURCES}>>` },
        { number: 15, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 80]/Resources 14 0 R/Contents 16 0 R>>' },
        { number: 16, body: streamBody('', '/S0 cs 0.5 scn 0 0 5 5 re f /Sh sh') },
      ],
    },
  ]).bytes;
