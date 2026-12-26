import type { PdfDate, SavedPdf } from '@pdfwright/core';
import type { ConversionReport, PdfX4Report } from '@pdfwright/core/print';

import { loadDocument } from '@pdfwright/core';
import { checkPdfX4, convertToCmyk } from '@pdfwright/core/print';

export interface PrintConversionInput {
  readonly input: Uint8Array;
  readonly sourceRgbProfile: Uint8Array;
  readonly outputProfile: Uint8Array;
  readonly outputConditionIdentifier: string;
  readonly metadataDate: PdfDate;
  readonly documentId: string;
}

export interface PrintConversionResult {
  readonly conversion: ConversionReport;
  readonly structure: PdfX4Report;
  readonly saved: SavedPdf;
}

export const preparePrintPdf = ({
  input,
  sourceRgbProfile,
  outputProfile,
  outputConditionIdentifier,
  metadataDate,
  documentId,
}: PrintConversionInput): PrintConversionResult => {
  const document = loadDocument(input);
  const conversion = convertToCmyk(document, {
    sourceRgbProfile,
    outputProfile,
    outputIntent: { outputConditionIdentifier },
    compressedRgbImages: 'transcode',
    pdfx: { trapped: 'False', metadataDate, documentId },
  });
  const structure = checkPdfX4(document);
  return { conversion, structure, saved: document.save() };
};
