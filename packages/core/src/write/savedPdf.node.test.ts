import type { RandomAccessSource } from '../parse/sourcePages.ts';

import { expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { chargeImage, currentMeter } from '../operation/operation.ts';
import { PdfEmitter } from '../save/emitter.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { streamedPdf } from './savedPdf.ts';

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

const IMAGE = {};

// A streamed save of one byte, under limits of 100 processed bytes and 50 image bytes, whose generation charges `processed` and `image`; only the save and a weak reference to its document leave this function.
const chargingSave = (processed: number, image: number) => {
  const document = {};
  const saved = streamedPdf(
    [
      {
        length: 1,
        *produce() {
          currentMeter().charge(processed);
          chargeImage(IMAGE, image);
          yield Uint8Array.of(1);
        },
      },
    ],
    { mode: 'full', warnings: [], maxProcessedBytes: 100, maxImageBytes: 50, maxSourceReadBytes: 0, owner: document },
  );
  return { saved, document: new WeakRef(document) };
};

// The outcome of a read that resolves to the number of bytes it read: that number, or the reason of the ResourceLimitError it threw; anything else it throws is thrown on.
const outcome = async (read: () => Promise<number>): Promise<number | string> => {
  try {
    return await read();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

it('reads a streamed save whose document has been collected under the save limits, at each limit and one past it', async () => {
  const saves = [chargingSave(100, 50), chargingSave(101, 50), chargingSave(100, 51)];
  await collect();
  const outcomes = await Promise.all(
    saves.map(async ({ saved, document }) => [
      document.deref() === undefined,
      await outcome(() => Promise.resolve(saved.toBytes().length)),
      await outcome(async () => {
        let length = 0;
        for await (const chunk of saved.toStream()) {
          length += chunk.length;
        }
        return length;
      }),
    ]),
  );
  expect(outcomes).toStrictEqual([
    [true, 1, 1],
    [true, 'max-processed-bytes', 'max-processed-bytes'],
    [true, 'max-image-bytes', 'max-image-bytes'],
  ]);
});

const PAGE = 4096;
// Stream data that spans three pages of the source.
const DATA = `%${'p'.repeat(3 * PAGE)}`;

// A source of `bytes` that keeps a weak reference to each array it fills until `stopLogging` is called. It is made in a function of its own, so that its read closes over nothing of the document.
const loggingSource = (bytes: Uint8Array) => {
  const loaded: Array<WeakRef<Uint8Array>> = [];
  let logging = true;
  const source: RandomAccessSource = {
    byteLength: bytes.length,
    read(offset, target) {
      if (logging) {
        loaded.push(new WeakRef(target));
      }
      target.set(bytes.subarray(offset, offset + target.length));
      return target.length;
    },
  };
  return {
    source,
    loaded,
    stopLogging: () => {
      logging = false;
    },
  };
};

// A streamed save of the stream data of a document loaded from a RandomAccessSource, left in the source as a part; only the save, a weak reference to the document and weak references to the arrays the load read leave this function.
const sourcePartSave = () => {
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources<<>>>>' },
        { number: 4, body: streamBody('', DATA) },
      ],
    },
  ]);
  const { source, loaded, stopLogging } = loggingSource(bytes);
  const document = loadDocument(source, { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE });
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the loaded document has no internals');
  }
  const stream = withDocumentOperation(document, () => internals.objects.resolve(4, 0));
  if (stream.kind !== 'stream') {
    throw new Error('object 4 is not a stream');
  }
  const emitter = new PdfEmitter('part');
  emitter.data(stream.data);
  stopLogging();
  const saved = streamedPdf(emitter.finishParts(), {
    mode: 'full',
    warnings: [],
    maxProcessedBytes: 0,
    maxImageBytes: 0,
    maxSourceReadBytes: DATA.length,
    owner: document,
  });
  return { saved, document: new WeakRef(document), loaded };
};

it('keeps neither the document nor the pages its cache held alive through a source part, and reads the same bytes after both are collected', async () => {
  const { saved, document, loaded } = sourcePartSave();
  await collect();
  expect([
    saved.kind,
    document.deref() === undefined,
    loaded.length > 2,
    loaded.filter(page => page.deref() !== undefined).length,
    saved.toBytes(),
  ]).toStrictEqual(['streamed', true, true, 0, latin1Bytes(DATA)]);
});
