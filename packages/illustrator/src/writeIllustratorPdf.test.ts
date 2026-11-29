import type { WriteIllustratorPdfOptions } from './index.ts';
import type { IllustratorDocument, Layer } from './model/illustratorDocument.ts';

import { InvalidArgumentError, ValidationError, compareDocuments, loadDocument, pdfDate, pdfDateString } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { normalizeModel } from './testing/normalizeModel.ts';
import { rawZstandardFrame } from './testing/rawZstandardFrame.ts';
import { readIllustratorContainer, readIllustratorPdf } from './testing/readIllustratorPdf.ts';
import { writeIllustratorPdfExample } from './testing/writeIllustratorPdfExample.ts';

import { writeIllustratorPdf } from './index.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
const model: IllustratorDocument = {
  artboard: { width: 100, height: 70 },
  layers: [
    {
      name: 'Die',
      items: [
        {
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
        },
      ],
    },
  ],
  lastModified: date,
};

describe('illustrator PDF writer', () => {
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
    const empty: IllustratorDocument = { ...model, artboard: { width: 10.1, height: 10, bleed: { top: 0, right: 1, bottom: 0, left: 0.7 } }, layers: [] };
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
    expect([read.frameHeaderDescriptor, read.windowDescriptor]).toStrictEqual([0, 0x58]);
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
    expect(pdf).toContain('/Separation /Primer');
    expect([pdf.includes('/ImageMask true'), [...pdf.matchAll(/\/ColorSpace\[\/Separation \/(?:White|Primer)/gu)].length]).toStrictEqual([false, 2]);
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
      item.kind === 'path' ? { ...item, stroke: { paint: { kind: 'spot', spot: { name: 'Cut', alternate: [0.960571, 0, 0, 0] } }, width: 0 } } : item,
    ),
  })),
};

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

describe('document information and page precision', () => {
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

  it('writes a caller-supplied modificationDate as ModDate and the XMP modify date', () => {
    const later = pdfDate({ year: 2026, month: 9, day: 29, hour: 1, minute: 2, second: 3, offset: 'Z' });
    const dated = latin1(writeIllustratorPdf(model, { info: { title: 'Die sheet', modificationDate: later } }));
    expect(dated).toContain(`/ModDate(${pdfDateString(later)})`);
    expect(dated).toContain('<xmp:ModifyDate>2026-09-29T01:02:03Z</xmp:ModifyDate>');
  });

  it('keeps spot alternate components at the requested precision', () => {
    expect(latin1(writeIllustratorPdf(spotModel))).toMatch(/\[0\.96057 0 0 0\]/u);
    expect(latin1(writeIllustratorPdf(spotModel, { fractionDigits: 6 }))).toMatch(/\[0\.960571 0 0 0\]/u);
    expect(writeIllustratorPdf(spotModel, { fractionDigits: 6 })).toStrictEqual(writeIllustratorPdf(spotModel, { fractionDigits: 6 }));
  });

  it.each([
    { fractionDigits: 0, alternate: '[1 0 0 0]' },
    { fractionDigits: 10, alternate: '[0.960571 0 0 0]' },
  ])('accepts fractionDigits $fractionDigits at either end of its range', ({ fractionDigits, alternate }) => {
    expect(latin1(writeIllustratorPdf(spotModel, { fractionDigits }))).toContain(alternate);
  });

  it.each([-1, 11, 2.5, Number.NaN])('refuses fractionDigits %s', fractionDigits => {
    expect(() => writeIllustratorPdf(model, { fractionDigits })).toThrow(InvalidArgumentError);
  });
});
