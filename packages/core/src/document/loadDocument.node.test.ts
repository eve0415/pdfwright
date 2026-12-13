import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadedDocument } from './loadDocument.ts';

import { expect, it } from 'vitest';

import charges from '../chargeRevisionCharges.json';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes } from '../testing/pdfBuilder.ts';

import { createBudget } from './budget.ts';
import { loadDocument } from './loadDocument.ts';

// Every warning a document has reported: those it keeps, and the count of the rest that its final warnings-truncated warning carries.
const reported = (document: LoadedDocument): number => {
  const { warnings } = document;
  const truncated = warnings.at(-1);
  return truncated?.code === 'warnings-truncated' ? warnings.length - 1 + Number(/^\d+/u.exec(truncated.detail)?.[0]) : warnings.length;
};

it('recovers streams and resumes refused searches beyond the endstream index bound', () => {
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
  const long = last + 1;
  const payload = 'x'.repeat(3072);
  objects.push({ number: long, body: `<</Length 0>>\nstream\n${payload}\nendstream` });
  const pdf = buildPdf([{ objects, xref: 'classic', trailer: '/Root 1 0 R' }]);
  // The warning a read of the last stream reports, from a document whose warnings are not yet cut short.
  const fresh = loadDocument(pdf.bytes, { parsedObjectCacheBytes: 0 });
  fresh.decodeStream(pdfReference(last, 0));
  const document = loadDocument(pdf.bytes, { parsedObjectCacheBytes: 0 });
  for (let number = first; number < last; number++) {
    document.read(pdfReference(number, 0));
  }
  const read = () => {
    const budget = createBudget([document]);
    // The reads before have filled the warnings the document keeps, so the read's warning shows only in the count of the rest.
    const before = reported(document);
    const decoded = budget.run(() => document.decodeStream(pdfReference(last, 0)));
    return { decoded, warnings: reported(document) - before, charge: budget.processedBytes.spent };
  };
  const original = read();
  document.read(pdfReference(first, 0));
  const again = read();
  document.read(pdfReference(last - 1, 0));
  const afterAnotherBlock = read();
  const attempt = () => {
    const budget = createBudget([document], { maxProcessedBytes: 2700 });
    return budget.run(() => document.read(pdfReference(long, 0)));
  };
  let refusal: unknown;
  try {
    attempt();
  } catch (error: unknown) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason: 'max-processed-bytes' });
  const retry = attempt();
  expect(retry.kind === 'stream' ? retry.data : undefined).toStrictEqual(new TextEncoder().encode(payload));

  expect([fresh.warnings, document.warnings.length]).toStrictEqual([
    [
      {
        code: 'stream-length-recovered',
        detail: 'stream Length 0, found 4 bytes before endstream',
        objectNumber: last,
        offset: (pdf.offsets.get(last) ?? 0) + `${String(last)} 0 obj\n<</Length 0>>\nstream\n`.length,
      },
    ],
    1025,
  ]);
  expect([original, again, afterAnotherBlock]).toStrictEqual(
    [
      charges.nodeCharges['decodeStream.unkeptEndstream'],
      charges.nodeCharges['decodeStream.lastUnkeptEndstream'],
      charges.nodeCharges['decodeStream.unkeptEndstream'],
    ].map(charge => ({
      decoded: { data: new TextEncoder().encode('last'), filterOutputBytes: 0, remainingFilters: [], warnings: [] },
      warnings: 1,
      charge,
    })),
  );
});

const PAYLOAD_BYTES = 5_767_168;

const largeDamagedPdf = (streams: number, fill: number): Uint8Array => {
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]/Rotate 0 >>' },
    ...Array.from({ length: streams }, (_, index) => ({ number: index + 4, body: '<</Length 1>>\nstream\n@\nendstream' })),
  ];
  const skeleton = buildPdf([{ objects, xref: 'classic', trailer: '/Root 1 0 R' }]);
  const oldXref = skeleton.sections[0] ?? 0;
  const growth = PAYLOAD_BYTES - 1;
  const xrefOffset = oldXref + streams * growth;
  let number = 0;
  const xref = latin1Bytes(
    skeleton.text
      .slice(oldXref)
      .replaceAll(/^\d{10}(?= \d{5} [fn] )/gmu, offset => String(Number(offset) + Math.max(0, number++ - 4) * growth).padStart(10, '0'))
      .replace(/startxref\n\d+/u, `startxref\n${String(xrefOffset)}`),
  );
  const bytes = new Uint8Array(xrefOffset + xref.length);
  let start = 0;
  for (let index = 0; index < streams; index++) {
    const marker = skeleton.text.indexOf('@', start);
    bytes.set(skeleton.bytes.subarray(start, marker), start + index * growth);
    const dataStart = marker + index * growth;
    bytes.fill(fill, dataStart, dataStart + PAYLOAD_BYTES - 1);
    bytes[dataStart + PAYLOAD_BYTES - 1] = 0x61;
    start = marker + 1;
  }
  bytes.set(skeleton.bytes.subarray(start, oldXref), start + streams * growth);
  bytes.set(xref, xrefOffset);
  return bytes;
};

// The first pass is also charged once for the blocks after the one that holds the last endstream, the cross-reference section and trailer, which the backward read for that keyword reads: 2,388, 3,791, 988 and 2,010 bytes.
it.each([
  { streams: 150, fill: 0x61, first: 2_595_299_228, again: 11_534_756 },
  { streams: 200, fill: 0x61, first: 3_460_398_929, again: 11_534_756 },
  { streams: 70, fill: 0, first: 1_614_804_965, again: 11_534_755 },
  { streams: 100, fill: 0, first: 2_306_866_334, again: 11_534_756 },
])('keeps the scan charged once across $streams large streams filled with $fill', ({ streams, fill, first, again }) => {
  const document = loadDocument(largeDamagedPdf(streams, fill), { parsedObjectCacheBytes: 0 });
  const pass = createBudget([document]);
  for (let number = 4; number < streams + 4; number++) {
    pass.run(() => document.decodeStream(pdfReference(number, 0)));
  }
  document.read(pdfReference(4, 0));
  const repeat = createBudget([document]);
  const { data, ...result } = repeat.run(() => document.decodeStream(pdfReference(streams + 3, 0)));
  expect([
    pass.processedBytes.spent,
    repeat.processedBytes.spent,
    result,
    data.length,
    data.every((value, index) => value === (index === PAYLOAD_BYTES - 1 ? 0x61 : fill)),
  ]).toStrictEqual([first, again, { filterOutputBytes: 0, remainingFilters: [], warnings: [] }, PAYLOAD_BYTES, true]);
});
