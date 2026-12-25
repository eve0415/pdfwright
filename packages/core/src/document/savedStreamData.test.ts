import type { PdfObject } from '../object/publicObject.ts';
import type { SegmentedStreamBytes } from '../object/streamBytes.ts';
import type { SavedPdf } from '../write/savedPdf.ts';
import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { createMd5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { comparison } from '../testing/byteComparison.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { seededBytes } from '../testing/seededBytes.ts';

import { cmyk } from './color.ts';
import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

// Lengths on both sides of the 16,384 bytes from which a save emits stream data as a view, and a length several times past it.
const SIZES = [0, 1, 16_383, 16_384, 16_385, 70_000] as const;
const FIRST_STREAM = 10;
const FLATE_STREAM = 20;
const INDIRECT_LENGTH_STREAM = 21;

const digest = (saved: SavedPdf): string => {
  const hash = createMd5();
  for (const chunk of saved.chunks) {
    hash.update(chunk);
  }
  return [...hash.digest()].map(byte => byte.toString(16).padStart(2, '0')).join('');
};

const plain = (data: Uint8Array, seed: number): Extract<PdfObject, { kind: 'stream' }> => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries([[pdfName('Seed').bytes, pdfInteger(seed)]]),
  data,
});

interface SourceOptions {
  readonly xref: 'classic' | 'stream' | 'hybrid';
  // A Length three bytes short on the last stream of SIZES, which loading repairs.
  readonly wrongLength?: boolean;
}

// A file with one stream of each of SIZES, a Flate stream, a stream whose Length is an indirect object, and an update that replaces one stream; with a cross-reference stream, the catalog and page tree are members of an object stream.
const source = ({ xref, wrongLength = false }: SourceOptions): Uint8Array => {
  const streams = SIZES.map((size, index) => {
    const data = latin1Text(seededBytes(size, index + 1));
    const declared = wrongLength && index === SIZES.length - 1 ? size - 3 : size;
    return { number: FIRST_STREAM + index, body: `<</Index ${String(index)}/Length ${String(declared)}>>\nstream\n${data}\nendstream` };
  });
  const indirect = latin1Text(seededBytes(16_384, 40));
  const top = [
    { number: 1, body: `<</Type/Catalog/Pages 2 0 R/Streams[${SIZES.map((_, index) => `${String(FIRST_STREAM + index)} 0 R`).join(' ')} 20 0 R 21 0 R]>>` },
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
  ];
  const objects = [
    { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>/Contents 4 0 R>>' },
    { number: 4, body: streamBody('', '0 0 1 rg 10 10 50 50 re f') },
    ...streams,
    { number: FLATE_STREAM, body: streamBody('/Filter/FlateDecode', latin1Text(deflateZlib(seededBytes(40_000, 41)))) },
    { number: INDIRECT_LENGTH_STREAM, body: `<</Length 22 0 R>>\nstream\n${indirect}\nendstream` },
    { number: 22, body: String(indirect.length) },
  ];
  const update = { number: FIRST_STREAM + 2, body: streamBody('/Updated true', latin1Text(seededBytes(20_000, 42))) };
  if (xref === 'classic') {
    return buildPdf([
      { xref, objects: [...top, ...objects], trailer: '/Root 1 0 R' },
      { xref, objects: [update], trailer: '/Root 1 0 R' },
    ]).bytes;
  }
  return buildPdf(
    [
      { xref, objects, objectStreams: [{ number: 30, members: top, encoding: 'flate' }], xrefStreamEncoding: 'flate-up', trailer: '/Root 1 0 R' },
      { xref, objects: [update], xrefStreamEncoding: 'flate-up', trailer: '/Root 1 0 R' },
    ],
    { nonConforming: ['original-hybrid'] },
  ).bytes;
};

// New streams on both sides of the view length and appended content.
const add = (document: LoadedDocument): void => {
  document.object(plain(seededBytes(70_000, 52), 52));
  document.object(plain(seededBytes(16_383, 53), 53));
  document.page(0).appendContent(content => {
    content.fillColor(cmyk(0, 1, 0, 0));
    content.path(draw => draw.rect(pt(20), pt(20), pt(40), pt(40)));
    content.fill('nonzero');
  });
};

// Every kind of edit that puts stream data into a save: data replaced short and long, new Flate data, and what `add` adds.
const edit = (document: LoadedDocument): void => {
  document.set(pdfReference(FIRST_STREAM + 3, 0), plain(seededBytes(16_384, 50), 50));
  document.set(pdfReference(FIRST_STREAM + 1, 0), plain(seededBytes(100, 51), 51));
  document.replaceStreamData(pdfReference(FIRST_STREAM + 5, 0), seededBytes(30_000, 54), { filter: 'FlateDecode' });
  add(document);
};

const MODES = ['incremental', 'full', 'auto'] as const;

const loadedSaves = (name: string, bytes: Uint8Array | ReadonlyArray<Uint8Array>, change = edit): Array<readonly [string, SavedPdf]> =>
  MODES.flatMap(mode => {
    const edited = loadDocument(bytes);
    change(edited);
    return [
      [`${name} ${mode}`, loadDocument(bytes).save({ mode })],
      [`${name} edited ${mode}`, edited.save({ mode })],
    ] as const;
  });

const created = (): SavedPdf => {
  const document = createDocument();
  for (const [index, size] of SIZES.entries()) {
    document.object(plain(seededBytes(size, 60 + index), 60 + index));
  }
  document.object({
    kind: 'stream',
    dictionary: new PdfDictionaryEntries([[pdfName('Filter').bytes, pdfName('FlateDecode')]]),
    data: deflateZlib(seededBytes(40_000, 70)),
  });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) }).draw(content => {
    content.fillColor(cmyk(1, 0, 0, 0));
    content.path(draw => draw.rect(pt(10), pt(10), pt(50), pt(50)));
    content.fill('nonzero');
  });
  return document.save();
};

// A page that draws a DeviceRGB image whose Flate data is longer than the view length, converted to CMYK so that the save produces the image while it is read.
const converted = (): SavedPdf => {
  const side = 96;
  const bytes = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', 'q 100 0 0 100 0 0 cm /Im Do Q') },
        {
          number: 5,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width ${String(side)}/Height ${String(side)}/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode`,
            latin1Text(deflateZlib(seededBytes(side * side * 3, 80))),
          ),
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  const document = loadDocument(bytes);
  convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
  return document.save();
};

const cut = (bytes: Uint8Array, size: number): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size));

// Appending to a fixed Flate cross-reference stream pins the update's absolute offsets independently of full-rewrite compression.
const flateXrefBase = (saved: SavedPdf): LoadedDocument => {
  const offset = 226_964;
  const data = Uint8Array.fromHex(
    '789c63606060fdff9f9181819f810148d60249c69cc760f606a01c0303dbffff40921d4c7280494e302900d6f513a43e370244ca3581d9df407a190d41ec7546601304c1ea85c0a430986400e975cc03a9bc670ed69b032499949f004966d30920b2f434882cd307938960720a030300a86123be',
  );
  const stream = streamBody('/Type/XRef/Size 29/Root 1 0 R/W[1 3 2]/Filter/FlateDecode', latin1Text(data));
  const trailer = latin1Bytes(`28 0 obj\n${stream}\nendobj\nstartxref\n${String(offset)}\n%%EOF\n`);
  return loadDocument([...new ByteSource(saved.chunks).views(0, offset), trailer]);
};

const corpus = (): Array<readonly [string, SavedPdf]> => {
  const classic = source({ xref: 'classic' });
  const fromCreated = created();
  const editedFull = loadDocument(classic);
  edit(editedFull);
  const rewritten = editedFull.save({ mode: 'full' });
  const reloaded = loadDocument(rewritten.chunks);
  const appendBase = flateXrefBase(rewritten);
  const reference = pdfReference(FIRST_STREAM + 2, 0);
  const replacement = plain(seededBytes(16_385, 90), 90);
  reloaded.set(reference, replacement);
  appendBase.set(reference, replacement);
  return [
    ['created', fromCreated],
    ['converted', converted()],
    ...loadedSaves('classic', classic),
    ...loadedSaves('stream', source({ xref: 'stream' })),
    ...loadedSaves('hybrid', source({ xref: 'hybrid' })),
    ...loadedSaves('wrong length', source({ xref: 'classic', wrongLength: true })),
    ...loadedSaves('classic in 997-byte segments', cut(classic, 997)),
    ...loadedSaves('classic in 16,384-byte segments', cut(classic, 16_384)),
    ...loadedSaves('created and reloaded', fromCreated.chunks, add),
    ['edited, reloaded and edited incremental', appendBase.save({ mode: 'incremental' })],
    ['edited, reloaded and edited full', reloaded.save({ mode: 'full' })],
  ];
};

describe('saved stream data', () => {
  it('pins the bytes of a created save with object streams', () => {
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(100)) });
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(300), pt(200)) });
    expect(digest(document.save({ objectStreams: 'generate' }))).toBe('85c23a980f0bcf916dbaedb3a8cd1a89');
  });

  it('saves the bytes recorded for every kind of input, edit and mode, whatever the length of the stream data', () => {
    const digests = Object.fromEntries(corpus().map(([name, saved]) => [name, digest(saved)]));
    // Each digest covers the complete file, including any bytes emitted as views.
    expect(digests).toStrictEqual({
      'classic auto': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic edited auto': 'c47d940e83e6505a96ea92e966df09df',
      'classic edited full': 'cf20d277e773919be9f3d31ad18f3c12',
      'classic edited incremental': 'c47d940e83e6505a96ea92e966df09df',
      'classic full': '789d71c9db94cc058de999bb4996a43e',
      'classic in 16,384-byte segments auto': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic in 16,384-byte segments edited auto': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 16,384-byte segments edited full': 'cf20d277e773919be9f3d31ad18f3c12',
      'classic in 16,384-byte segments edited incremental': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 16,384-byte segments full': '789d71c9db94cc058de999bb4996a43e',
      'classic in 16,384-byte segments incremental': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic in 997-byte segments auto': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic in 997-byte segments edited auto': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 997-byte segments edited full': 'cf20d277e773919be9f3d31ad18f3c12',
      'classic in 997-byte segments edited incremental': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 997-byte segments full': '789d71c9db94cc058de999bb4996a43e',
      'classic in 997-byte segments incremental': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic incremental': '0ea7936c03773b41df87e5cc5af00c5c',
      converted: 'd92c194257b8eb1be8cb3187fb7e1ddf',
      created: '46985dae0e53d9ab7591f0f18c7249d5',
      'created and reloaded auto': '46985dae0e53d9ab7591f0f18c7249d5',
      'created and reloaded edited auto': '587b7ad0e5471e24420e183b48db90d1',
      'created and reloaded edited full': 'b4c8423e50bcb82413be8e0c76a66288',
      'created and reloaded edited incremental': '587b7ad0e5471e24420e183b48db90d1',
      'created and reloaded full': '0945a57d2d629374ccb8460a406a9d69',
      'created and reloaded incremental': '46985dae0e53d9ab7591f0f18c7249d5',
      'edited, reloaded and edited full': 'e4dd98230763091236251ada7929dec7',
      'edited, reloaded and edited incremental': 'd3772019adeb5e9f6b886cea29a12ab3',
      'hybrid auto': '2a2668df2d24d490d9fe8d32ec60ecb0',
      'hybrid edited auto': '31bdd59ec3aaf5d11d2e921f7b1ed3c2',
      'hybrid edited full': '77b8bb920b7c87218dd7180098a2ca36',
      'hybrid edited incremental': '31bdd59ec3aaf5d11d2e921f7b1ed3c2',
      'hybrid full': 'a2d7f7882235b360bc7a49f24135711b',
      'hybrid incremental': '2a2668df2d24d490d9fe8d32ec60ecb0',
      'stream auto': '253d789df8dd63278e540fa69cea75d0',
      'stream edited auto': '3e24582de3ee1d94b4a2bb0c2b9450c3',
      'stream edited full': '0323b10cc713687500ae8549baa5de85',
      'stream edited incremental': '3e24582de3ee1d94b4a2bb0c2b9450c3',
      'stream full': '7054b811b0a59509ecedf803be1bac6c',
      'stream incremental': '253d789df8dd63278e540fa69cea75d0',
      'wrong length auto': '4ffaeb037213b3e5bc89c207e2a4c031',
      'wrong length edited auto': 'c6fc19d459641374bf4962999844a145',
      'wrong length edited full': 'cf20d277e773919be9f3d31ad18f3c12',
      'wrong length edited incremental': 'c6fc19d459641374bf4962999844a145',
      'wrong length full': '2bec1bb92a240b4492352c3fc1d4804f',
      'wrong length incremental': '4ffaeb037213b3e5bc89c207e2a4c031',
    });
  });
});

// The data the document holds for a stream, as a save reads it.
const storedData = (document: LoadedDocument, objectNumber: number): Uint8Array | undefined => {
  const value = inOperation(() => internalsOf(document)?.objects.resolve(objectNumber, 0));
  return value?.kind === 'stream' && isUint8Array(value.data) ? value.data : undefined;
};

// The identifiers are fixed, because a derived identifier hashes the data as it was when the save was made.
const IDENTIFIER: [Uint8Array, Uint8Array] = [Uint8Array.of(1), Uint8Array.of(2)];

// A created document with a stream of each of `data`, saved.
const createdWith = (data: readonly [Uint8Array, Uint8Array]): SavedPdf => {
  const document = createDocument({ fileIdentifier: IDENTIFIER });
  document.object(plain(data[0], 1));
  document.object(plain(data[1], 2));
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
  return document.save();
};

// The classic source with its first stream's data set to the first of `data`, a page resource of the first, and a new stream of the second, saved in `mode`.
const loadedWith = (data: readonly [Uint8Array, Uint8Array], mode: 'incremental' | 'full'): SavedPdf => {
  const document = loadDocument(source({ xref: 'classic' }));
  document.set(pdfReference(FIRST_STREAM, 0), plain(data[0], 1));
  document.page(0).addResource('XObject', plain(data[0], 3));
  document.object(plain(data[1], 2));
  return document.save({ mode, fileIdentifier: IDENTIFIER });
};

// A copy of `bytes` in a resizable buffer, viewed by a length-tracking array.
const inResizable = (bytes: Uint8Array): Uint8Array => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.length, { maxByteLength: bytes.length * 2 }));
  copy.set(bytes);
  return copy;
};

// Every chunk a read of `stream` gives.
const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Array<Uint8Array>> => {
  const reader = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    chunks.push(read.value);
  }
  return chunks;
};

describe('segmented edits', () => {
  it('charges get for the bytes and descriptor of a segmented copy', () => {
    const document = loadDocument(source({ xref: 'classic' }));
    const spans = [Uint8Array.of(1, 2), Uint8Array.of(5), Uint8Array.of(8, 13, 21)];
    const value = { ...plain(Uint8Array.of(), 19), data: { byteLength: 6, spans } };
    const reference = document.object(value);
    const read = (maxProcessedBytes: number) =>
      withOperation([document], { maxProcessedBytes, maxImageBytes: 0 }, () => ({
        value: document.get(reference),
        charge: currentMeter().used,
      }));
    const cost = 6 + 128 + 256 * 3;
    expect(read(cost)).toStrictEqual({ value, charge: cost });
    const over = () => read(cost - 1);
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it.each([
    { name: 'an empty span', later: [new Uint8Array(), Uint8Array.of(47)] },
    { name: 'a non-byte span', later: [new DataView(new ArrayBuffer(1))] },
  ])('saves the first span list supplied by a getter that later returns $name', ({ later }) => {
    const document = createDocument();
    const first = Uint8Array.of(11, 23);
    const second = Uint8Array.of(47);
    let reads = 0;
    const data: SegmentedStreamBytes = {
      byteLength: 3,
      spans: [first, second],
    };
    Object.defineProperty(data, 'spans', {
      get: () => {
        reads++;
        return reads <= 3 ? [first, second] : [first, ...later];
      },
    });
    const reference = document.object({ ...plain(first, 19), data });
    const saved = loadDocument(document.save().toBytes());
    expect(saved.decodeStream(reference).data).toStrictEqual(Uint8Array.of(11, 23, 47));
    expect(reads).toBe(1);
  });

  it.each([new Uint8Array(), new DataView(new ArrayBuffer(1))])('rejects an invalid first span list supplied by a getter', invalidSpan => {
    const document = createDocument();
    const first = Uint8Array.of(11, 23);
    const second = Uint8Array.of(47);
    const data: SegmentedStreamBytes = { byteLength: 3, spans: [first, second] };
    let reads = 0;
    Object.defineProperty(data, 'spans', {
      get: () => (++reads === 1 ? [first, invalidSpan] : [first, second]),
    });
    const write = (): void => {
      reads = 0;
      document.object({ ...plain(first, 19), data });
    };
    expect(write).toThrow(InvalidArgumentError);
    expect(write).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
    expect(reads).toBe(1);
  });

  it('emits short edge spans directly and isolates copies returned by get', () => {
    const spans = [Uint8Array.of(3, 11), seededBytes(20_000, 76), Uint8Array.of(209)];
    const data: SegmentedStreamBytes = { byteLength: 20_003, spans };
    const value = { ...plain(new Uint8Array(), 19), data };
    const bytes = new Uint8Array(data.byteLength);
    bytes.set(Uint8Array.of(3, 11));
    bytes.set(seededBytes(20_000, 76), 2);
    bytes.set(Uint8Array.of(209), 20_002);
    for (const mode of MODES) {
      const document = loadDocument(source({ xref: 'classic' }));
      const expected = loadDocument(source({ xref: 'classic' }));
      const reference = pdfReference(FIRST_STREAM, 0);
      const supplied = [...spans];
      document.set(reference, { ...value, data: { byteLength: data.byteLength, spans: supplied } });
      supplied[0] = Uint8Array.of(18, 34);
      expected.set(reference, plain(bytes, 19));
      const copy = document.get(reference);
      expect(copy).toStrictEqual({ ...value, data });
      if (copy.kind === 'stream' && !isUint8Array(copy.data)) {
        for (const span of copy.data.spans) {
          span.fill(0x91);
        }
      }
      const saved = document.save({ mode, fileIdentifier: IDENTIFIER });
      const contiguous = expected.save({ mode, fileIdentifier: IDENTIFIER }).toBytes();
      expect(comparison(saved.toBytes(), contiguous)).toStrictEqual([contiguous.byteLength, -1]);
      expect(
        spans.map(span =>
          saved.chunks.some(chunk => chunk !== span && chunk.buffer === span.buffer && chunk.byteOffset === span.byteOffset && chunk.length === span.length),
        ),
      ).toStrictEqual([true, true, true]);
      const reloaded = loadDocument(saved.chunks);
      const reloadedContiguous = loadDocument(contiguous);
      expect(reloaded.structure).toStrictEqual(reloadedContiguous.structure);
      expect(reloaded.decodeStream(reference, { maxDecodedBytes: bytes.byteLength }).data).toStrictEqual(bytes);
      const tooShort = () => reloaded.decodeStream(reference, { maxDecodedBytes: bytes.byteLength - 1 });
      expect(tooShort).toThrow(ResourceLimitError);
      expect(tooShort).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    }

    const created = createDocument({ fileIdentifier: IDENTIFIER });
    const contiguous = createDocument({ fileIdentifier: IDENTIFIER });
    created.object(value);
    contiguous.object(plain(bytes, 19));
    const saved = created.save();
    const expected = contiguous.save().toBytes();
    expect(comparison(saved.toBytes(), expected)).toStrictEqual([expected.byteLength, -1]);
    expect(
      spans.map(span =>
        saved.chunks.some(chunk => chunk !== span && chunk.buffer === span.buffer && chunk.byteOffset === span.byteOffset && chunk.length === span.length),
      ),
    ).toStrictEqual([true, true, true]);
    expect(serializeObject(value, { fractionDigits: 5 })).toStrictEqual(serializeObject(plain(bytes, 19), { fractionDigits: 5 }));
  });

  it('refuses invalid span counts, empty spans and mismatched byte lengths at write ingress', () => {
    const document = loadDocument(source({ xref: 'classic' }));
    const created = createDocument();
    const reference = pdfReference(FIRST_STREAM, 0);
    const ingresses = [
      (value: PdfObject) => document.object(value),
      (value: PdfObject) => {
        document.set(reference, value);
      },
      (value: PdfObject) => document.page(0).addResource('XObject', value),
      (value: PdfObject) => created.object(value),
      (value: PdfObject) => serializeObject(value, { fractionDigits: 5 }),
    ];
    const first = Uint8Array.of(1, 2);
    const second = Uint8Array.of(3);
    for (const data of [
      { byteLength: 2, spans: [first] },
      { byteLength: 2, spans: [first, new Uint8Array()] },
      { byteLength: 4, spans: [first, second] },
    ]) {
      const value = { ...plain(first, 19), data };
      for (const write of ingresses) {
        const attempt = (): void => {
          write(value);
        };
        expect(attempt).toThrow(InvalidArgumentError);
        expect(attempt).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
      }
    }
  });
});

describe('a save already returned', () => {
  it('keeps its bytes through every edit made afterwards, including edits of the streams its chunks view', () => {
    const document = loadDocument(source({ xref: 'classic' }));
    document.set(pdfReference(FIRST_STREAM + 4, 0), plain(seededBytes(16_385, 100), 100));
    document.replaceStreamData(pdfReference(FIRST_STREAM + 5, 0), seededBytes(30_000, 101), { filter: 'FlateDecode' });
    const viewed = [storedData(document, FIRST_STREAM + 4), storedData(document, FIRST_STREAM + 5)];
    const saves = [document.save({ mode: 'incremental' }), document.save({ mode: 'full' })];
    const before = saves.map(saved => ({ saved, bytes: saved.toBytes() }));
    edit(document);
    document.set(pdfReference(FIRST_STREAM + 4, 0), plain(seededBytes(16_385, 102), 102));
    document.replaceStreamData(pdfReference(FIRST_STREAM + 5, 0), seededBytes(30_000, 103), { filter: 'FlateDecode' });
    document.delete(pdfReference(FLATE_STREAM, 0));
    document.save({ mode: 'full' });
    expect(saves.map(saved => viewed.map(data => saved.chunks.includes(data ?? new Uint8Array(1))))).toStrictEqual([
      [true, true],
      [true, true],
    ]);
    for (const { saved, bytes } of before) {
      expect(comparison(saved.toBytes(), bytes)).toStrictEqual([bytes.byteLength, -1]);
    }
  });

  it('changes with stream data of 16,384 bytes or more that the caller gave and then changed, and not with shorter data', () => {
    const long = seededBytes(16_384, 110);
    const short = seededBytes(16_383, 111);
    const changedLong = new Uint8Array(16_384).fill(0x41);
    const builders = [
      createdWith,
      (data: readonly [Uint8Array, Uint8Array]) => loadedWith(data, 'incremental'),
      (data: readonly [Uint8Array, Uint8Array]) => loadedWith(data, 'full'),
    ];
    const saves = builders.map(build => ({ build, saved: build([long, short]) }));
    long.set(changedLong);
    short.fill(0x42);
    for (const { build, saved } of saves) {
      const expected = build([changedLong, seededBytes(16_383, 111)]).toBytes();
      expect(comparison(saved.toBytes(), expected)).toStrictEqual([expected.byteLength, -1]);
    }
  });

  it('copies an input and stream data held in resizable memory, so that resizing or changing it afterwards changes neither the document nor a save', () => {
    const long = seededBytes(16_384, 120);
    const short = seededBytes(16_383, 121);
    const saves = (input: Uint8Array, data: Uint8Array): Array<SavedPdf> => {
      const document = loadDocument(input);
      document.set(pdfReference(FIRST_STREAM, 0), plain(data, 1));
      return [
        createdWith([data, short]),
        document.save({ mode: 'incremental', fileIdentifier: IDENTIFIER }),
        document.save({ mode: 'full', fileIdentifier: IDENTIFIER }),
      ];
    };
    const input = inResizable(source({ xref: 'classic' }));
    const data = inResizable(long);
    const saved = saves(input, data);
    for (const bytes of [input, data]) {
      const { buffer } = bytes;
      if ('resize' in buffer) {
        buffer.resize(bytes.length * 2);
      }
      bytes.fill(0x41);
    }
    const expected = saves(source({ xref: 'classic' }), long).map(save => [save.byteLength, save.toBytes()] as const);
    const actual = saved.map((save, index) => {
      const bytes = expected[index]?.[1];
      return [save.byteLength, bytes === undefined ? undefined : comparison(save.toBytes(), bytes)];
    });
    expect(actual).toStrictEqual(expected.map(([length, bytes]) => [length, [bytes.byteLength, -1]]));
  });

  it('shares stream data with the chunks that toStream reads, so that changing such a chunk changes the document', async () => {
    const document = loadDocument(source({ xref: 'classic' }));
    const reference = pdfReference(FIRST_STREAM + 5, 0);
    document.replaceStreamData(reference, seededBytes(30_000, 130), { filter: 'FlateDecode' });
    const stored = document.get(reference);
    const data = stored.kind === 'stream' ? contiguousStreamBytes(stored.data) : new Uint8Array();
    const chunks = await readAll(document.save({ mode: 'full' }).toStream());
    for (const chunk of chunks.filter(chunk => chunk.length === data.length && chunk.every((byte, index) => byte === data[index]))) {
      chunk.fill(0x41);
    }
    expect([data.length > 16_384, document.get(reference)]).toStrictEqual([true, { ...stored, data: new Uint8Array(data.length).fill(0x41) }]);
  });
});
