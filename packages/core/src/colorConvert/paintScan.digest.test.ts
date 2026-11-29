import type { LoadedDocument } from '../document/loadDocument.ts';

import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { md5 } from '../hash/md5.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { scanPaint } from './paintScan.ts';

vi.mock(import('../hash/md5.ts'), { spy: true });

const PASS = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) } as const;

/** The length of the content of form 7, longer than anything else the scan hashes. */
const FORM_LENGTH = 64 * 1024;

/** `pages` pages with resource dictionaries of their own that name form 7, whose content is FORM_LENGTH bytes long, as X, and paint pattern 5, which has no Resources, selects an overprint state, paints red and paints X. */
const sharedFormPdf = (pages: number): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          {
            number: 2,
            body: `<</Type/Pages/Kids[${Array.from({ length: pages }, (_, index) => `${String(20 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages)}>>`,
          },
          ...Array.from({ length: pages }, (_, index) => index).flatMap(index => [
            {
              number: 20 + 2 * index,
              body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents ${String(21 + 2 * index)} 0 R/Resources<</Pattern<</Q 5 0 R>>/ExtGState<</GS1 6 0 R>>/XObject<</X 7 0 R>>>>>>`,
            },
            { number: 21 + 2 * index, body: streamBody('', '/Pattern cs /Q scn 0 0 5 5 re f') },
          ]),
          {
            number: 5,
            body: streamBody('/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10', '/GS1 gs 1 0 0 rg 0 0 1 1 re f /X Do'),
          },
          { number: 6, body: '<</Type/ExtGState/OP true/op true/OPM 1>>' },
          { number: 7, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>', `${' '.repeat(FORM_LENGTH - 12)}0 0 1 1 re f`) },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

/** How many times the plan scan of `sharedFormPdf(pages)` hashes data as long as form 7's. */
const formHashes = (pages: number): number => {
  const document = sharedFormPdf(pages);
  vi.mocked(md5).mockClear();
  scanPaint(document, PASS);
  return vi.mocked(md5).mock.calls.filter(([bytes]) => bytes.length >= FORM_LENGTH).length;
};

describe('digests the carrier scan computes', () => {
  // ISO 32000-1:2008, 7.3.8.1: a stream is an indirect object, so the scan reads the data of form 7 once however many resource dictionaries name it.
  it('hashes the data of a form that pages with resource dictionaries of their own name as often for eight pages as for two', () => {
    expect([formHashes(2), formHashes(8)]).toStrictEqual([2, 2]);
  });
});
