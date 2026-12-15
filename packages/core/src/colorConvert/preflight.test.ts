import type { RewriteColorOptions } from './rewriteContent.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import syntheticCmykBytes from '../../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { ValidationError } from '../error/validationError.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { writeGtsPdfxOutputIntent } from '../pdfx/writeOutputIntent.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { convertForms } from './convertForms.ts';
import { convertTransparencyGroups } from './convertGroups.ts';
import { convertImages as convertImagesRaw } from './convertImages.ts';
import { convertIndexedSpaces } from './convertIndexed.ts';
import { convertMeshShadings } from './convertMeshes.ts';
import { convertOtherCarriers } from './convertOtherCarriers.ts';
import { convertShadings } from './convertShadings.ts';
import { convertSpotSpaces } from './convertSpots.ts';
import { checkPassRefusals as checkPassRefusalsRaw, markRefusalsChecked } from './preflight.ts';
import { rewritePageColors } from './rewritePage.ts';

const checkPassRefusals = inOperationOf(checkPassRefusalsRaw);
const convertImages = inOperationOf(convertImagesRaw);

const withPage = (entries: string): ReturnType<typeof loadDocument> =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]${entries}>>` },
        ],
      },
    ]).bytes,
  );

// ISO 32000-1:2008, 14.5: PieceInfo on the page is private data that colour conversion would invalidate.
const withPieceInfo = (): ReturnType<typeof loadDocument> => withPage('/Resources<<>>/PieceInfo<</App<<>>>>');

// ISO 32000-1:2008, 8.6.5.6 and 14.11.5: each document holds exactly one refusal, so a pass that checks only some of them misses the others.
const refused = [
  ['application-data', withPieceInfo],
  ['default-gray', () => withPage('/Resources<</ColorSpace<</DefaultGray/DeviceGray>>>>')],
  ['default-cmyk-conflict', () => withPage('/Resources<</ColorSpace<</DefaultCMYK/DeviceGray>>>>')],
  [
    'output-intent-conflict',
    () => {
      const document = withPage('/Resources<<>>');
      writeGtsPdfxOutputIntent(document, { outputProfile: syntheticCmykBytes, outputConditionIdentifier: 'Synthetic', info: 'Synthetic CMYK' });
      return document;
    },
  ],
] as const;

const passes = [
  ['convertTransparencyGroups', inOperationOf(convertTransparencyGroups)],
  ['convertForms', inOperationOf(convertForms)],
  ['rewritePageColors', inOperationOf(rewritePageColors)],
  ['convertImages', convertImages],
  ['convertIndexedSpaces', inOperationOf(convertIndexedSpaces)],
  ['convertSpotSpaces', inOperationOf(convertSpotSpaces)],
  ['convertShadings', inOperationOf(convertShadings)],
  ['convertMeshShadings', inOperationOf(convertMeshShadings)],
  ['convertOtherCarriers', inOperationOf(convertOtherCarriers)],
] as const;

const options = (): RewriteColorOptions => ({ sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) });

describe('checkPassRefusals', () => {
  it.each(passes)('checks every refusal when %s is called on its own', (_, pass) => {
    for (const [reason, document] of refused) {
      expect(() => pass(document(), options())).toThrow(ValidationError);
      expect(() => pass(document(), options())).toThrow(expect.objectContaining({ reason }));
    }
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
