import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { md5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';

import { prepareImage } from './image.ts';
import { createImagePlaneEncoder, isImagePlane, prepareImagePlanes } from './imagePlane.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const samples = (length: number, seed: number): Uint8Array => Uint8Array.from({ length }, (_, index) => (index * seed) & 255);
const planeOf = (layout: Parameters<typeof createImagePlaneEncoder>[0], data: Uint8Array, piece = data.length) => {
  const encoder = createImagePlaneEncoder(layout);
  for (let offset = 0; offset < data.length; offset += piece) {
    encoder.push(data.subarray(offset, offset + piece));
  }
  return encoder.finish();
};
const cmyk = samples(5 * 3 * 4, 7);
const alpha = samples(5 * 3, 11);
const sized = { width: 5, height: 3 } as const;

// The decoded samples and dictionary keys of every image object of a saved file, in object order.
const imagesOf = (bytes: Uint8Array) => {
  const document = loadDocument(bytes);
  return Array.from({ length: 20 }, (_, index) => pdfReference(index + 1, 0)).flatMap(reference => {
    const value = document.get(reference);
    if (value.kind !== 'stream' || value.dictionary.get(pdfName('Width').bytes) === undefined) {
      return [];
    }
    const entry = (name: string) => value.dictionary.get(pdfName(name).bytes);
    return [{ size: [entry('Width'), entry('Height')], space: entry('ColorSpace'), mask: entry('SMask'), data: document.decodeStream(reference).data }];
  });
};
const draw = (sources: ReadonlyArray<ReturnType<typeof prepareImagePlanes>>): Uint8Array => {
  const document = createDocument();
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(50), pt(50)) }).draw(content => {
    for (const source of sources) {
      content.image(document.image({ source, colorSpace: 'DeviceCMYK' }), [50, 0, 0, 30, 0, 0]);
    }
  });
  return document.save().toBytes();
};

// A file whose planes are pushed `piece` samples at a time.
const file = (piece: number): Uint8Array =>
  draw([prepareImagePlanes({ color: planeOf({ ...sized, components: 4 }, cmyk, piece), softMask: planeOf({ ...sized, components: 1 }, alpha, piece) })]);

describe('image planes', () => {
  it('attach as the image that the joined samples make', () => {
    const color = planeOf({ ...sized, components: 4 }, cmyk, 20);
    const softMask = planeOf({ ...sized, components: 1 }, alpha, 5);
    const written = imagesOf(draw([prepareImagePlanes({ color, softMask })]));
    expect(written).toStrictEqual(
      imagesOf(draw([prepareImage({ ...sized, components: 4, bitsPerComponent: 8, samples: cmyk, softMask: { ...sized, samples: alpha } })])),
    );
    expect(written.map(({ data }) => data)).toStrictEqual([alpha, cmyk]);
  });

  it('write the same file whatever pieces the samples are pushed in, down to a part of a row', () => {
    const whole = file(1000);
    for (const piece of [1, 7, 20, 40]) {
      expect(file(piece)).toStrictEqual(whole);
    }
  });

  it('give the digest of their samples', () => {
    expect(planeOf({ ...sized, components: 4 }, cmyk, 7).run.md5()).toStrictEqual(md5(cmyk));
  });

  it('write one soft mask object for images that share a plane', () => {
    const softMask = planeOf({ ...sized, components: 1 }, alpha);
    const sources = [cmyk, samples(60, 13)].map(data => prepareImagePlanes({ color: planeOf({ ...sized, components: 4 }, data), softMask }));
    expect(imagesOf(draw(sources)).map(({ data }) => data)).toStrictEqual([alpha, cmyk, samples(60, 13)]);
  });

  it('attach without a soft mask, and with one of other dimensions', () => {
    const color = planeOf({ ...sized, components: 4 }, cmyk);
    const softMask = planeOf({ width: 2, height: 1, components: 1 }, Uint8Array.of(9, 200));
    expect(imagesOf(draw([prepareImagePlanes({ color })])).map(({ mask }) => mask)).toStrictEqual([undefined]);
    expect(imagesOf(draw([prepareImagePlanes({ color, softMask })])).map(({ data }) => data)).toStrictEqual([Uint8Array.of(9, 200), cmyk]);
  });

  // The only sample of yellow above 0 is in the last pixel, and black has none.
  it.each([1, 3, 12])('tell the components that have a sample above 0, pushed %i at a time', piece => {
    const data = Uint8Array.of(0, 0, 0, 0, 0, 9, 0, 0, 200, 0, 1, 0);
    expect(planeOf({ width: 3, height: 1, components: 4 }, data, piece).nonzero).toStrictEqual([true, true, true, false]);
    expect(planeOf({ width: 3, height: 1, components: 1 }, new Uint8Array(3), piece).nonzero).toStrictEqual([false]);
  });

  it('refuse samples that end one byte before the last row or run one byte past it', () => {
    const short = createImagePlaneEncoder({ ...sized, components: 1 });
    short.push(alpha.subarray(1));
    expect(() => short.finish()).toThrow(ValidationError);
    short.push(alpha.subarray(0, 1));
    expect(() => {
      short.push(Uint8Array.of(0));
    }).toThrow(ValidationError);
    expect(short.finish().run.byteLength).toBe(15);
    expect(() => {
      short.push(Uint8Array.of(0));
    }).toThrow(InvalidArgumentError);
    expect(() => short.finish()).toThrow(InvalidArgumentError);
  });

  it.each([
    { width: 0, height: 1, components: 1 },
    { width: 1, height: 1.5, components: 1 },
    { width: 2 ** 52, height: 1, components: 3 },
    { width: 1, height: 1, components: 2 },
  ])('refuse the layout %j', layout => {
    // @ts-expect-error -- The type takes 1, 3 or 4 components, and these layouts may have others.
    expect(() => createImagePlaneEncoder(layout)).toThrow(ValidationError);
  });

  it('refuse a soft mask of several components, a plane made elsewhere, and a colour space of other components', () => {
    const color = planeOf({ ...sized, components: 4 }, cmyk);
    expect(() => prepareImagePlanes({ color, softMask: color })).toThrow(ValidationError);
    expect(() => prepareImagePlanes({ color: { ...color } })).toThrow(ValidationError);
    const source = prepareImagePlanes({ color });
    expect(() => createDocument().image({ source, colorSpace: 'DeviceRGB' })).toThrow(ValidationError);
  });

  it('are told from copies, whose size could be changed, and from other values', () => {
    const plane = planeOf({ ...sized, components: 1 }, alpha);
    expect(isImagePlane(plane)).toBe(true);
    expect([{ ...plane }, { ...plane, width: 1 }, plane.run, undefined, null, 'ImagePlane'].map(isImagePlane)).toStrictEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('take clamped samples, and refuse samples that are not bytes', () => {
    const encoder = createImagePlaneEncoder({ width: 2, height: 1, components: 1 });
    expect(() => {
      // @ts-expect-error -- The type takes bytes.
      encoder.push(Uint16Array.of(1, 2));
    }).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
    encoder.push(Uint8ClampedArray.of(3, 4));
    expect(encoder.finish().run.byteLength).toBe(2);
  });
});
