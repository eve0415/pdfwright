import { expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

const segment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [
  0xff,
  marker,
  (payload.length + 2) >> 8,
  (payload.length + 2) & 0xff,
  ...payload,
];

// An 8 by 8 baseline RGB JPEG of one MCU, with one-code Huffman tables and quantization steps of 1.
const huffman = (tableClass: number): Array<number> => segment(0xc4, [tableClass, 1, ...Array.from({ length: 15 }, () => 0), 0]);
const jpeg = Uint8Array.from([
  0xff,
  0xd8,
  ...segment(0xdb, [0, ...Array.from({ length: 64 }, () => 1)]),
  ...huffman(0x00),
  ...huffman(0x10),
  ...segment(0xc0, [8, 0, 8, 0, 8, 3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0]),
  ...segment(0xda, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]),
  0,
  15,
  0xff,
  0xd9,
]);

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

// Transcoding the inline JPEG makes the save streamed; only the save and a weak reference to the document leave this function.
const transcodedSave = () => {
  const content = `q BI /W 8 /H 8 /BPC 8 /CS /RGB /F /DCT ID\n${latin1Text(jpeg)}\nEI Q`;
  const { bytes: source } = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', content) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);
  const document = loadDocument(source);
  convertToCmyk(document, {
    sourceRgbProfile: srgbBytes,
    outputProfile: fograBytes,
    outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    pdfx: false,
    compressedRgbImages: 'transcode',
  });
  const saved = document.save({ mode: 'full' });
  return { saved, document: new WeakRef(document), bytes: saved.toBytes() };
};

it('lets a document be collected while its streamed save is kept, and reads the same output after', async () => {
  const { saved, document, bytes } = transcodedSave();
  await collect();
  expect([saved.kind, document.deref() === undefined, saved.toBytes()]).toStrictEqual(['streamed', true, bytes]);
});
