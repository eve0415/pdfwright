import type { DocumentColors } from '../model/documentColors.ts';
import type { IllustratorDocument, Paint, PathItem, RasterItem, RasterSamples, SpotColor } from '../model/illustratorDocument.ts';
import type { ImagePlane } from '@pdfwright/core';

import { InvalidArgumentError, ValidationError, createImagePlaneEncoder, mm, pdfDate } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { documentColors } from '../model/documentColors.ts';

import { createNativeWriter } from './nativeWriter.ts';
import { writeHeader } from './writeHeader.ts';
import { writePalette } from './writePalette.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
const spot: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } };
const rectangle: PathItem = {
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [10, 10],
        segments: [
          { kind: 'line', to: [30, 10] },
          { kind: 'line', to: [30, 20] },
          { kind: 'line', to: [10, 20] },
        ],
      },
    ],
  },
  fill: { paint: { kind: 'spot', spot } },
};
const document: IllustratorDocument = {
  artboards: [{ width: mm(100), height: mm(70) }],
  bleed: mm(3),
  layers: [
    { name: 'Hidden', visible: false, items: [{ ...rectangle, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }] },
    { name: 'Spot', items: [rectangle] },
  ],
  lastModified: date,
  title: 'Print test',
};

// Two pixels that tint a process swatch, the first with no ink.
const tint = (name: string, cmyk: readonly [number, number, number, number], sample: number): RasterItem => ({
  kind: 'raster',
  width: 2,
  height: 1,
  bounds: { x: 0, y: 0, width: 2, height: 1 },
  color: { space: 'process', swatch: { name, cmyk }, samples: Uint8Array.of(0, sample) },
  alpha: Uint8Array.of(255, 255),
});

// The bytes between `%%Title: ` and the CR that ends the line.
const titleLine = (title: string): Uint8Array => {
  const writer = createNativeWriter();
  writeHeader(writer, { ...document, title });
  const bytes = writer.finish();
  const prefix = new TextEncoder().encode('\r%%Title: ');
  const start = bytes.findIndex((_byte, index) => prefix.every((value, offset) => bytes[index + offset] === value)) + prefix.length;
  return bytes.slice(start, bytes.indexOf(13, start));
};

describe('native header comments', () => {
  it('counts every nonzero process component, including coverage below one half', () => {
    const model: IllustratorDocument = {
      ...document,
      layers: [{ name: 'Ink', items: [{ ...rectangle, fill: { paint: { kind: 'process', cmyk: [0, 1e-10, 0.25, 0.5] } } }] }],
    };
    expect(documentColors(model)).toStrictEqual({ spots: [], swatches: [], process: ['Magenta', 'Yellow', 'Black'], registration: false });
  });

  it('writes the observed artboard formulas and ends metadata at EndComments CR', () => {
    const writer = createNativeWriter();
    const metaDataLength = writeHeader(writer, document);
    const text = new TextDecoder().decode(writer.finish());
    expect(metaDataLength).toBe(writer.finish().length);
    expect(text).toContain('%AI3_Cropmarks: 0 0 283.4645669291 198.4251968504\r');
    expect(text).toContain('%%PageOrigin:0 198.4251968504\r');
    expect(text).toContain('%AI3_TileBox: -261.2677165354 -180.2874015748 521.7322834646 378.7125984252\r');
  });

  it('uses each native origin’s ruler origin for TemplateBox', () => {
    for (const [nativeOrigin, expected] of [
      ['artboard-bottom-left', '142.5 98.9251968504 142.5 98.9251968504'],
      ['artboard-top-left', '141.7322834646 99.2125984252 141.7322834646 99.2125984252'],
    ] as const) {
      const writer = createNativeWriter();
      writeHeader(writer, document, { nativeOrigin });
      const text = new TextDecoder().decode(writer.finish());
      expect(text).toContain(`%AI3_TemplateBox: ${expected}\r`);
    }
  });

  it('keeps neutral provenance, visible process plates and sorted spot comments', () => {
    const cut: SpotColor = { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };
    const twoSpots: IllustratorDocument = {
      ...document,
      layers: [...document.layers, { name: 'Cut', items: [{ ...rectangle, fill: { paint: { kind: 'spot', spot: cut } } }] }],
    };
    const writer = createNativeWriter();
    writeHeader(writer, twoSpots, { creator: 'pdfwright test' });
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toContain('%%Creator: pdfwright test\r%%AI8_CreatorVersion: 30.8.2\r%%For: () ()\r');
    expect(text).toContain('%%CreationDate: 2026/09/28 12:34\r');
    expect(text).toContain(
      '%AI7_ImageSettings: 0\r%%DocumentCustomColors: (Cut)\r%%+ (White)\r%%CMYKCustomColor: 0 1 0 0 (Cut)\r%%+ 0.2 0 0 0 (White)\r%AI3_Cropmarks:',
    );
    expect(text).not.toContain('%%DocumentProcessColors: Black');
    expect(text).toMatch(/%%EndComments\r$/u);
  });

  it('sorts header and palette colorants by the UTF-8 bytes of their names and writes each name in UTF-8 whatever its page bytes', () => {
    // Only the UTF-8 order puts Ｂ (EF BC A2) before 💡 (F0 9F 92 A1): insertion order, UTF-16 order (FF22 after D83D) and page byte order (82 61 after 41) all put it second.
    const colors: ReadonlyArray<SpotColor> = [
      { name: '💡', nameBytes: Uint8Array.of(0x41), alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } },
      { name: String.raw`Ｂ(\)`, nameBytes: Uint8Array.of(0x82, 0x61), alternate: { space: 'cmyk', components: [0, 1, 0, 0] } },
    ];
    const model = {
      ...document,
      layers: [{ name: 'Spot', items: colors.map((spot): PathItem => ({ ...rectangle, fill: { paint: { kind: 'spot', spot } } })) }],
    };
    const header = createNativeWriter();
    writeHeader(header, model);
    const palette = createNativeWriter();
    writePalette(palette, model);
    const first = String.raw`(Ｂ\(\\\))`;
    const second = '(💡)';
    const decode = new TextDecoder();
    expect(
      decode
        .decode(header.finish())
        .split('\r')
        .filter(line => /^%%(?:DocumentCustomColors|CMYKCustomColor|\+)/u.test(line)),
    ).toStrictEqual([`%%DocumentCustomColors: ${first}`, `%%+ ${second}`, `%%CMYKCustomColor: 0 1 0 0 ${first}`, `%%+ 0.2 0 0 0 ${second}`]);
    expect(
      decode
        .decode(palette.finish())
        .split('\r')
        .filter(line => /(?: 0 x$|^\()/u.test(line)),
    ).toStrictEqual([`0 1 0 0 ${first} 0 x`, first, `0.2 0 0 0 ${second} 0 x`, second]);
  });

  it('lists the process swatches that rasters tint after the custom colours, and their plates only where a visible sample has ink', () => {
    const model: IllustratorDocument = {
      ...document,
      layers: [
        { name: 'Hidden', visible: false, items: [tint('c', [1, 0, 0, 0], 1)] },
        { name: 'Tints', items: [rectangle, tint('K', [0, 0, 0, 1], 1), tint('M', [0, 1, 0, 0], 0)] },
      ],
    };
    const writer = createNativeWriter();
    writeHeader(writer, model);
    const lines = new TextDecoder().decode(writer.finish()).split('\r');
    const from = lines.indexOf('%%DocumentCustomColors: (White)');
    expect(lines.slice(from, from + 6)).toStrictEqual([
      '%%DocumentCustomColors: (White)',
      '%%CMYKCustomColor: 0.2 0 0 0 (White)',
      '%%CMYKProcessColor: 0 0 0 1 (K)',
      '%%+ 0 1 0 0 (M)',
      '%%+ 1 0 0 0 (c)',
      expect.stringMatching(/^%AI3_Cropmarks: /u),
    ]);
    expect(lines).toContain('%%DocumentProcessColors: Black');
  });

  it.each([
    ['a non-ASCII character', 'é'],
    ['the last C0 control', '\u001F'],
    ['DEL', '\u007F'],
  ] as const)('rejects a creator with %s', (_name, creator) => {
    expect(() => writeHeader(createNativeWriter(), document, { creator })).toThrow(InvalidArgumentError);
  });

  it('rejects a creator that is not a string, whatever it would be written as', () => {
    const creator = [`a\r%%Title: (second)`];
    // @ts-expect-error -- The type takes a string, and a JavaScript caller can pass an array of them.
    expect(() => writeHeader(createNativeWriter(), document, { creator })).toThrow(InvalidArgumentError);
  });

  it('accepts a creator of the first and last printable ASCII characters', () => {
    const writer = createNativeWriter();
    writeHeader(writer, document, { creator: '~ ' });
    expect(new TextDecoder().decode(writer.finish())).toContain('\r%%Creator: ~ \r');
  });

  it.each([
    ['an empty title when none is given', undefined, '%%Title: ()\r'],
    ['an escaped title', 'A(b)', String.raw`%%Title: (A\(b\))` + '\r'],
  ] as const)('writes %s', (_name, title, expected) => {
    const untitled: IllustratorDocument = { artboards: document.artboards, bleed: mm(3), layers: document.layers, lastModified: date };
    const writer = createNativeWriter();
    writeHeader(writer, title === undefined ? untitled : { ...untitled, title });
    expect(new TextDecoder().decode(writer.finish())).toContain(`\r${expected}`);
  });

  // Each title's UTF-8 bytes differ from its nearest wrong encoding: Latin-1 and UTF-16BE for é, the six-byte surrogate form for an astral character, NFC for a decomposed letter, and Shift_JIS for 表, whose second byte there is a backslash.
  it.each([
    { case: 'a Latin-1 letter', title: 'é', bytes: [0x28, 0xc3, 0xa9, 0x29] },
    { case: 'a Greek letter', title: 'Ω', bytes: [0x28, 0xce, 0xa9, 0x29] },
    { case: 'a character outside the Basic Multilingual Plane', title: '😀', bytes: [0x28, 0xf0, 0x9f, 0x98, 0x80, 0x29] },
    { case: 'a letter and a combining mark', title: 'e\u0301', bytes: [0x28, 0x65, 0xcc, 0x81, 0x29] },
    { case: 'a kanji beside escaped delimiters', title: String.raw`表(\)`, bytes: [0x28, 0xe8, 0xa1, 0xa8, 0x5c, 0x28, 0x5c, 0x5c, 0x5c, 0x29, 0x29] },
    { case: 'a leading byte order mark', title: '\uFEFFA', bytes: [0x28, 0xef, 0xbb, 0xbf, 0x41, 0x29] },
    { case: 'a percent sign and XML metacharacters', title: '%<&>]]>', bytes: [0x28, 0x25, 0x3c, 0x26, 0x3e, 0x5d, 0x5d, 0x3e, 0x29] },
  ])('writes a title with $case as a literal string of its UTF-8 bytes', ({ title, bytes }) => {
    expect(titleLine(title)).toStrictEqual(Uint8Array.from(bytes));
  });

  it('writes every printable ASCII character as itself, escaping only the parentheses and the backslash', () => {
    let printable = '';
    for (let code = 0x20; code <= 0x7e; code++) {
      printable += String.fromCodePoint(code);
    }
    expect(new TextDecoder().decode(titleLine(printable))).toBe(
      String.raw`( !"#$%&'\(\)*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_` + '`abcdefghijklmnopqrstuvwxyz{|}~)',
    );
  });

  it.each([
    { case: 'a control character', title: 'A\u001FB' },
    { case: 'a lone surrogate', title: 'A\uD83DB' },
  ])('refuses a title with $case', ({ title }) => {
    const write = (): void => {
      writeHeader(createNativeWriter(), { ...document, title });
    };
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  it('pads the creation date’s day, hour and minute to two digits', () => {
    const writer = createNativeWriter();
    writeHeader(writer, { ...document, lastModified: pdfDate({ year: 2026, month: 9, day: 3, hour: 7, minute: 5, second: 0, offset: 'Z' }) });
    expect(new TextDecoder().decode(writer.finish())).toContain('\r%%CreationDate: 2026/09/03 07:05\r');
  });

  it('counts visible process plates and reverses layer order for the view flags', () => {
    const process: PathItem = { ...rectangle, fill: { paint: { kind: 'process', cmyk: [1, 0, 0, 0] } } };
    const adjusted: IllustratorDocument = { ...document, layers: [...document.layers, { name: 'Cyan', items: [process] }] };
    expect(documentColors(adjusted).process).toStrictEqual(['Cyan']);
    const writer = createNativeWriter();
    writeHeader(writer, adjusted);
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toContain('%%DocumentProcessColors: Cyan\r');
    expect(text).toContain('%AI5_OpenViewLayers: 776\r');
  });

  it('writes the artboard-top-left cropmarks and page origin', () => {
    const writer = createNativeWriter();
    writeHeader(writer, document, { nativeOrigin: 'artboard-top-left' });
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toContain('%AI3_Cropmarks: 0 -198.4251968504 283.4645669291 0\r');
    expect(text).toContain('%%PageOrigin:0 0\r');
  });

  it.each([
    ['artboard-bottom-left', '10 10 30 20', '10 10 30 20', '-261.2677165354 -180.2874015748 521.7322834646 378.7125984252'],
    // The art lies 198.4251968504 (70 mm) lower, and the integer box rounds outward.
    ['artboard-top-left', '10 -189 30 -178', '10 -188.4251968504 30 -178.4251968504', '-261.2677165354 -378.7125984252 521.7322834646 180.2874015748'],
  ] as const)('writes the bounding boxes and TileBox for the %s origin', (nativeOrigin, boundingBox, hiResBoundingBox, tileBox) => {
    const writer = createNativeWriter();
    writeHeader(writer, document, { nativeOrigin });
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toContain(`\r%%BoundingBox: ${boundingBox}\r%%HiResBoundingBox: ${hiResBoundingBox}\r`);
    expect(text).toContain(`\r%AI3_TileBox: ${tileBox}\r`);
  });

  it.each([
    ['artboard-bottom-left', '-904 475 1'],
    // Math.round(473.5) is 474, so the top-left view is one point below the bottom-left one mirrored.
    ['artboard-top-left', '-904 474 1'],
  ] as const)('rounds the OpenToView centre of a 1-point-high artboard for the %s origin', (nativeOrigin, prefix) => {
    const writer = createNativeWriter();
    writeHeader(writer, { ...document, artboards: [{ width: 100, height: 1 }] }, { nativeOrigin });
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toContain(`\r%AI10_OpenToVie: ${prefix} 0 0 0 1908`);
    expect(text).toContain(`\r%AI9_OpenToView: ${prefix} 1908`);
  });

  it.each([
    ['one visible locked layer', [{ name: 'A', locked: true, items: [] }], '1', '3'],
    [
      'every visibility and lock combination',
      [
        { name: 'A', visible: false, items: [] },
        { name: 'B', items: [] },
        { name: 'C', locked: true, items: [] },
        { name: 'D', visible: false, locked: true, items: [] },
      ],
      '4',
      '2376',
    ],
  ] as const)('counts layers and writes view flags for %s', (_name, layers, count, flags) => {
    const writer = createNativeWriter();
    writeHeader(writer, { ...document, layers });
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toContain(`\r%AI5_NumLayers: ${count}\r`);
    expect(text).toContain(`\r%AI5_OpenViewLayers: ${flags}\r`);
  });

  it('counts no layers in a document without them', () => {
    const writer = createNativeWriter();
    writeHeader(writer, { ...document, layers: [] });
    expect(new TextDecoder().decode(writer.finish())).toContain('\r%AI5_NumLayers: 0\r');
  });
});

const raster = (samples: ReadonlyArray<number>): RasterItem => ({
  kind: 'raster',
  width: 2,
  height: 1,
  bounds: { x: 0, y: 0, width: 2, height: 1 },
  color: { space: 'cmyk', samples: new Uint8Array(samples) },
  alpha: new Uint8Array([255, 255]),
});

// UTF-8 byte order is code point order, so this compares code points rather than bytes.
const codePointOrder = (left: string, right: string): number => {
  const first = Array.from(left, character => character.codePointAt(0) ?? 0);
  const second = Array.from(right, character => character.codePointAt(0) ?? 0);
  for (let index = 0; index < Math.min(first.length, second.length); index++) {
    const difference = (first[index] ?? 0) - (second[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return first.length - second.length;
};

describe('document colours', () => {
  const processPath = (cmyk: readonly [number, number, number, number]): PathItem => ({ ...rectangle, fill: { paint: { kind: 'process', cmyk } } });
  const cut: SpotColor = { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };

  it.each([
    ['takes process plates from raster samples by channel', [{ name: 'A', items: [raster([0, 0, 0, 0, 0, 0, 9, 0])] }], [], ['Yellow']],
    ['ignores raster samples on a hidden layer', [{ name: 'A', visible: false, items: [raster([0, 0, 0, 0, 0, 0, 9, 0])] }], [], []],
    ['lists a spot used only on a hidden layer', [{ name: 'A', visible: false, items: [rectangle] }], [spot], []],
    [
      'counts stroke paint inside nested clip groups and groups',
      [
        {
          name: 'A',
          items: [
            {
              kind: 'clipGroup',
              clip: rectangle.geometry,
              items: [
                {
                  kind: 'group',
                  items: [
                    { kind: 'path', geometry: rectangle.geometry, stroke: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] }, width: 1 } },
                    { kind: 'path', geometry: rectangle.geometry, stroke: { paint: { kind: 'spot', spot: cut }, width: 1 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
      [cut],
      ['Magenta'],
    ],
    [
      'takes a plate whose only nonzero sample is the last byte, at a length that is not a multiple of four',
      [{ name: 'A', items: [raster([0, 0, 0, 0, 0, 0, 0, 0, 3])] }],
      [],
      ['Cyan'],
    ],
    [
      'takes all four plates from the first four samples',
      [{ name: 'A', items: [raster([1, 2, 3, 4, 0, 0, 0, 0])] }],
      [],
      ['Cyan', 'Magenta', 'Yellow', 'Black'],
    ],
    [
      'takes plates from every raster, and adds those of a path painted before them',
      [{ name: 'A', items: [processPath([0, 0, 0, 1]), raster([0, 0, 5, 0, 0, 0, 0, 0]), raster([7, 0, 0, 0, 0, 0, 0, 0])] }],
      [],
      ['Cyan', 'Yellow', 'Black'],
    ],
    [
      'orders plates as cyan, magenta, yellow, black whatever order they appear in',
      [{ name: 'A', items: [processPath([0, 0, 0, 1]), processPath([1, 0, 0, 0])] }],
      [],
      ['Cyan', 'Black'],
    ],
  ] as const)('%s', (_name, layers, spots, process) => {
    expect(documentColors({ ...document, layers })).toStrictEqual({ spots, swatches: [], process, registration: false });
  });
});

const registration = (tint: number): Paint => ({ kind: 'registration', tint });
const black: PathItem = { ...rectangle, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };
const registrationFill = (tint: number): PathItem => ({ ...rectangle, fill: { paint: registration(tint) } });
const headerLines = (model: IllustratorDocument): ReadonlyArray<string> => {
  const writer = createNativeWriter();
  writeHeader(writer, model);
  return new TextDecoder().decode(writer.finish()).split('\r');
};
const processLine = (model: IllustratorDocument): string | undefined => headerLines(model).find(line => line.startsWith('%%DocumentProcessColors:'));

describe('registration in the header', () => {
  it('lists the registration swatch first, with a raster swatch after it', () => {
    const model: IllustratorDocument = {
      ...document,
      registrationName: '[Passer]',
      layers: [{ name: 'Marks', items: [rectangle, tint('K', [0, 0, 0, 1], 1), { ...rectangle, stroke: { paint: registration(1), width: 1 } }] }],
    };
    const lines = headerLines(model);
    const from = lines.indexOf('%%DocumentCustomColors: (White)');
    expect(lines.slice(from, from + 5)).toStrictEqual([
      '%%DocumentCustomColors: (White)',
      '%%CMYKCustomColor: 0.2 0 0 0 (White)',
      '%%CMYKProcessColor: 1 1 1 1 ([Passer])',
      '%%+ 0 0 0 1 (K)',
      expect.stringMatching(/^%AI3_Cropmarks: /u),
    ]);
  });

  it('names the registration swatch [Registration] by default', () => {
    expect(headerLines({ ...document, layers: [{ name: 'Marks', items: [registrationFill(1)] }] })).toContain('%%CMYKProcessColor: 1 1 1 1 ([Registration])');
  });

  it('lists all four plates for a visible registration fill at 0.3 beside a black-only document', () => {
    expect(processLine({ ...document, layers: [{ name: 'Ink', items: [black] }] })).toBe('%%DocumentProcessColors: Black');
    expect(processLine({ ...document, layers: [{ name: 'Ink', items: [black, registrationFill(0.3)] }] })).toBe(
      '%%DocumentProcessColors: Cyan Magenta Yellow Black',
    );
  });

  it.each([
    {
      case: 'only on a hidden layer',
      layers: [
        { name: 'Ink', items: [black] },
        { name: 'Marks', visible: false, items: [registrationFill(1)] },
      ],
    },
    { case: 'only at tint 0', layers: [{ name: 'Ink', items: [black, registrationFill(0)] }] },
  ])('adds no plate for registration $case, but lists its swatch', ({ layers }) => {
    const lines = headerLines({ ...document, layers });
    expect(lines.filter(line => line.startsWith('%%DocumentProcessColors:') || line.startsWith('%%CMYKProcessColor:'))).toStrictEqual([
      '%%DocumentProcessColors: Black',
      '%%CMYKProcessColor: 1 1 1 1 ([Registration])',
    ]);
  });

  it('writes no registration line for a document that does not paint it, whatever its registration name', () => {
    const lines = headerLines({ ...document, registrationName: '[Passer]', layers: [{ name: 'Ink', items: [black, tint('K', [0, 0, 0, 1], 1)] }] });
    expect(lines.filter(line => line.includes('1 1 1 1') || line.includes('Passer'))).toStrictEqual([]);
    expect(lines).toContain('%%CMYKProcessColor: 0 0 0 1 (K)');
  });
});

it.each([true, false])('lists Black for a gray plane only on a visible layer (visible %s)', visible => {
  const item: RasterItem = {
    kind: 'raster',
    width: 2,
    height: 1,
    bounds: { x: 1, y: 2, width: 4, height: 2 },
    color: { space: 'gray', samples: Uint8Array.of(255, 255) },
  };
  expect(documentColors({ ...document, layers: [{ name: 'Gray', visible, items: [item] }] }).process).toStrictEqual(visible ? ['Black'] : []);
});

const colorsOf = (item: RasterItem): DocumentColors => documentColors({ ...document, layers: [{ name: 'L', items: [item] }] });

// Complement samples are 255 less each ink amount, so a sample below 255 puts ink on the plate, and a plane of 0 only is solid although it records no sample above 0.
const planeOf = (values: Uint8Array): ImagePlane => {
  const encoder = createImagePlaneEncoder({ width: values.length, height: 1, components: 1 });
  encoder.push(values);
  return encoder.finish();
};
const complement = (samples: RasterSamples): RasterItem => ({
  kind: 'raster',
  width: 4,
  height: 1,
  bounds: { x: 0, y: 0, width: 4, height: 1 },
  color: { space: 'process', swatch: { name: 'K', cmyk: [0, 0, 0, 1] }, samples, samplesAre: 'complement' },
  alpha: Uint8Array.of(255, 255, 255, 255),
});
describe('the plate of a process raster of complement samples', () => {
  it.each([
    { case: 'all 0', values: [0, 0, 0, 0], process: ['Black'] },
    { case: 'all 255', values: [255, 255, 255, 255], process: [] },
    { case: 'all 255 but the last, 254', values: [255, 255, 255, 254], process: ['Black'] },
  ])('is listed by samples $case as an array and as a plane: $process', ({ values, process }) => {
    const samples = Uint8Array.from(values);
    expect([colorsOf(complement(samples)).process, colorsOf(complement(planeOf(samples))).process]).toStrictEqual([process, process]);
  });

  it('is listed by ink amounts above 0, which complement samples of 255 are not', () => {
    const ink = {
      ...complement(Uint8Array.of(255, 255, 255, 255)),
      color: { space: 'process', swatch: { name: 'K', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(255, 255, 255, 255) },
    } satisfies RasterItem;
    expect(colorsOf(ink).process).toStrictEqual(['Black']);
  });
});

describe('properties', () => {
  const pool: ReadonlyArray<SpotColor> = ['White', 'cut', 'Ａ', '😀', 'Cut', 'Cutter', 'ＣＵＴ'].map((name, index) => ({
    name,
    alternate: { space: 'cmyk', components: [index / 10, 0, 0, 0] },
  }));
  const plate = fc.constantFrom(0, 0.5, 1);
  const paint = fc.oneof(
    fc.constantFrom(...pool).map((color): Paint => ({ kind: 'spot', spot: color })),
    fc.tuple(plate, plate, plate, plate).map((cmyk): Paint => ({ kind: 'process', cmyk })),
  );
  const layer = fc.record({
    name: fc.constant('L'),
    visible: fc.boolean(),
    items: fc.array(
      paint.map((fill): PathItem => ({ ...rectangle, fill: { paint: fill } })),
      { maxLength: 4 },
    ),
  });
  const plates = ['Cyan', 'Magenta', 'Yellow', 'Black'];

  it('takes the plates of raster samples that have a nonzero sample, at every length and plate', async () => {
    const samples = fc.array(fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 255 }) }), { maxLength: 40 });
    await fc.assert(
      fc.property(fc.array(samples, { maxLength: 3 }), fc.tuple(plate, plate, plate, plate), (rasters, cmyk) => {
        const items = [{ ...rectangle, fill: { paint: { kind: 'process', cmyk } } } satisfies PathItem, ...rasters.map(raster)];
        const expected = plates.filter(
          (_name, index) => cmyk[index] !== 0 || rasters.some(values => values.some((value, at) => value > 0 && at % 4 === index)),
        );
        expect(documentColors({ ...document, layers: [{ name: 'L', items }] }).process).toStrictEqual(expected);
      }),
    );
  });

  it('takes the same plates from compressed samples as from the array', async () => {
    const samples = fc.array(fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 255 }) }), {
      minLength: 8,
      maxLength: 8,
    });
    await fc.assert(
      fc.property(samples, values => {
        const encoder = createImagePlaneEncoder({ width: 2, height: 1, components: 4 });
        encoder.push(Uint8Array.from(values));
        const item = { ...raster(values), color: { space: 'cmyk', samples: encoder.finish() } } satisfies RasterItem;
        expect(colorsOf(item)).toStrictEqual(colorsOf(raster(values)));
      }),
    );
  });

  it('lists spots in code point order and plates in plate order, whatever the layer order', async () => {
    await fc.assert(
      fc.property(fc.array(layer, { maxLength: 4 }), layers => {
        const colors = documentColors({ ...document, layers });
        expect(colors.spots.map(color => color.name)).toStrictEqual(colors.spots.map(color => color.name).toSorted(codePointOrder));
        expect(colors.process).toStrictEqual(plates.filter(name => colors.process.includes(name)));
        expect(documentColors({ ...document, layers: layers.toReversed() })).toStrictEqual(colors);
      }),
    );
  });
});
