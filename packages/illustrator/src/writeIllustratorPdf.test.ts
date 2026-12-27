import type { WriteIllustratorPdfOptions } from './index.ts';
import type {
  Coordinate,
  GradientStopColor,
  IllustratorDocument,
  Item,
  Layer,
  PathItem,
  Point,
  RasterPlacement,
  SpotColor,
} from './model/illustratorDocument.ts';

import {
  InvalidArgumentError,
  UnsupportedFeatureError,
  ValidationError,
  loadDocument,
  pdfDate,
  pdfDateString,
  pdfName,
  serializeObject,
} from '@pdfwright/core';
import { md5 } from '@pdfwright/core/codec';
import { compareDocuments, listOptionalContent } from '@pdfwright/core/inspect';
import { describe, expect, it } from 'vitest';

import { IllustratorValidationError } from './error/illustratorValidationError.ts';
import { writeNative } from './native/writeNative.ts';
import { endCommentsLength } from './testing/endComments.ts';
import { normalizeModel } from './testing/normalizeModel.ts';
import { rawZstandardFrame } from './testing/rawZstandardFrame.ts';
import { readIllustratorContainer, readIllustratorPdf } from './testing/readIllustratorPdf.ts';
import { writeIllustratorPdfExample } from './testing/writeIllustratorPdfExample.ts';

import { saveIllustratorPdf, writeIllustratorPdf } from './index.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
const dieSquare: PathItem = {
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [0, 0],
        segments: [
          { kind: 'line', to: [10, 0] },
          { kind: 'line', to: [10, 10] },
          { kind: 'line', to: [0, 10] },
        ],
      },
    ],
  },
  stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0 },
};
const model: IllustratorDocument = {
  artboards: [{ width: 100, height: 70 }],
  layers: [
    {
      name: 'Die',
      items: [dieSquare],
    },
  ],
  lastModified: date,
};

// The square stroked `width` wide, a raster of one pixel, and a document of some items.
const stroked = (width: Coordinate): Item => ({ ...dieSquare, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width } });
const rastered = (placement: RasterPlacement): Item => ({
  kind: 'raster',
  width: 1,
  height: 1,
  color: { space: 'cmyk', samples: new Uint8Array(4) },
  ...placement,
});
const holding = (...items: ReadonlyArray<Item>): IllustratorDocument => ({ ...model, layers: [{ name: 'Art', items }] });

// The MD5 of every byte the writer gave for each single-artboard document below, recorded so that a change to the writer's output shows here.
const hex = (bytes: Uint8Array): string => [...md5(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
const pinned: IllustratorDocument = {
  ...model,
  artboards: [{ width: 100.5, height: 70 / 3 + 50, name: 'Board' }],
  bleed: { top: 1, right: 2, bottom: 3, left: 4 },
};
let printable = '';
for (let code = 0x20; code <= 0x7e; code++) {
  printable += String.fromCodePoint(code);
}
const printableTitled: IllustratorDocument = { ...pinned, title: printable };

describe('single-artboard output', () => {
  it.each([
    { name: 'the example document', bytes: () => writeIllustratorPdfExample(), digest: 'c8607f37cff19fbc415dcc2b08572bd3' },
    { name: 'a named artboard with bleed sides', bytes: () => writeIllustratorPdf(pinned), digest: 'eca5dac4a0055dc49b1c6a3d82afd092' },
    {
      name: 'a named artboard with bleed sides from the top-left origin',
      bytes: () => writeIllustratorPdf(pinned, { nativeOrigin: 'artboard-top-left' }),
      digest: '45c82f206ab4ea03592c6e60250b0c96',
    },
    { name: 'the native copy of a named artboard with bleed sides', bytes: () => writeNative(pinned).bytes, digest: '0fe6903fcc9a1fa70b8084660aef2299' },
    {
      name: 'the native copy of a named artboard with bleed sides from the top-left origin',
      bytes: () => writeNative(pinned, { nativeOrigin: 'artboard-top-left' }).bytes,
      digest: '52e259270b431b5e2bc1276337b23e83',
    },
    { name: 'a title of every printable ASCII character', bytes: () => writeIllustratorPdf(printableTitled), digest: '384ad8a3a63116b5231739bd5b2d8584' },
    {
      name: 'a title of every printable ASCII character from the top-left origin',
      bytes: () => writeIllustratorPdf(printableTitled, { nativeOrigin: 'artboard-top-left' }),
      digest: '25313c51180374a8a044d1a17ae19585',
    },
    {
      name: 'the native copy of a title of every printable ASCII character',
      bytes: () => writeNative(printableTitled).bytes,
      digest: '2e81028068ef733ce26a91ac8d28582a',
    },
  ])('is the same for $name', ({ bytes, digest }) => {
    expect(hex(bytes())).toBe(digest);
  });
});

describe('illustrator PDF writer', () => {
  it('saves the bytes it writes as a stream of the saved chunks', async () => {
    const options: WriteIllustratorPdfOptions = { nativeOrigin: 'artboard-top-left', fractionDigits: 3 };
    const saved = saveIllustratorPdf(model, options);
    const chunks: Array<Uint8Array> = [];
    for await (const chunk of saved.toStream()) {
      chunks.push(chunk);
    }
    expect(chunks).toStrictEqual([...saved.chunks]);
    expect(chunks.length).toBeGreaterThan(5);
    expect(saved.toBytes()).toStrictEqual(writeIllustratorPdf(model, options));
  });

  it('reads back a raster that tints a process swatch, and paints it on the page in the Separation of its plate', () => {
    const document: IllustratorDocument = {
      ...model,
      layers: [
        {
          name: 'Plate',
          items: [
            {
              kind: 'raster',
              width: 3,
              height: 1,
              bounds: { x: 10, y: 20, width: 30, height: 10 },
              color: { space: 'process', swatch: { name: 'C=0 M=0 Y=0 K=100', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(0, 41, 255) },
              alpha: Uint8Array.of(7, 255, 0),
            },
          ],
        },
      ],
    };
    const bytes = writeIllustratorPdf(document);
    const read = readIllustratorPdf(bytes);
    expect(read.document).toStrictEqual(normalizeModel(document));
    expect(read.skipped).toStrictEqual([]);
    const loaded = loadDocument(bytes);
    const objects = loaded.page(0).resources().get(pdfName('XObject').bytes);
    const [reference] = objects?.kind === 'dictionary' ? Array.from(objects.entries.entries(), ([, value]) => value) : [];
    const image = reference?.kind === 'reference' ? loaded.get(reference) : undefined;
    if (reference?.kind !== 'reference' || image?.kind !== 'stream') {
      throw new Error('the page has no image');
    }
    const space = image.dictionary.get(pdfName('ColorSpace').bytes);
    expect(space === undefined ? undefined : new TextDecoder().decode(serializeObject(space, { fractionDigits: 5 }))).toBe(
      '[/Separation /Black /DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>>]',
    );
    expect(loaded.decodeStream(reference).data).toStrictEqual(Uint8Array.of(0, 41, 255));
  });

  it('retains Japanese layer names in the native copy and wraps every visible layer in order', () => {
    const names = ['背景', '写真', '文字', '文字', '下書き', 'ガイド'];
    const items = model.layers.flatMap(layer => layer.items);
    const layers: Array<Layer> = names.map((name, index) => ({
      name,
      items: index === 5 ? [] : items,
      ...(index === 1 ? { opacity: 0.6 } : null),
      ...(index === 4 ? { visible: false } : null),
    }));
    const artwork: IllustratorDocument = { ...model, layers };
    const bytes = writeIllustratorPdf(artwork);
    const native = readIllustratorPdf(bytes).document;
    expect(native).toStrictEqual(normalizeModel(artwork));
    expect(native.layers.map(layer => layer.name)).toStrictEqual(names);

    const document = loadDocument(bytes);
    const contentProperties = document.catalog().get(pdfName('OCProperties').bytes);
    const refs = contentProperties?.kind === 'dictionary' ? contentProperties.entries.get(pdfName('OCGs').bytes) : undefined;
    if (refs?.kind !== 'array') {
      throw new Error('the PDF has no optional content group list');
    }
    const defaults = contentProperties?.kind === 'dictionary' ? contentProperties.entries.get(pdfName('D').bytes) : undefined;
    const configurationName = defaults?.kind === 'dictionary' ? defaults.entries.get(pdfName('Name').bytes) : undefined;
    expect(configurationName?.kind === 'string' ? new TextDecoder('latin1').decode(configurationName.bytes) : configurationName).toBe('Default');
    const decoder = new TextDecoder('utf-16be', { fatal: true });
    expect(
      refs.items.map(reference => {
        const group = reference.kind === 'reference' ? document.get(reference) : undefined;
        const name = group?.kind === 'dictionary' ? group.entries.get(pdfName('Name').bytes) : undefined;
        if (name?.kind !== 'string') {
          throw new Error('an optional content group has no name');
        }
        expect(name.bytes.subarray(0, 2)).toStrictEqual(Uint8Array.of(0xfe, 0xff));
        return decoder.decode(name.bytes);
      }),
    ).toStrictEqual(['背景', '写真', '文字', '文字', 'ガイド']);
    // The Layers panel lists the topmost layer first, so the presented order is the reverse of the paint order the groups are created in.
    expect(listOptionalContent(document).order).toStrictEqual(refs.items.toReversed().map(reference => ({ kind: 'group', reference, children: [] })));

    const page = document.page(0);
    const properties = page.resources().get(pdfName('Properties').bytes);
    expect(properties?.kind === 'dictionary' ? Array.from(properties.entries.entries(), ([, value]) => value) : properties).toStrictEqual(refs.items);
    const pageObject = document.get(page.reference);
    const contents = pageObject.kind === 'dictionary' ? pageObject.entries.get(pdfName('Contents').bytes) : undefined;
    if (contents?.kind !== 'reference') {
      throw new Error('the page has no content stream');
    }
    const operators = new TextDecoder().decode(document.decodeStream(contents).data).split('\n');
    expect(operators.filter(line => /(?: BDC| gs| Do|^S|^EMC)$/u.test(line))).toStrictEqual([
      '/OC /MC0 BDC',
      '/GS1 gs',
      'S',
      'EMC',
      '/OC /MC1 BDC',
      '/GS2 gs',
      '/Fm1 Do',
      'EMC',
      '/OC /MC2 BDC',
      '/GS1 gs',
      'S',
      'EMC',
      '/OC /MC3 BDC',
      '/GS1 gs',
      'S',
      'EMC',
      '/OC /MC4 BDC',
      'EMC',
    ]);
  });

  it('writes a deterministic one-page PDF with page-piece data', () => {
    const bytes = writeIllustratorPdf(model);
    const loaded = loadDocument(bytes);
    expect(new TextDecoder().decode(bytes.slice(0, 8))).toBe('%PDF-1.7');
    expect(loaded.pageCount).toBe(1);
    expect(loaded.page(0).pieceInfo()).toBeDefined();
    expect(writeIllustratorPdf(model)).toStrictEqual(bytes);
  });

  it('writes identical page and application date bytes for three offsets', () => {
    const dates = [
      pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' }),
      pdfDate({ year: 2026, month: 9, day: 28, hour: 21, minute: 34, second: 56, offset: { sign: '+', hours: 9, minutes: 0 } }),
      pdfDate({ year: 2026, month: 9, day: 28, hour: 7, minute: 4, second: 56, offset: { sign: '-', hours: 5, minutes: 30 } }),
    ];
    for (const lastModified of dates) {
      const facts = readIllustratorContainer(writeIllustratorPdf({ ...model, lastModified }));
      const expected = new TextEncoder().encode(pdfDateString(lastModified));
      expect(facts.pageDate).toStrictEqual(expected);
      expect(facts.applicationDate).toStrictEqual(expected);
    }
  });

  // With no visible art the ArtBox is the artboard, so at any precision it is written as the TrimBox is: here the trim edges 0.7 and 10.8 are written as 1 and 11.
  it('writes the ArtBox of an artboard with no art as its TrimBox', () => {
    const empty: IllustratorDocument = { ...model, artboards: [{ width: 10.1, height: 10 }], bleed: { top: 0, right: 1, bottom: 0, left: 0.7 }, layers: [] };
    const boxes = loadDocument(writeIllustratorPdf(empty, { fractionDigits: 0 }))
      .page(0)
      .boxes();
    expect({ trim: boxes.TrimBox.rect, art: boxes.ArtBox.rect }).toStrictEqual({ trim: [1, 0, 11, 10], art: [1, 0, 11, 10] });
  });

  it.each([
    { name: 'a locked empty layer', layer: { name: 'Die', locked: true, items: [] } },
    { name: 'a locked hidden empty layer', layer: { name: 'Die', locked: true, visible: false, items: [] } },
  ] as const satisfies Array<{ name: string; layer: Layer }>)('writes $name that reads back locked', ({ layer }) => {
    const locked: IllustratorDocument = { ...model, layers: [layer] };
    expect(readIllustratorPdf(writeIllustratorPdf(locked)).document).toStrictEqual(normalizeModel(locked));
  });

  it('normalizes the header of a frame from a caller encoder', () => {
    // A single-segment frame with a four-byte content size, which the writer must rewrite to the no-size, explicit-window header.
    const received: Array<Uint8Array> = [];
    const zstandard = (data: Uint8Array): Uint8Array => {
      received.push(data);
      return rawZstandardFrame(data, 0xa0);
    };
    const read = readIllustratorPdf(writeIllustratorPdf(model, { compression: { zstandard } }));
    expect(received).toStrictEqual([read.native]);
    expect(read.compression).toStrictEqual({ kind: 'zstandard', frameHeaderDescriptor: 0, windowDescriptor: 0x58 });
    expect(read.document).toStrictEqual(normalizeModel(model));
  });

  it('refuses a compression object whose zstandard entry is not a function', () => {
    const options: WriteIllustratorPdfOptions = {};
    Object.defineProperty(options, 'compression', { value: { zstandard: 'x' } });
    expect(() => writeIllustratorPdf(model, options)).toThrow(ValidationError);
  });

  // Every value but the first holds the bytes of a frame the writer would accept as a Uint8Array.
  it.each([
    { case: 'undefined', result: () => undefined },
    { case: 'a plain array of frame bytes', result: (data: Uint8Array) => [...rawZstandardFrame(data, 0xa0)] },
    { case: 'an ArrayBuffer of frame bytes', result: (data: Uint8Array) => rawZstandardFrame(data, 0xa0).slice().buffer },
    { case: 'a Uint8ClampedArray of frame bytes', result: (data: Uint8Array) => new Uint8ClampedArray(rawZstandardFrame(data, 0xa0)) },
    { case: 'a promise of a frame', result: (data: Uint8Array) => Promise.resolve(rawZstandardFrame(data, 0xa0)) },
  ])('refuses a caller encoder that returns $case', ({ result }) => {
    const options: WriteIllustratorPdfOptions = {};
    Object.defineProperty(options, 'compression', { value: { zstandard: result } });
    expect(() => writeIllustratorPdf(model, options)).toThrow(InvalidArgumentError);
    expect(() => writeIllustratorPdf(model, options)).toThrow(/must return a Uint8Array/u);
  });

  it('writes the creator option as the native Creator comment', () => {
    expect(readIllustratorPdf(writeIllustratorPdf(model, { creator: 'Die tool 1.0' })).header.get('%%Creator')).toBe('Die tool 1.0');
  });

  it('runs the production-style page example', () => {
    const bytes = writeIllustratorPdfExample();
    const pdf = new TextDecoder('latin1').decode(bytes);
    expect(loadDocument(bytes).pageCount).toBe(1);
    expect(pdf).toContain('/Separation /Cut');
    expect(pdf).toContain('/Separation /White');
    expect(pdf).toContain('/Separation /Gloss');
    expect([pdf.includes('/ImageMask true'), [...pdf.matchAll(/\/ColorSpace\[\/Separation \/(?:White|Gloss)/gu)].length]).toStrictEqual([false, 2]);
  });

  it('scans model colors once across the native and visible page writers', () => {
    let reads = 0;
    const process = {
      kind: 'process' as const,
      get cmyk(): readonly [number, number, number, number] {
        reads++;
        return [0, 0, 0, 1];
      },
    };
    const counted: IllustratorDocument = {
      ...model,
      layers: [
        {
          name: 'Ink',
          items: [{ kind: 'path', geometry: { subpaths: [{ start: [0, 0], segments: [{ kind: 'line', to: [10, 0] }] }] }, fill: { paint: process } }],
        },
      ],
    };
    writeIllustratorPdf(counted);
    expect(reads).toBe(4);
  });
});

const declarations = (options: WriteIllustratorPdfOptions = {}): ReadonlyArray<string> => {
  const read = readIllustratorPdf(writeIllustratorPdf(model, options));
  const native = new TextDecoder().decode(read.native);
  const artboard = /%_(\S+ \S+) \/RealPointRelToROrigin\r%_ \(PositionPoint1\) ,\r%_(\S+ \S+) \/RealPointRelToROrigin\r%_ \(PositionPoint2\) ,\r/u.exec(native);
  const ruler = /%_(\S+ \S+) \/RealPoint\r%_ \(RulerOrigin\) ,\r/u.exec(native);
  const firstMove = /\r(\S+ \S+) m\r/u.exec(native);
  return [
    read.header.get('%AI3_Cropmarks') ?? '',
    read.header.get('%%PageOrigin') ?? '',
    artboard?.[1] ?? '',
    artboard?.[2] ?? '',
    ruler?.[1] ?? '',
    firstMove?.[1] ?? '',
  ];
};

describe('native coordinate origin', () => {
  it('keeps the artboard-bottom-left declarations by default', () => {
    const expected = ['0 0 100 70', '0 70', '0 70', '100 0', '8141 8156', '0 0'];
    expect(declarations()).toStrictEqual(expected);
    expect(declarations({ nativeOrigin: 'artboard-bottom-left' })).toStrictEqual(expected);
    expect(writeIllustratorPdf(model, { nativeOrigin: 'artboard-bottom-left' })).toStrictEqual(writeIllustratorPdf(model));
  });

  it('writes the artboard-top-left header, artboard and artwork declarations', () => {
    // Cropmarks 0 −H W 0, PageOrigin 0 0, PositionPoint1 (0, 0), PositionPoint2 (W, −H), RulerOrigin (8191.5 − W/2, 8191.5 + H/2), and artwork moved down by H.
    expect(declarations({ nativeOrigin: 'artboard-top-left' })).toStrictEqual(['0 -70 100 0', '0 0', '0 0', '100 -70', '8141.5 8226.5', '0 -70']);
  });

  it('leaves the visible page unchanged and stays deterministic', () => {
    const bottomLeft = writeIllustratorPdf(model);
    const topLeft = writeIllustratorPdf(model, { nativeOrigin: 'artboard-top-left' });
    expect(writeIllustratorPdf(model, { nativeOrigin: 'artboard-top-left' })).toStrictEqual(topLeft);
    const comparison = compareDocuments(loadDocument(bottomLeft), loadDocument(topLeft));
    expect(comparison.differences.length).toBeGreaterThan(0);
    expect(comparison.differences.filter(difference => difference.kind !== 'piece-info')).toStrictEqual([]);
  });

  it('refuses an unknown native origin', () => {
    const options: WriteIllustratorPdfOptions = {};
    Object.defineProperty(options, 'nativeOrigin', { value: 'top-left' });
    expect(() => writeIllustratorPdf(model, options)).toThrow(ValidationError);
  });
});

const spotModel: IllustratorDocument = {
  ...model,
  layers: model.layers.map(layer => ({
    ...layer,
    items: layer.items.map(item =>
      item.kind === 'path'
        ? { ...item, stroke: { paint: { kind: 'spot', spot: { name: 'Cut', alternate: { space: 'cmyk', components: [0.843267, 0, 0, 0] } } }, width: 0 } }
        : item,
    ),
  })),
};

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

describe('title', () => {
  it.each([
    { script: 'Latin', title: 'Café crème' },
    { script: 'Greek', title: 'Ωμέγα' },
    { script: 'Cyrillic', title: 'Привет' },
    { script: 'Arabic', title: 'مرحبا' },
    { script: 'Hebrew', title: 'שלום' },
    { script: 'Devanagari', title: 'नमस्ते' },
    { script: 'Han and kana', title: '型抜き（表面）' },
    { script: 'Hangul', title: '안녕하세요' },
    { script: 'characters outside the Basic Multilingual Plane', title: '𠮷 😀 𝄞' },
    { script: 'a decomposed letter', title: 'e\u0301' },
    { script: 'a leading byte order mark', title: '\uFEFFA' },
    { script: 'a leading byte order mark and escaped delimiters', title: '\uFEFF(表)\\' },
  ])('reads back a title in $script as written', ({ title }) => {
    expect(readIllustratorPdf(writeIllustratorPdf({ ...model, title })).document.title).toBe(title);
  });

  it('copies the header with the title as UTF-8 into AIMetaData, measured in bytes', () => {
    const facts = readIllustratorContainer(writeIllustratorPdf({ ...model, title: 'Ωμέγα 😀' }));
    const encoder = new TextEncoder();
    // The title is 15 bytes of UTF-8 in 7 code points and 8 UTF-16 code units.
    const utf8 = [0xce, 0xa9, 0xce, 0xbc, 0xce, 0xad, 0xce, 0xb3, 0xce, 0xb1, 0x20, 0xf0, 0x9f, 0x98, 0x80];
    const line = Uint8Array.from([...encoder.encode('\r%%Title: ('), ...utf8, ...encoder.encode(')\r')]);
    const length = endCommentsLength(facts.native);
    expect(facts.metaData()).toStrictEqual(facts.native.slice(0, length));
    expect(latin1(facts.native.slice(length - 14, length))).toBe('%%EndComments\r');
    const metaData = facts.metaData() ?? new Uint8Array();
    const at = metaData.findIndex((_byte, index) => line.every((value, offset) => metaData[index + offset] === value));
    expect(metaData.slice(at, at + line.length)).toStrictEqual(line);
  });
});

describe('document information and page precision', () => {
  it('keeps the requested page precision when document information is supplied', () => {
    const empty: IllustratorDocument = { ...model, artboards: [{ width: 10.125, height: 20.625 }], layers: [] };
    const boxes = loadDocument(writeIllustratorPdf(empty, { info: { title: 'Small sheet' }, fractionDigits: 1 }))
      .page(0)
      .boxes();
    expect([boxes.MediaBox.rect, boxes.TrimBox.rect, boxes.ArtBox.rect]).toStrictEqual([
      [0, 0, 10.1, 20.6],
      [0, 0, 10.1, 20.6],
      [0, 0, 10.1, 20.6],
    ]);
  });

  it('writes no Info dictionary and no XMP packet unless asked', () => {
    const pdf = latin1(writeIllustratorPdf(model));
    expect(pdf).not.toContain('/Info');
    expect(pdf).not.toContain('/Metadata');
  });

  it('writes Info with the model date as ModDate by default, and an agreeing XMP packet', () => {
    const pdf = latin1(writeIllustratorPdf(model, { info: { title: 'Die sheet' } }));
    expect(pdf).toMatch(/\/Title ?\(Die sheet\)/u);
    expect(pdf).toContain(`/ModDate(${pdfDateString(date)})`);
    expect(pdf).toContain('<xmp:ModifyDate>2026-09-28T12:34:56Z</xmp:ModifyDate>');
    expect(pdf).toContain('<dc:title>');
  });

  it.each([undefined, 'illustrator-17'] as const)('writes a supplied XMP packet as given and no Info under compatibility %s', compatibility => {
    const packet = new TextEncoder().encode(
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>',
    );
    const pdf = writeIllustratorPdf(model, { metadata: { packet }, ...(compatibility === undefined ? null : { compatibility }) });
    const loaded = loadDocument(pdf);
    const reference = loaded.catalog().get(pdfName('Metadata').bytes);
    const stream = reference?.kind === 'reference' ? loaded.get(reference) : undefined;
    expect([stream?.kind === 'stream' ? stream.data : undefined, latin1(pdf).includes('/Info')]).toStrictEqual([packet, false]);
    expect(readIllustratorPdf(pdf).document).toStrictEqual(readIllustratorPdf(writeIllustratorPdf(model)).document);
  });

  it('refuses a supplied XMP packet beside info', () => {
    expect(() => writeIllustratorPdf(model, { metadata: { packet: new Uint8Array(1) }, info: { title: 'Die sheet' } })).toThrow(InvalidArgumentError);
  });

  it('writes a caller-supplied modificationDate as ModDate and the XMP modify date', () => {
    const later = pdfDate({ year: 2026, month: 9, day: 29, hour: 1, minute: 2, second: 3, offset: 'Z' });
    const dated = latin1(writeIllustratorPdf(model, { info: { title: 'Die sheet', modificationDate: later } }));
    expect(dated).toContain(`/ModDate(${pdfDateString(later)})`);
    expect(dated).toContain('<xmp:ModifyDate>2026-09-29T01:02:03Z</xmp:ModifyDate>');
  });

  it('keeps spot alternate components at the requested precision', () => {
    expect(latin1(writeIllustratorPdf(spotModel))).toMatch(/\[0\.84327 0 0 0\]/u);
    expect(latin1(writeIllustratorPdf(spotModel, { fractionDigits: 6 }))).toMatch(/\[0\.843267 0 0 0\]/u);
    expect(writeIllustratorPdf(spotModel, { fractionDigits: 6 })).toStrictEqual(writeIllustratorPdf(spotModel, { fractionDigits: 6 }));
  });

  it.each([
    { fractionDigits: 0, alternate: '[1 0 0 0]' },
    { fractionDigits: 10, alternate: '[0.843267 0 0 0]' },
  ])('accepts fractionDigits $fractionDigits at either end of its range', ({ fractionDigits, alternate }) => {
    expect(latin1(writeIllustratorPdf(spotModel, { fractionDigits }))).toContain(alternate);
  });

  // ISO 32000-1:2008, 8.4.3.2: a width of 0 is the thinnest line of the device; a half rounds to even, so 0.5 is written as 0 without fractional digits.
  it.each([
    { case: 'a stroke of 0.5 pt at 0 digits', item: stroked(0.5), fractionDigits: 0, kept: stroked(0.51) },
    { case: 'a stroke of 1/20 pt at 1 digit', item: stroked({ numerator: 1n, denominator: 20n }), fractionDigits: 1, kept: stroked(0.051) },
    { case: 'a stroke of 0.000005 pt at the default digits', item: stroked(0.000005), fractionDigits: undefined, kept: stroked(0) },
    {
      case: 'a raster 0.5 pt wide at 0 digits',
      item: rastered({ bounds: { x: 1, y: 1, width: 0.5, height: 5 } }),
      fractionDigits: 0,
      kept: rastered({ bounds: { x: 1, y: 1, width: 0.51, height: 5 } }),
    },
    {
      case: 'a raster 0.05 pt high at 1 digit',
      item: rastered({ bounds: { x: 1, y: 1, width: 5, height: 0.05 } }),
      fractionDigits: 1,
      kept: rastered({ bounds: { x: 1, y: 1, width: 5, height: 0.06 } }),
    },
    {
      // Written 1 1 1 1, which maps the unit square to a line.
      case: 'a raster matrix written without area at 0 digits',
      item: rastered({ matrix: [1.4, 1.2, 0.9, 1.3, 1, 1] }),
      fractionDigits: 0,
      kept: rastered({ matrix: [1.4, 1.2, 0.9, 1.6, 1, 1] }),
    },
  ])('refuses $case, in a group too, which the native copy alone keeps', ({ item, fractionDigits, kept }) => {
    const options = fractionDigits === undefined ? {} : { fractionDigits };
    for (const document of [holding(item), holding({ kind: 'group', items: [item] })]) {
      expect(() => writeIllustratorPdf(document, options)).toThrow(IllustratorValidationError);
      expect(() => writeIllustratorPdf(document, options)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
      expect(() => writeNative(document)).not.toThrow();
    }
    expect(() => writeIllustratorPdf(holding(kept), options)).not.toThrow();
  });

  it.each([-1, 11, 2.5, Number.NaN])('refuses fractionDigits %s', fractionDigits => {
    expect(() => writeIllustratorPdf(model, { fractionDigits })).toThrow(InvalidArgumentError);
  });
});

describe('layers that do not print', () => {
  const [die] = model.layers;
  const cut: Layer = { name: 'Cut', items: die?.items ?? [] };
  const withLayers = (...layers: ReadonlyArray<Layer>): IllustratorDocument => ({ ...model, layers });
  const compatibilities = [{}, { compatibility: 'illustrator-17' }] as const;

  it.each([
    { case: 'a shown layer that does not print', document: withLayers({ name: 'Die', printable: false, items: die?.items ?? [] }) },
    { case: 'the second of two layers', document: withLayers(cut, { name: 'Die', printable: false, items: die?.items ?? [] }) },
    { case: 'a layer with no items', document: withLayers(cut, { name: 'Empty', printable: false, items: [] }) },
  ])('refuses $case under each compatibility', ({ document }) => {
    for (const options of compatibilities) {
      expect(() => saveIllustratorPdf(document, options)).toThrow(UnsupportedFeatureError);
      expect(() => saveIllustratorPdf(document, options)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-layer-print' }));
    }
  });

  it.each([
    { case: 'a hidden layer that does not print', marked: withLayers(cut, { name: 'Hidden', visible: false, printable: false, items: [] }) },
    { case: 'layers marked as printing', marked: withLayers({ ...cut, printable: true }, { name: 'Hidden', visible: false, printable: true, items: [] }) },
  ])('writes $case as it writes them with no printing field', ({ marked }) => {
    const plain = withLayers(cut, { name: 'Hidden', visible: false, items: [] });
    for (const options of compatibilities) {
      expect(writeIllustratorPdf(marked, options)).toStrictEqual(writeIllustratorPdf(plain, options));
    }
  });
});

const square = {
  start: [10, 10],
  segments: [
    { kind: 'line', to: [40, 10] },
    { kind: 'line', to: [40, 40] },
    { kind: 'line', to: [10, 40] },
  ],
} as const;
const cyan: GradientStopColor = { kind: 'process', cmyk: [1, 0, 0, 0] };
const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.2, 0.6, 0.1] } };
// The first page's one shading as it is written.
const shadingText = (bytes: Uint8Array): string => {
  const loaded = loadDocument(bytes);
  const shadings = loaded.page(0).resources().get(pdfName('Shading').bytes);
  const shading = shadings?.kind === 'dictionary' ? shadings.entries.get(pdfName('Sh1').bytes) : undefined;
  return shading?.kind === 'reference' ? new TextDecoder().decode(serializeObject(loaded.get(shading), { fractionDigits: 10 })) : '';
};
const gradientItem = (start: Point, end: Point, from: GradientStopColor, to: GradientStopColor): PathItem => ({
  kind: 'path',
  geometry: { subpaths: [square] },
  fill: {
    paint: {
      kind: 'gradient',
      gradient: {
        shape: { kind: 'linear', start, end },
        stops: [
          { offset: 0, color: from },
          { offset: 1, color: to },
        ],
      },
    },
  },
});
const shaded = gradientItem([10, 20], [40, 20], cyan, { kind: 'process', cmyk: [0, 0, 0, 1] });
const withLayers = (...layers: ReadonlyArray<Layer>): IllustratorDocument => ({ ...model, layers });
const compatibilities = [{}, { compatibility: 'illustrator-17' }] as const;

describe('gradient fills', () => {
  it.each([
    { case: 'at the top of a layer', document: withLayers({ name: 'Art', items: [shaded] }) },
    { case: 'in a group', document: withLayers({ name: 'Art', items: [{ kind: 'group', items: [shaded] }] }) },
    { case: 'in a clipping group', document: withLayers({ name: 'Art', items: [{ kind: 'clipGroup', clip: { subpaths: [square] }, items: [shaded] }] }) },
    { case: 'on a hidden layer', document: withLayers({ name: 'Art', items: [] }, { name: 'Hidden', visible: false, items: [shaded] }) },
  ])('writes a gradient fill $case under each compatibility, which the native copy reads back', ({ document }) => {
    for (const options of compatibilities) {
      expect(readIllustratorPdf(writeIllustratorPdf(document, options)).document).toStrictEqual(normalizeModel(document));
    }
  });

  it.each<{ case: string; colors: readonly [GradientStopColor, GradientStopColor] }>([
    { case: 'a process colour to a spot', colors: [cyan, { kind: 'spot', spot: gold }] },
    {
      case: 'one spot to another',
      colors: [
        { kind: 'spot', spot: gold },
        { kind: 'spot', spot: { ...gold, name: 'Silver' } },
      ],
    },
  ])('refuses a gradient from $case, on a hidden layer too', ({ colors }) => {
    for (const visible of [true, false]) {
      const write = (): Uint8Array => writeIllustratorPdf(withLayers({ name: 'Art', visible, items: [gradientItem([10, 20], [40, 20], ...colors)] }));
      expect(write).toThrow(UnsupportedFeatureError);
      expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-gradient' }));
    }
  });

  // The native copy holds ten digits, and a tint counted down from full ink, so a colour beside the page's rounding boundary could fall on its other side when it is read back.
  it.each<{ from: GradientStopColor; fractionDigits: number }>([
    { from: { kind: 'spot', spot: gold, tint: 0.05 }, fractionDigits: 1 },
    { from: { kind: 'spot', spot: gold, tint: 0.94999999995 }, fractionDigits: 1 },
    { from: { kind: 'process', cmyk: [0, 0, 0, 0.50000000001] }, fractionDigits: 0 },
  ])('draws a gradient read back from its native copy in the colours it drew before: $from at $fractionDigits digits', ({ from, fractionDigits }) => {
    const to: GradientStopColor = from.kind === 'spot' ? { ...from, tint: 1 } : cyan;
    const options = { fractionDigits, compatibility: 'illustrator-17' } as const;
    const first = writeIllustratorPdf(holding(gradientItem([10, 0], [40, 0], from, to)), options);
    expect(shadingText(first)).toMatch(/^<<\/ShadingType 2/u);
    expect(shadingText(writeIllustratorPdf(readIllustratorPdf(first).document, options))).toBe(shadingText(first));
  });

  it('draws a slanted ramp between the ends it gives, where rounding moves it least', () => {
    const written = writeIllustratorPdf(holding(gradientItem([20, 30], [24, 30.4], cyan, { kind: 'process', cmyk: [0, 0, 0, 1] })), { fractionDigits: 0 });
    expect(shadingText(written)).toContain('/Coords[20 30 24 30]');
  });

  it('judges the area of a path by the points the page writes, not by the curve between those given', () => {
    const [start, control1, control2, to] = [
      [10, 10],
      [20, 10.6],
      [80, 10.6],
      [90, 10],
    ] as const;
    const arched: Item = { ...shaded, geometry: { subpaths: [{ start, segments: [{ kind: 'curve', control1, control2, to }] }] } };
    expect(() => writeIllustratorPdf(holding(arched), { fractionDigits: 0 })).not.toThrow();
  });

  it('refuses a path without area at fractionDigits, which would clip the gradient away', () => {
    const thin: Item = {
      ...shaded,
      geometry: {
        subpaths: [
          {
            start: [10, 10.1],
            segments: [
              { kind: 'line', to: [40, 10.1] },
              { kind: 'line', to: [40, 10.4] },
              { kind: 'line', to: [10, 10.4] },
            ],
          },
        ],
      },
    };
    expect(() => writeIllustratorPdf(holding(thin), { fractionDigits: 0 })).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    expect(() => writeIllustratorPdf(holding(thin), { fractionDigits: 1 })).not.toThrow();
  });

  it('refuses a ramp whose ends are one point at fractionDigits', () => {
    const document = holding(gradientItem([10.1, 20], [10.4, 20], cyan, cyan));
    expect(() => writeIllustratorPdf(document, { fractionDigits: 0 })).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    expect(() => writeIllustratorPdf(document, { fractionDigits: 1 })).not.toThrow();
  });
});
