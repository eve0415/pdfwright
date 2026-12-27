import { deflateZlib } from '../../flate/deflate.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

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

export const COUNTED_FORM_FILTER_OBJECTS: readonly [number, number] = [102, 104];

/** Draws two painted forms three times each after 65,535 empty forms or an equal number of no-op operations. */
export const keptFormCountPage = (distinct: boolean): Uint8Array => {
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 40 40]';
  const emptyForms = distinct
    ? Array.from({ length: 65_535 }, (_, index) => ({ number: 200 + index, name: `/F${String(index)}`, body: streamBody(form, '') }))
    : [];
  const prefix = distinct ? emptyForms.map(({ name }) => `${name} Do\n`).join('') : 'n\n'.repeat(65_535);
  const resources = `/XObject<</A 100 0 R/B 101 0 R${emptyForms.map(({ name, number }) => `${name} ${String(number)} 0 R`).join('')}>>`;
  const [firstFilter, secondFilter] = COUNTED_FORM_FILTER_OBJECTS;
  const painted = (filter: number, text: string, tint: string): string =>
    streamBody(
      `${form}/Filter ${String(filter)} 0 R`,
      latin1Text(deflateZlib(latin1Bytes(`BT /F 12 Tf 10 20 Td (${text}) Tj ET /S cs ${tint} sc 0 0 10 10 re f`))),
    );
  return buildPdf([
    {
      xref: 'stream',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 40]/Contents 4 0 R/Resources<<${resources}/Font<</F 103 0 R>>/ColorSpace<</S[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]>>>>>>`,
        },
        { number: 4, body: streamBody('', `${prefix}0.1 g /A Do /B Do 0.2 g /A Do /B Do 0.3 g /A Do /B Do`) },
        { number: 100, body: painted(firstFilter, 'A', '0.4') },
        { number: 101, body: painted(secondFilter, 'B', '0.6') },
        { number: firstFilter, body: '/FlateDecode' },
        { number: 103, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: secondFilter, body: '/FlateDecode' },
        ...emptyForms,
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};
