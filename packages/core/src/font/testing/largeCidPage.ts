import type { CMapProvider } from '../cmap/cmapProvider.ts';

import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

const CID = 9_007_190_664_806_400;

/** A page showing two adjacent CIDs, of which only the second has a W or W2 range. */
export const largeCidPage = (writingMode: 0 | 1): Uint8Array<ArrayBuffer> => {
  const first = String(CID);
  const second = String(CID + 1);
  const metrics = writingMode === 0 ? `/W[${second} ${second} 700]` : `/DW2[880 -1000]/W2[${second} ${second} -600 300 700]`;
  return Uint8Array.from(
    textPdfBytes({
      pages: [
        {
          content: writingMode === 0 ? 'BT /F 12 Tf 10 100 Td <000100020001> Tj ET' : 'BT /F 12 Tf 100 180 Td <000100020001> Tj ET',
          mediaBox: '0 0 200 200',
          resources: '/Font<</F 10 0 R>>',
        },
      ],
      objects: [
        { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding 12 0 R/DescendantFonts[11 0 R]>>' },
        { number: 11, body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/X/DW 1000${metrics}>>` },
        {
          number: 12,
          body: streamBody(
            '/Type/CMap',
            `/WMode ${String(writingMode)} def 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 begincidchar <0001> ${first} <0002> ${second} endcidchar`,
          ),
        },
      ],
    }),
  );
};

/** A page whose Encoding selects CID 5 and CID 2³² + 5, with a collection map that defines a two-byte and a three-byte code of value 5. */
export const largeCollectionCidPage = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [{ content: 'BT /F 12 Tf 10 100 Td <00010002> Tj ET', resources: '/Font<</F 10 0 R>>' }],
      objects: [
        { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding 12 0 R/DescendantFonts[11 0 R]>>' },
        { number: 11, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>/DW 1000>>' },
        {
          number: 12,
          body: streamBody('/Type/CMap', '1 begincodespacerange <0000> <FFFF> endcodespacerange 2 begincidchar <0001> 5 <0002> 4294967301 endcidchar'),
        },
      ],
    }),
  );

export const largeCollectionCidProvider: CMapProvider = {
  cmap: name =>
    name === 'Adobe-Japan1-UCS2'
      ? latin1Bytes('2 begincodespacerange <0000> <FFFF> <000000> <FFFFFF> endcodespacerange 2 beginbfchar <000005> <0041> <0005> <0042> endbfchar')
      : undefined,
};
