import type { RewriteColorOptions } from './rewriteContent.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { ValidationError } from '../error/validationError.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { convertImages as convertImagesRaw } from './convertImages.ts';
import { checkPassRefusals as checkPassRefusalsRaw, markRefusalsChecked } from './preflight.ts';

const checkPassRefusals = inOperationOf(checkPassRefusalsRaw);
const convertImages = inOperationOf(convertImagesRaw);

// ISO 32000-1:2008, 14.5: PieceInfo on the page is private data that colour conversion would invalidate.
const withPieceInfo = (): ReturnType<typeof loadDocument> =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>/PieceInfo<</App<<>>>>>>' },
        ],
      },
    ]).bytes,
  );

const options = (): RewriteColorOptions => ({ sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) });

describe('checkPassRefusals', () => {
  it('checks the refusals of a pass called on its own', () => {
    expect(() => {
      checkPassRefusals(withPieceInfo(), options());
    }).toThrow(ValidationError);
    expect(() => convertImages(withPieceInfo(), options())).toThrow(expect.objectContaining({ reason: 'application-data' }));
  });

  it('skips the check only for the options object recorded as checked', () => {
    const checked = options();
    markRefusalsChecked(checked);
    const document = withPieceInfo();
    expect(() => {
      checkPassRefusals(document, checked);
    }).not.toThrow();
    expect(() => convertImages(document, checked)).not.toThrow();
    expect(() => {
      checkPassRefusals(document, { ...checked });
    }).toThrow(expect.objectContaining({ reason: 'application-data' }));
  });
});
