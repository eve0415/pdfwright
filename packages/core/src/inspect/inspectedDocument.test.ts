import type { LoadedDocument } from '../document/loadDocument.ts';

import { expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { listSubsetTags } from '../font/embed/listSubsetTags.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { listColorants } from './colorants/listColorants.ts';
import { listFonts } from './fonts/listFonts.ts';
import { listOptionalContent } from './optionalContent/listOptionalContent.ts';
import { createGlyphOutlineReader } from './paints/glyphOutlineReader.ts';
import { walkGeometry } from './paints/walkGeometry.ts';
import { walkPaints } from './paints/walkPaints.ts';
import { extractText } from './text/extractText.ts';

const { bytes } = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]);

const go = (): undefined => undefined;

it.each<readonly [string, (document: LoadedDocument) => object]>([
  ['extractText', document => extractText(document, 0)],
  ['walkPaints', document => walkPaints(document, 0, go)],
  ['walkGeometry', document => walkGeometry(document, 0, go)],
  ['createGlyphOutlineReader', document => createGlyphOutlineReader(document)],
  ['listColorants', document => listColorants(document)],
  ['listFonts', document => listFonts(document)],
  ['listSubsetTags', document => listSubsetTags(document)],
  ['listOptionalContent', document => listOptionalContent(document)],
])('%s names its document argument when loadDocument did not return it, and takes one it did', (_name, inspect) => {
  const document = loadDocument(bytes);
  expect(() => inspect({ ...document })).toThrow(InvalidArgumentError);
  expect(() => inspect({ ...document })).toThrow(expect.objectContaining({ argument: 'document' }));
  expect(() => inspect(document)).not.toThrow();
});
