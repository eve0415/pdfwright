import type { PdfImage } from './image.ts';
import type { PdfDocument } from './pdfDocument.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pt } from '../length/length.ts';

import { prepareFlateImage } from './encodedImage.ts';
import { prepareImage } from './image.ts';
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
  // ISO 32000-1:2008, 11.6.5.2 and 11.6.5.3, Table 145: straight alpha is a same-size DeviceGray soft mask without Matte.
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

  // ISO 32000-1:2008, 11.6.5.3: a soft mask of all 255 leaves every sample opaque, as no soft mask does; one alpha below 255 needs one.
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

describe('interleaved alpha refusals', () => {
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
  it('writes interleaved alpha as the split form, or as the colour samples alone when every alpha is 255', () => {
    fc.assert(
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
