import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { cmyk } from '../packages/core/src/document/color.ts';
import { loadDocument } from '../packages/core/src/document/loadDocument.ts';
import { rect } from '../packages/core/src/document/rect.ts';
import { pt } from '../packages/core/src/length/length.ts';

import { measurePrintFile, MemorySampler, peakResidentBytes } from './memoryMeasurement.ts';

const imageRows = function* (): Generator<Uint8Array> {
  for (let group = 0; group < 500; group++) {
    const row = new Uint8Array(20_000);
    row.set(randomBytes(15_000));
    for (let repeat = 0; repeat < 10; repeat++) {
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
  memory.enter('edit');
  const plate = document.separation({ name: 'Proof', alternate: cmyk(0, 0, 0, 0.2) });
  const page = document.page(0);
  page.setBox('TrimBox', rect(pt(10), pt(10), pt(580), pt(830)));
  page.appendContent(content => {
    content.fillColor(plate, 1);
    content.path(draw => draw.rect(pt(20), pt(20), pt(100), pt(100)));
    content.fill('nonzero');
  });
  memory.sample();
  memory.enter('full save');
  const full = document.save({ mode: 'full' });
  memory.sample();
  const fullBytes = full.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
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
      fullSavePolls: memory.pollsIn('full save'),
      fullBytes,
      streamedBytes,
      streamedKind: streamed.kind,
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
  await measurePrintFile(import.meta.filename, 10, { width: 5000, height: 5000, colorSpace: 'DeviceCMYK', rows: imageRows });
}
