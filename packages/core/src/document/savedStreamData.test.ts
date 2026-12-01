import type { PdfObject } from '../object/pdfObject.ts';
import type { SavedPdf } from '../write/savedPdf.ts';
import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { createMd5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { comparison } from '../testing/byteComparison.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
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

const corpus = (): Array<readonly [string, SavedPdf]> => {
  const classic = source({ xref: 'classic' });
  const fromCreated = created();
  const editedFull = loadDocument(classic);
  edit(editedFull);
  const reloaded = loadDocument(editedFull.save({ mode: 'full' }).chunks);
  reloaded.set(pdfReference(FIRST_STREAM + 2, 0), plain(seededBytes(16_385, 90), 90));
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
    ['edited, reloaded and edited incremental', reloaded.save({ mode: 'incremental' })],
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
    // Recorded while the writers copied all stream data into their output buffers: emitting data as views changes no byte.
    expect(digests).toStrictEqual({
      'classic auto': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic edited auto': 'c47d940e83e6505a96ea92e966df09df',
      'classic edited full': '7eada17791903303979b3c1b6d0c8c73',
      'classic edited incremental': 'c47d940e83e6505a96ea92e966df09df',
      'classic full': 'be13e378ad4afe52856ce3df809c7588',
      'classic in 16,384-byte segments auto': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic in 16,384-byte segments edited auto': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 16,384-byte segments edited full': '7eada17791903303979b3c1b6d0c8c73',
      'classic in 16,384-byte segments edited incremental': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 16,384-byte segments full': 'be13e378ad4afe52856ce3df809c7588',
      'classic in 16,384-byte segments incremental': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic in 997-byte segments auto': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic in 997-byte segments edited auto': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 997-byte segments edited full': '7eada17791903303979b3c1b6d0c8c73',
      'classic in 997-byte segments edited incremental': 'c47d940e83e6505a96ea92e966df09df',
      'classic in 997-byte segments full': 'be13e378ad4afe52856ce3df809c7588',
      'classic in 997-byte segments incremental': '0ea7936c03773b41df87e5cc5af00c5c',
      'classic incremental': '0ea7936c03773b41df87e5cc5af00c5c',
      converted: '82a671567918e521fab15f619fee08ce',
      created: '46985dae0e53d9ab7591f0f18c7249d5',
      'created and reloaded auto': '46985dae0e53d9ab7591f0f18c7249d5',
      'created and reloaded edited auto': '587b7ad0e5471e24420e183b48db90d1',
      'created and reloaded edited full': 'a70638ffc09c24db4bc21093a8ed46de',
      'created and reloaded edited incremental': '587b7ad0e5471e24420e183b48db90d1',
      'created and reloaded full': '0eba255debfce15d3f53a85207a6a508',
      'created and reloaded incremental': '46985dae0e53d9ab7591f0f18c7249d5',
      'edited, reloaded and edited full': '975d6e8cc1e1d0237a20e01d30ecaf71',
      'edited, reloaded and edited incremental': 'd3772019adeb5e9f6b886cea29a12ab3',
      'hybrid auto': '2a2668df2d24d490d9fe8d32ec60ecb0',
      'hybrid edited auto': '31bdd59ec3aaf5d11d2e921f7b1ed3c2',
      'hybrid edited full': 'be909fe4e2ee8430fb156317874545e1',
      'hybrid edited incremental': '31bdd59ec3aaf5d11d2e921f7b1ed3c2',
      'hybrid full': '62de84b0360c335774054ef097e33540',
      'hybrid incremental': '2a2668df2d24d490d9fe8d32ec60ecb0',
      'stream auto': '253d789df8dd63278e540fa69cea75d0',
      'stream edited auto': '3e24582de3ee1d94b4a2bb0c2b9450c3',
      'stream edited full': 'ab7a3547769e1fbf63df51e8985d982f',
      'stream edited incremental': '3e24582de3ee1d94b4a2bb0c2b9450c3',
      'stream full': '5ef5274ef7405e027b1d99ab67e4dca3',
      'stream incremental': '253d789df8dd63278e540fa69cea75d0',
      'wrong length auto': '4ffaeb037213b3e5bc89c207e2a4c031',
      'wrong length edited auto': 'c6fc19d459641374bf4962999844a145',
      'wrong length edited full': '7eada17791903303979b3c1b6d0c8c73',
      'wrong length edited incremental': 'c6fc19d459641374bf4962999844a145',
      'wrong length full': '2fbb8fe6c93f7b04a67a052a775b94c6',
      'wrong length incremental': '4ffaeb037213b3e5bc89c207e2a4c031',
    });
  });
});

// The data the document holds for a stream, as a save reads it.
const storedData = (document: LoadedDocument, objectNumber: number): Uint8Array | undefined => {
  const value = inOperation(() => internalsOf(document)?.objects.resolve(objectNumber, 0));
  return value?.kind === 'stream' ? value.data : undefined;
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
    const data = stored.kind === 'stream' ? stored.data : new Uint8Array();
    const chunks = await readAll(document.save({ mode: 'full' }).toStream());
    for (const chunk of chunks.filter(chunk => chunk.length === data.length && chunk.every((byte, index) => byte === data[index]))) {
      chunk.fill(0x41);
    }
    expect([data.length > 16_384, document.get(reference)]).toStrictEqual([true, { ...stored, data: new Uint8Array(data.length).fill(0x41) }]);
  });
});
