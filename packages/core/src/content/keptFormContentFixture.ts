import { deflateZlib } from '../flate/deflate.ts';
import { latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

// The second form's filter is indirect so that reading it counts each decode when the document keeps no parsed objects.
export const KEPT_FORM_FILTER_OBJECT = 102;

/** Draws /A twice and /B three times with different fill colours, with each form's decoded content padded to the given length. */
export const keptFormContentPage = (firstBytes: number, secondBytes: number): Uint8Array =>
  textPdfBytes({
    pages: [
      {
        content: '0.4 g /A Do 0.5 g /A Do 0.1 g /B Do 0.2 g /B Do 0.3 g /B Do',
        resources:
          '/XObject<</A 100 0 R/B 101 0 R>>/Font<</F 103 0 R>>/ColorSpace<</S[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]>>',
      },
    ],
    objects: [
      {
        number: 100,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 40 40]/Filter/FlateDecode',
          latin1Text(deflateZlib(latin1Bytes('0.75 g 0 0 5 5 re f'.padEnd(firstBytes)))),
        ),
      },
      {
        number: 101,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 40 40]/Filter ${String(KEPT_FORM_FILTER_OBJECT)} 0 R`,
          latin1Text(deflateZlib(latin1Bytes('BT /F 12 Tf 10 20 Td (A) Tj ET /S cs 0.6 sc 0 0 10 10 re f'.padEnd(secondBytes)))),
        ),
      },
      { number: KEPT_FORM_FILTER_OBJECT, body: '/FlateDecode' },
      { number: 103, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ],
  });
