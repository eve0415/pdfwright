import type { StructureStatus } from '@pdfwright/core';

import { loadDocument } from '@pdfwright/core';
import { buildPdf, latin1Bytes } from '@pdfwright/core/testing';

export const loadIntactAndDamaged = (): ReadonlyArray<StructureStatus> => {
  const pdf = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);
  // startxref now points past the end of the file, so loading has to rebuild the cross-reference data.
  const damaged = latin1Bytes(pdf.text.replace(/startxref\n\d+/u, 'startxref\n999999'));
  return [loadDocument(pdf.bytes).structure.status, loadDocument(damaged).structure.status];
};
