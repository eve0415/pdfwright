import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { WriteIllustratorPdfOptions } from '../writeIllustratorPdf.ts';

import { writeIllustratorFile } from '../writeIllustratorFile.ts';

/** Writes what `writeIllustratorPdf` writes, with several artboards, open subpaths, process-swatch rasters, stroke styles other than the default and the native form of compatibility 17 written rather than refused, for the package's own tests and the files that would confirm their native form in Illustrator. */
export const writeUnchecked = (model: IllustratorDocument, options: WriteIllustratorPdfOptions = {}): Uint8Array<ArrayBuffer> =>
  writeIllustratorFile(model, options, [
    'illustrator-artboards',
    'illustrator-compatibility',
    'illustrator-open-path',
    'illustrator-process-raster',
    'illustrator-stroke-style',
  ]);
