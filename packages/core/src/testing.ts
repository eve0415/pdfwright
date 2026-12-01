// The fixture builders of @pdfwright/core/testing, which write small PDFs with computed offsets for tests, damaged files included.
export { BuildPdfError } from './testing/buildPdfError.ts';
export { buildPdf, latin1Bytes, latin1Text, streamBody } from './testing/pdfBuilder.ts';
export type { BuildPdfReason } from './testing/buildPdfError.ts';
export type { BuildPdfOptions, NonConformingShape, TestFreeObject, TestObject, TestObjectStream, TestPdf, TestSection } from './testing/pdfBuilder.ts';
