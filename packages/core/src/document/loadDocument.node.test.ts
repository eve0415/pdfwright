import type { TestObject } from '../testing/pdfBuilder.ts';

import { expect, it } from 'vitest';

import charges from '../chargeRevisionCharges.json';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { createBudget } from './budget.ts';
import { loadDocument } from './loadDocument.ts';

it('recovers the same stream and warning on repeated reads beyond the endstream index bound', () => {
  const streams = 28_000;
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
  ];
  const first = 4;
  const last = first + streams - 1;
  // Each stream starts one block after the last. The comment fills its block with extra keywords after the actual end of the stream.
  for (let number = first; number <= last; number++) {
    const body = `<</Length 0>>\nstream\n${number === last ? 'last' : 'fill'}\nendstream\nendobj\n%`;
    const room = 1024 - `${String(number)} 0 obj\n${body}\nendobj\n`.length;
    objects.push({ number, body: body + 'endstream'.repeat(Math.floor(room / 9)).padEnd(room, ' ') });
  }
  const pdf = buildPdf([{ objects, xref: 'classic', trailer: '/Root 1 0 R' }]);
  const document = loadDocument(pdf.bytes, { parsedObjectCacheBytes: 0 });
  for (let number = first; number < last; number++) {
    document.read(pdfReference(number, 0));
  }
  const read = () => {
    const budget = createBudget([document]);
    const before = document.warnings.length;
    const decoded = budget.run(() => document.decodeStream(pdfReference(last, 0)));
    return { decoded, warnings: document.warnings.slice(before), charge: budget.processedBytes.spent };
  };
  const original = read();
  document.read(pdfReference(first, 0));
  const again = read();
  expect([original, again]).toStrictEqual(
    Array.from({ length: 2 }, () => ({
      decoded: { data: new TextEncoder().encode('last'), filterOutputBytes: 0, remainingFilters: [], warnings: [] },
      warnings: [
        {
          code: 'stream-length-recovered',
          detail: 'stream Length 0, found 4 bytes before endstream',
          objectNumber: last,
          offset: (pdf.offsets.get(last) ?? 0) + `${String(last)} 0 obj\n<</Length 0>>\nstream\n`.length,
        },
      ],
      charge: charges.nodeCharges['decodeStream.unkeptEndstream'],
    })),
  );
});
