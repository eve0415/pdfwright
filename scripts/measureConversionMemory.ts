import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { convertToCmyk } from '../packages/core/src/colorConvert/convertToCmyk.ts';
import { pdfDate } from '../packages/core/src/date/pdfDate.ts';
import { loadDocument } from '../packages/core/src/document/loadDocument.ts';

import { measurePrintFile, MemorySampler, peakResidentBytes } from './memoryMeasurement.ts';

const imageRows = function* (): Generator<Uint8Array> {
  for (let group = 0; group < 1170; group++) {
    const row = new Uint8Array(7440);
    row.set(randomBytes(6800));
    for (let repeat = 0; repeat < Math.min(3, 3508 - group * 3); repeat++) {
      yield row;
    }
  }
};

const measure = async (filePath: string): Promise<void> => {
  const memory = new MemorySampler();
  memory.enter('start');
  memory.enter('load');
  const input = readFileSync(filePath);
  memory.sample();
  const document = loadDocument(input, { shouldStop: memory.poll });
  memory.sample();
  memory.enter('convert');
  const report = convertToCmyk(document, {
    sourceRgbProfile: readFileSync('tests/fixtures/icc/sRGB.icm'),
    outputProfile: readFileSync('tests/fixtures/icc/fogra28l.icc'),
    outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    pdfx: {
      trapped: 'False',
      documentId: 'uuid:10c18da4-d7f3-4bc2-8c22-6a490b9f55f2',
      metadataDate: pdfDate({ year: 2024, month: 1, day: 1, hour: 0, minute: 0, second: 0, offset: 'Z' }),
    },
  });
  memory.sample();
  memory.enter('streamed save');
  const streamed = document.save();
  memory.sample();
  let streamedBytes = 0;
  for await (const chunk of streamed.toStream()) {
    streamedBytes += chunk.length;
    memory.poll();
  }
  memory.sample();
  console.log(
    JSON.stringify({
      inputBytes: input.length,
      pages: document.pageCount,
      peakBytes: memory.peakBytes,
      allocationPeakBytes: memory.allocationPeakBytes,
      peakResidentBytes: peakResidentBytes(),
      stages: memory.stages,
      loadPolls: memory.pollsIn('load'),
      convertPolls: memory.pollsIn('convert'),
      streamedBytes,
      streamedKind: streamed.kind,
      convertedImages: report.images.converted,
    }),
  );
};

if (process.argv[2] === '--measure') {
  const filePath = process.argv.at(3);
  if (filePath === undefined) {
    throw new Error('fixture path is missing');
  }
  await measure(filePath);
} else {
  const pageCount = Number(process.argv[2] ?? 10);
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 10) {
    throw new Error('page count must be from 1 to 10');
  }
  await measurePrintFile(import.meta.filename, pageCount, { width: 2480, height: 3508, colorSpace: 'DeviceRGB', rows: imageRows });
}
