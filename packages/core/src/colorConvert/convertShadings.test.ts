import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertShadings } from './convertShadings.ts';

const OPTIONS = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) };

const shading = (entries: string): string => `<</ShadingType 1/ColorSpace/DeviceRGB/Function 5 0 R${entries}>>`;
// Three direct shadings of one function: two alike, and one whose Domain is another.
const SHADINGS = `<</Shading<</A${shading('')}/B${shading('/BBox[0 0 1 1]')}/C${shading('/Domain[0 0.5 0 0.5]')}>>>>`;

const pages = (count: number, resources: string, content = '/A sh /B sh /C sh'): LoadedDocument => {
  const numbers = Array.from({ length: count }, (_, index) => 6 + index);
  return loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(count)}>>` },
          { number: 3, body: SHADINGS },
          { number: 4, body: streamBody('', content) },
          { number: 5, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 2 copy mul }') },
          ...numbers.map(number => ({ number, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources ${resources}>>` })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
};

const functionOf = (document: LoadedDocument, page: number, name: string): PdfDirectObject | undefined => {
  const shadings = document.page(page).resources().get(pdfName('Shading').bytes);
  const value = shadings?.kind === 'dictionary' ? shadings.entries.get(pdfName(name).bytes) : undefined;
  return value?.kind === 'dictionary' ? value.entries.get(pdfName('Function').bytes) : undefined;
};

const domainOf = (document: LoadedDocument, value: PdfDirectObject | undefined): ReadonlyArray<unknown> => {
  const written = value?.kind === 'reference' ? document.get(value) : undefined;
  const domain = written?.kind === 'stream' ? written.dictionary.get(pdfName('Domain').bytes) : undefined;
  return domain?.kind === 'array' ? domain.items.map(item => (item.kind === 'real' ? item.value : undefined)) : [];
};

const chargedPages = (count: number, resources: string): number => {
  const document = pages(count, resources);
  return inOperation(() => {
    convertShadings(document, OPTIONS);
    return currentMeter().used;
  });
};

describe('the function of a shading that several pages and names reach', () => {
  // The passes before this one can give each page a copy of the Resources its file shares. The report counts the shadings of each resource dictionary once.
  it.each([
    { holder: 'one Resources object', resources: '3 0 R', shadings: 3 },
    { holder: 'Resources of each page alike', resources: SHADINGS, shadings: 6 },
  ])('is sampled and written once for each Domain, with $holder', ({ resources, shadings }) => {
    const document = pages(2, resources);
    expect(inOperation(() => convertShadings(document, OPTIONS)).shadings).toBe(shadings);
    const [first, second] = [0, 1].map(page => ['A', 'B', 'C'].map(name => functionOf(document, page, name)));
    expect(second).toStrictEqual(first);
    expect(first?.[1]).toStrictEqual(first?.[0]);
    expect([domainOf(document, first?.[0]), domainOf(document, first?.[2])]).toStrictEqual([
      [0, 1, 0, 1],
      [0, 0.5, 0, 0.5],
    ]);
    // A function of two inputs is sampled on a grid of 65 by 65 points.
    expect(chargedPages(2, resources) - chargedPages(1, resources)).toBeLessThan(65 * 65 * VALUE_WEIGHT);
  });

  it('is sampled for each rendering intent the shading is painted with', () => {
    const document = pages(1, SHADINGS, '/A sh /AbsoluteColorimetric ri /B sh');
    inOperation(() => convertShadings(document, OPTIONS));
    const [relative, absolute] = ['A', 'B'].map(name => functionOf(document, 0, name));
    expect([relative?.kind, absolute?.kind]).toStrictEqual(['reference', 'reference']);
    expect(absolute).not.toStrictEqual(relative);
    // The source function is deleted once nothing refers to it.
    expect(document.get(pdfReference(5, 0)).kind).toBe('null');
  });
});
