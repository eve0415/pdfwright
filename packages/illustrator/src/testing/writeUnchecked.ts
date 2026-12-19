import type { IllustratorDocument } from '../model/illustratorDocument.ts';
import type { WriteIllustratorPdfOptions } from '../writeIllustratorPdf.ts';
import type { BufferedSavedPdf } from '@pdfwright/core';

import { saveIllustratorFile } from '../writeIllustratorFile.ts';

/** Writes what `writeIllustratorPdf` writes, with several artboards, open subpaths and stroke styles other than the default written rather than refused, for the package's own tests and the files that would confirm their native form in Illustrator. */
export const writeUnchecked = (model: IllustratorDocument, options: WriteIllustratorPdfOptions = {}): Uint8Array<ArrayBuffer> =>
  saveUnchecked(model, options).toBytes();

/** Saves what `writeUnchecked` writes. */
export const saveUnchecked = (model: IllustratorDocument, options: WriteIllustratorPdfOptions = {}): BufferedSavedPdf =>
  saveIllustratorFile(model, options, ['illustrator-artboards', 'illustrator-open-path', 'illustrator-stroke-style']);
