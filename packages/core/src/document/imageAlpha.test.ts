import type { ImageOptions, PdfImage } from './image.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PdfDocument } from './pdfDocument.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pt } from '../length/length.ts';
import { renderPage } from '../render/renderPage.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { prepareFlateImage } from './encodedImage.ts';
import { prepareImage } from './image.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

type DeviceSpace = 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK';

interface RawImage {
  readonly width: number;
  readonly height: number;
  readonly colorSpace: DeviceSpace;
  readonly samples: Uint8Array | Uint8ClampedArray;
  readonly alpha?: unknown;
  readonly softMask?: { width: number; height: number; samples: Uint8Array };
}

const componentsOf = { DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 } as const;

// The two raw entry points: registration with a colour space, and preparation with a component count attached afterwards.
const entries = [
  [
    'document.image',
    (document: PdfDocument, { alpha, ...image }: RawImage): PdfImage => {
      const options = { ...image, bitsPerComponent: 8 } as const;
      if (alpha !== undefined) {
        Object.assign(options, { alpha });
      }
      return document.image(options);
    },
  ],
  [
    'prepareImage',
    (document: PdfDocument, { alpha, colorSpace, ...image }: RawImage): PdfImage => {
      const options = { ...image, components: componentsOf[colorSpace], bitsPerComponent: 8 } as const;
      if (alpha !== undefined) {
        Object.assign(options, { alpha });
      }
      return document.image({ source: prepareImage(options), colorSpace });
    },
  ],
] as const;

const box = rect(pt(0), pt(0), pt(20), pt(20));

const savedWith = (attach: (document: PdfDocument, image: RawImage) => PdfImage, image: RawImage): Uint8Array => {
  const document = createDocument();
  const handle = attach(document, image);
  document.addPage({ mediaBox: box }).draw(content => {
    content.image(handle, [20, 0, 0, 20, 0, 0]);
  });
  return document.save().toBytes();
};

// Appends one alpha byte after each pixel's colour components, independently of the code under test.
const interleave = (color: Uint8Array, alpha: Uint8Array, components: number): Uint8Array => {
  const out: Array<number> = [];
  alpha.forEach((value, pixel) => {
    out.push(...color.subarray(pixel * components, (pixel + 1) * components), value);
  });
  return Uint8Array.from(out);
};

// A 3 by 2 image: every colour byte differs, so a swapped channel, row or offset changes the written samples.
const colorOf = (components: number): Uint8Array => Uint8Array.from({ length: 6 * components }, (_, index) => (11 + index * 37) % 256);
const varyingAlpha = Uint8Array.of(255, 0, 77, 128, 200, 31);

describe.each(entries)('%s with interleaved alpha', (_name, attach) => {
  // ISO 32000-1:2008, 8.9.5.1, Table 89, and 11.6.5.3, Table 145: straight alpha is a same-size DeviceGray soft mask without Matte.
  it.each(['DeviceGray', 'DeviceRGB', 'DeviceCMYK'] as const)('writes %s samples with alpha as the colour samples and a same-size soft mask', colorSpace => {
    const components = componentsOf[colorSpace];
    const color = colorOf(components);
    const split = savedWith(attach, { width: 3, height: 2, colorSpace, samples: color, softMask: { width: 3, height: 2, samples: varyingAlpha } });
    const interleaved = savedWith(attach, { width: 3, height: 2, colorSpace, samples: interleave(color, varyingAlpha, components), alpha: 'last' });
    expect(interleaved).toStrictEqual(split);
  });

  it('reads Uint8ClampedArray samples through their own view', () => {
    const color = colorOf(3);
    const rgba = interleave(color, varyingAlpha, 3);
    const clamped = new Uint8ClampedArray([9, ...rgba, 9]).subarray(1, rgba.length + 1);
    const split = savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: color, softMask: { width: 3, height: 2, samples: varyingAlpha } });
    expect(savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: clamped, alpha: 'last' })).toStrictEqual(split);
  });

  // An alpha of all 255 is written without an SMask, which composites differently from an all-255 SMask only under a soft mask in the graphics state (ISO 32000-1:2008, 8.9.5.1, Table 89, SMask), as the render test below shows; one alpha below 255 needs one.
  it('writes no soft mask when every alpha is 255, and one when the last alpha is 254', () => {
    const color = colorOf(3);
    const opaque = new Uint8Array(6).fill(255);
    const nearly = Uint8Array.of(255, 255, 255, 255, 255, 254);
    const colorOnly = savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: color });
    const split = savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: color, softMask: { width: 3, height: 2, samples: nearly } });
    expect([
      savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: interleave(color, opaque, 3), alpha: 'last' }),
      savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: interleave(color, nearly, 3), alpha: 'last' }),
    ]).toStrictEqual([colorOnly, split]);
  });

  it('reads colour components only with alpha none', () => {
    const color = colorOf(3);
    const accepted = savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: color, alpha: 'none' });
    expect(accepted).toStrictEqual(savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: color }));
    expect(() => savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: interleave(color, varyingAlpha, 3), alpha: 'none' })).toThrow(
      ValidationError,
    );
  });

  it.each([-1, 1])('refuses interleaved samples %i byte off the image size', delta => {
    const rgba = interleave(colorOf(3), varyingAlpha, 3);
    const samples = new Uint8Array(rgba.length + delta);
    samples.set(rgba.subarray(0, samples.length));
    const attempt = () => savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples, alpha: 'last' });
    expect(attempt).toThrow(ValidationError);
    expect(attempt).toThrow(expect.objectContaining({ reason: undefined }));
  });

  it.each([
    ['an alpha value outside the enumeration', { alpha: 'first' }],
    ['a boolean alpha', { alpha: true }],
    ['interleaved alpha beside a soft mask', { alpha: 'last', softMask: { width: 3, height: 2, samples: varyingAlpha } }],
  ] as const)('refuses %s', (_case, fields) => {
    const attempt = () => savedWith(attach, { width: 3, height: 2, colorSpace: 'DeviceRGB', samples: interleave(colorOf(3), varyingAlpha, 3), ...fields });
    expect(attempt).toThrow(InvalidArgumentError);
    expect(attempt).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
  });
});

// A 6 by 1 point page whose content sets a luminosity soft mask of 153 over columns 0 to 2, 51 over column 3 and 0 over columns 4 and 5, rendered at one pixel per point.
const maskedPage = (): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/Sm gs', mediaBox: '0 0 6 1', resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 5 0 R>>>>>>' }],
    objects: [
      {
        number: 5,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 6 1]/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 3 1 re f 0.2 g 3 0 1 1 re f'),
      },
    ],
  });
const RED = [255, 0, 0, 255];
const WHITE = [255, 255, 255, 255];
// Opaque red at coverage c over white is (255, 255 − c, 255 − c) (ISO 32000-1:2008, 11.3.6).
const red = (coverage: number) => [255, 255 - coverage, 255 - coverage, 255];
const redSamples = (components: 3 | 4) =>
  Uint8Array.from({ length: 6 * components }, (_, index) => (index % components === 0 || index % components === 3 ? 255 : 0));

const pixelsWith = (register: (document: LoadedDocument) => PdfImage): Array<Array<number>> => {
  const document = loadDocument(maskedPage());
  const handle = register(document);
  document.page(0).appendContent(
    content => {
      content.image(handle, [6, 0, 0, 1, 0, 0]);
    },
    { isolate: false },
  );
  const page = renderPage(loadDocument(document.save().toBytes()), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
  return Array.from({ length: page.width * page.height }, (_, index) => Array.from(page.rgba.subarray(index * 4, index * 4 + 4)));
};

describe('interleaved alpha under a soft mask in the graphics state', () => {
  // ISO 32000-1:2008, 8.9.5.1, Table 89, SMask: an SMask "shall override the current soft mask in the graphics state", while without one "the current soft mask in the graphics state may still apply".
  it('composites an all-255 alpha through the soft mask, and an explicit all-255 soft mask over it', () => {
    const opaque = new Uint8Array(6).fill(255);
    expect([
      pixelsWith(document => document.image({ width: 6, height: 1, colorSpace: 'DeviceRGB', bitsPerComponent: 8, samples: redSamples(4), alpha: 'last' })),
      pixelsWith(document =>
        document.image({
          width: 6,
          height: 1,
          colorSpace: 'DeviceRGB',
          bitsPerComponent: 8,
          samples: redSamples(3),
          softMask: { width: 6, height: 1, samples: opaque },
        }),
      ),
    ]).toStrictEqual([
      [red(153), red(153), red(153), red(51), WHITE, WHITE],
      [RED, RED, RED, RED, RED, RED],
    ]);
  });
});

const savedImage = (options: ImageOptions): Uint8Array => {
  const document = createDocument();
  const handle = document.image(options);
  document.addPage({ mediaBox: box }).draw(content => {
    content.image(handle, [20, 0, 0, 20, 0, 0]);
  });
  return document.save().toBytes();
};

describe('interleaved alpha refusals', () => {
  it('refuses alpha on a soft mask in every preparation', () => {
    const softMask = { width: 1, height: 1, samples: Uint8Array.of(9) };
    Object.assign(softMask, { alpha: 'last' });
    const attempts = [
      () => prepareImage({ width: 1, height: 1, components: 1, bitsPerComponent: 8, samples: Uint8Array.of(1), softMask }),
      () => createDocument().image({ width: 1, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(1), softMask }),
      () => prepareFlateImage({ width: 1, height: 1, components: 1, bitsPerComponent: 8, data: deflateZlib(Uint8Array.of(1)), softMask }),
    ];
    for (const attempt of attempts) {
      expect(attempt).toThrow(InvalidArgumentError);
      expect(attempt).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
  });

  it('writes a stencil with alpha none as one without alpha', () => {
    const stencil = { width: 8, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: Uint8Array.of(0x5a) } as const;
    expect(savedImage({ ...stencil, alpha: 'none' })).toStrictEqual(savedImage(stencil));
  });

  // One packed byte per row plus one alpha byte per pixel would fit 8 by 1 here, so only the bit depth refuses it.
  it('refuses interleaved alpha on a stencil', () => {
    const registered = { width: 8, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: new Uint8Array(9) } as const;
    Object.assign(registered, { alpha: 'last' });
    const prepared = { width: 8, height: 1, components: 1, bitsPerComponent: 1, samples: new Uint8Array(9) } as const;
    Object.assign(prepared, { alpha: 'last' });
    for (const attempt of [() => createDocument().image(registered), () => prepareImage(prepared)]) {
      expect(attempt).toThrow(InvalidArgumentError);
      expect(attempt).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
  });

  it.each(['none', 'last', undefined])('refuses alpha %s beside encoded data and beside a prepared source', alpha => {
    const flate = { width: 1, height: 1, components: 3, bitsPerComponent: 8, data: deflateZlib(Uint8Array.of(1, 2, 3)) } as const;
    Object.assign(flate, { alpha });
    const document = createDocument();
    const attachment = {
      source: prepareImage({ width: 1, height: 1, components: 3, bitsPerComponent: 8, samples: Uint8Array.of(1, 2, 3) }),
      colorSpace: 'DeviceRGB',
    } as const;
    Object.assign(attachment, { alpha });
    for (const attempt of [() => prepareFlateImage(flate), () => document.image(attachment)]) {
      expect(attempt).toThrow(InvalidArgumentError);
      expect(attempt).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
  });
});

describe('properties', () => {
  it('writes interleaved alpha as the split form, or as the colour samples alone when every alpha is 255', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 4 }),
        fc.constantFrom('DeviceGray', 'DeviceRGB', 'DeviceCMYK'),
        fc.uint8Array({ minLength: 120, maxLength: 120 }),
        fc.boolean(),
        (width, height, colorSpace, bytes, opaque) => {
          const components = componentsOf[colorSpace];
          const pixels = width * height;
          const color = bytes.subarray(0, pixels * components);
          const alpha = opaque ? new Uint8Array(pixels).fill(255) : bytes.subarray(96, 96 + pixels);
          const [, attach] = entries[0];
          const split = alpha.some(value => value !== 255) ? { softMask: { width, height, samples: alpha } } : {};
          const expected = savedWith(attach, { width, height, colorSpace, samples: color, ...split });
          for (const [, entry] of entries) {
            expect(savedWith(entry, { width, height, colorSpace, samples: interleave(color, alpha, components), alpha: 'last' })).toStrictEqual(expected);
          }
        },
      ),
    );
  });
});
