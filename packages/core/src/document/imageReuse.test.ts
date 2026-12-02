import type { BufferedSavedPdf } from '../write/savedPdf.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { PrepareImageOptions } from './encodedImage.ts';
import type { ImageOptions, ImageSourceOptions } from './image.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pt } from '../length/length.ts';
import { pdfArray, pdfInteger, pdfName } from '../object/pdfObject.ts';

import { cmyk } from './color.ts';
import { createDocumentHandles } from './documentHandles.ts';
import { prepareImage } from './encodedImage.ts';
import { imageObject, softMaskObject } from './image.ts';
import { entry, pageResource, reload, streamBytes } from './inspectSaved.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { imageRecord } from './resourceRecord.ts';

const box = rect(pt(0), pt(0), pt(20), pt(20));

const noise = (length: number): Uint8Array => {
  let state = 73;
  return Uint8Array.from({ length }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 255;
  });
};

const longOptions = () =>
  ({
    width: 128,
    height: 128,
    colorSpace: 'DeviceRGB',
    bitsPerComponent: 8,
    samples: noise(128 * 128 * 3),
    softMask: { width: 128, height: 130, samples: noise(128 * 130) },
  }) satisfies ImageOptions;

const payloads = (saved: BufferedSavedPdf): ReadonlyArray<Uint8Array> => saved.chunks.filter(chunk => chunk.length >= 16_384);

const grayImage = { width: 2, height: 1, colorSpace: 'DeviceGray', bitsPerComponent: 8, samples: Uint8Array.of(23, 197) } as const;

const attachRaw = (options: ImageOptions) => createDocument().image(options);
const attachPrepared = (options: ImageOptions) => prepareImage({ ...options, components: 1 });

describe.each([
  ['document.image', attachRaw],
  ['prepareImage', attachPrepared],
] as const)('%s sample types', (_name, register) => {
  it.each([
    ['number array', [23, 197], 2],
    ['Uint16Array', new Uint16Array(1_048_577).fill(300), 2_097_154],
    ['Float32Array', Float32Array.of(1, 2), 2],
  ] as const)('rejects %s as image or soft-mask samples', (_kind, samples, width) => {
    const raw = { ...grayImage, width };
    Object.assign(raw, { samples });
    const masked = { ...grayImage, softMask: { width, height: 1, samples: grayImage.samples } };
    Object.assign(masked.softMask, { samples });
    for (const options of [raw, masked]) {
      const image = () => register(options);
      expect(image).toThrow(InvalidArgumentError);
      expect(image).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
    }
  });
});

describe('image registration', () => {
  it.each([
    ['Uint8Array', Uint8Array],
    ['Uint8ClampedArray', Uint8ClampedArray],
  ] as const)('reads %s image and soft-mask samples through their intrinsic views', (_name, ArrayType) => {
    const samples = Uint8Array.of(23, 197);
    const alpha = Uint8Array.of(159, 42);
    const input = new ArrayType([0, ...samples, 0]).subarray(1, 3);
    const mask = new ArrayType([0, ...alpha, 0]).subarray(1, 3);
    const subarray = () => new Uint8Array(samples.length);
    Object.assign(input, { subarray });
    Object.assign(mask, { subarray });
    const options = { ...grayImage, samples: input, softMask: { width: 2, height: 1, samples: mask } };
    for (const prepared of [false, true]) {
      const document = createDocument();
      const image = document.image(prepared ? { source: prepareImage({ ...options, components: 1 }), colorSpace: 'DeviceGray' } : options);
      document.addPage({ mediaBox: box }).draw(content => {
        content.image(image, [20, 0, 0, 20, 0, 0]);
      });
      const saved = reload(document.save());
      const written = pageResource(saved, 0, 'XObject', 'Im1');
      expect([streamBytes(written), streamBytes(entry(saved, written, 'SMask'))]).toStrictEqual([samples, alpha]);
    }
  });

  it('registers raw samples when source is undefined', () => {
    const document = createDocument();
    const options = { ...grayImage, source: undefined };
    const image = document.image(options);
    document.addPage({ mediaBox: box }).draw(content => {
      content.image(image, [20, 0, 0, 20, 0, 0]);
    });
    const saved = reload(document.save());
    expect(streamBytes(pageResource(saved, 0, 'XObject', 'Im1'))).toStrictEqual(grayImage.samples);
  });

  it.each(['width', 'height', 'samples', 'bitsPerComponent', 'softMask'] as const)('rejects a prepared source alongside the raw field %s', field => {
    const document = createDocument();
    const source = prepareImage({ ...grayImage, components: 1 });
    const options: ImageSourceOptions = { source, colorSpace: 'DeviceGray' };
    document.image(options);
    Object.assign(options, { [field]: undefined });
    const attach = () => document.image(options);
    expect(attach).toThrow(InvalidArgumentError);
    expect(attach).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
  });

  it('rejects an unknown raw image colour space', () => {
    const options: ImageOptions = { ...grayImage };
    Object.assign(options, { colorSpace: 'Lab' });
    const image = () => createDocument().image(options);
    expect(image).toThrow(ValidationError);
    expect(image).toThrow(expect.objectContaining({ reason: undefined }));
  });

  it('requires one component even when the packed stencil sample length matches', () => {
    const options: PrepareImageOptions = { width: 1, height: 1, bitsPerComponent: 1, components: 3, samples: Uint8Array.of(0x80) };
    const prepare = () => prepareImage(options);
    expect(prepare).toThrow(ValidationError);
    expect(prepare).toThrow(expect.objectContaining({ reason: undefined }));
  });
});

describe('encoded image reuse', () => {
  it('keeps the same encoded arrays for small images and soft masks', () => {
    const samples = Uint8Array.of(12, 34, 56, 78, 90, 123);
    const alpha = Uint8Array.of(0, 51, 153, 255);
    const expected = [deflateZlib(samples), deflateZlib(alpha)];
    const handles = createDocumentHandles({ fractionDigits: 5, asciiOnlyColorants: false });
    const image = handles.image({
      width: 2,
      height: 1,
      colorSpace: 'DeviceRGB',
      bitsPerComponent: 8,
      samples,
      softMask: { width: 1, height: 4, samples: alpha },
    });
    const record = imageRecord(handles.records, image);
    samples.fill(0);
    alpha.fill(0);
    if (record.softMask === undefined) {
      throw new Error('missing soft mask');
    }
    const first = [imageObject(record), softMaskObject(record.softMask)];
    const second = [imageObject(record), softMaskObject(record.softMask)];
    expect(first.map(object => (object.kind === 'stream' ? object.data : undefined))).toStrictEqual(expected);
    for (const [index, object] of second.entries()) {
      const previous = first[index];
      if (object.kind !== 'stream' || previous?.kind !== 'stream') {
        throw new Error('missing stream');
      }
      expect(object.data).toBe(previous.data);
    }
  });

  it.each(['preserve', 'generate'] as const)('reuses both payloads on repeated saves with objectStreams %s', objectStreams => {
    const document = createDocument();
    const image = document.image(longOptions());
    document.addPage({ mediaBox: box }).draw(content => {
      content.image(image, [20, 0, 0, 20, 0, 0]);
    });
    const first = document.save({ objectStreams });
    const second = document.save({ objectStreams });
    expect(second.toBytes()).toStrictEqual(first.toBytes());
    const previous = payloads(first);
    expect(previous).toHaveLength(2);
    expect(payloads(second)).toHaveLength(2);
    for (const [index, bytes] of payloads(second).entries()) {
      expect(bytes).toBe(previous[index]);
    }
  });

  it.each(['created', 'loaded'] as const)('writes one image object for repeated prepared attachments in a %s document', kind => {
    const blank = createDocument();
    blank.addPage({ mediaBox: box });
    const source = prepareImage({ ...grayImage, components: 1 });
    const write = (mode: 'once' | 'repeated' | 'separation' | 'raw') => {
      const document = kind === 'created' ? createDocument() : reload(blank.save());
      const image = mode === 'raw' ? document.image(grayImage) : document.image({ source, colorSpace: 'DeviceGray' });
      const secondSpace = mode === 'separation' ? document.separation({ name: 'Spot', alternate: cmyk(0, 1, 0, 0) }) : 'DeviceGray';
      const second = mode === 'once' ? image : mode === 'raw' ? document.image(grayImage) : document.image({ source, colorSpace: secondSpace });
      const draw = (content: ContentBuilder): void => {
        content.image(image, [10, 0, 0, 20, 0, 0]);
        content.image(second, [10, 0, 0, 20, 10, 0]);
      };
      if ('addPage' in document) {
        document.addPage({ mediaBox: box }).draw(draw);
      } else {
        document.page(0).appendContent(draw);
      }
      const saved = document.save();
      const size = reload(saved).structure.trailer.get(pdfName('Size').bytes);
      if (size?.kind !== 'integer') {
        throw new Error('missing trailer Size');
      }
      return { saved, size: size.value, image, second };
    };
    const once = write('once');
    const repeated = write('repeated');
    expect(repeated.size).toBe(once.size);
    expect(repeated.saved.toBytes()).toStrictEqual(once.saved.toBytes());
    expect(repeated.second).toBe(repeated.image);
    for (const mode of ['separation', 'raw'] as const) {
      const distinct = write(mode);
      expect(distinct.size).toBe(once.size + 1);
      expect(distinct.second).not.toBe(distinct.image);
    }
  });

  it.each(['created', 'loaded'] as const)('shares prepared payloads across two %s documents', kind => {
    const options = longOptions();
    const source = prepareImage({ ...options, components: 3 });
    options.samples.fill(0);
    options.softMask.samples.fill(0);
    expect([Object.isFrozen(source), Object.keys(source)]).toStrictEqual([true, ['kind']]);
    const empty = createDocument();
    empty.addPage({ mediaBox: box });
    const blank = empty.save().toBytes();
    const documents = [0, 1].map(() => (kind === 'created' ? createDocument() : loadDocument(blank)));
    const saves = documents.map(document => {
      const image = document.image({ source, colorSpace: 'DeviceRGB' });
      if ('addPage' in document) {
        document.addPage({ mediaBox: box }).draw(content => {
          content.image(image, [20, 0, 0, 20, 0, 0]);
        });
      } else {
        document.page(0).appendContent(content => {
          content.image(image, [20, 0, 0, 20, 0, 0]);
        });
      }
      return document.save();
    });
    const [first, second] = saves;
    if (first === undefined || second === undefined) {
      throw new Error('missing save');
    }
    expect(second.toBytes()).toStrictEqual(first.toBytes());
    const previous = [...first.chunks].filter(chunk => chunk.length >= 16_384);
    const next = [...second.chunks].filter(chunk => chunk.length >= 16_384);
    expect([previous.length, next.length]).toStrictEqual([2, 2]);
    for (const [index, bytes] of next.entries()) {
      expect(bytes.buffer).toBe(previous[index]?.buffer);
      expect(bytes).toStrictEqual(previous[index]);
    }
    const read = reload(first);
    const written = pageResource(read, 0, 'XObject', 'Im1');
    expect(streamBytes(written)).toStrictEqual(noise(128 * 128 * 3));
    expect(streamBytes(entry(read, written, 'SMask'))).toStrictEqual(noise(128 * 130));
  });

  it.each([
    ['DeviceGray', 1, 8, 3],
    ['DeviceRGB', 3, 8, 9],
    ['DeviceCMYK', 4, 8, 12],
    ['ImageMask', 1, 1, 1],
  ] as const)('writes the same complete PDF from raw and prepared %s samples', (colorSpace, components, bitsPerComponent, length) => {
    const samples = noise(length);
    const softMask = { width: 1, height: 2, samples: Uint8Array.of(63, 201) };
    const source = prepareImage({ width: 3, height: 1, components, bitsPerComponent, samples, softMask });
    const raw = createDocument();
    const prepared = createDocument();
    const options: ImageOptions =
      colorSpace === 'ImageMask'
        ? { width: 3, height: 1, colorSpace, bitsPerComponent: 1, samples, softMask }
        : { width: 3, height: 1, colorSpace, bitsPerComponent: 8, samples, softMask };
    const pairs = [
      [raw, raw.image(options)],
      [prepared, prepared.image({ source, colorSpace })],
    ] as const;
    for (const [document, image] of pairs) {
      document.addPage({ mediaBox: box }).draw(content => {
        content.image(image, [20, 0, 0, 20, 0, 0]);
      });
    }
    expect(prepared.save().toBytes()).toStrictEqual(raw.save().toBytes());
  });

  it("binds one prepared tint image to each document's own Separation", () => {
    const samples = Uint8Array.of(29, 173);
    const source = prepareImage({ width: 2, height: 1, components: 1, bitsPerComponent: 8, samples });
    for (const name of ['White', 'Varnish']) {
      const document = createDocument();
      const separation = document.separation({ name, alternate: cmyk(0, 0, 0, 0.2) });
      const image = document.image({ source, colorSpace: separation });
      document.addPage({ mediaBox: box }).draw(content => {
        content.image(image, [20, 0, 0, 20, 0, 0]);
      });
      const raw = createDocument();
      const rawImage = raw.image({
        width: 2,
        height: 1,
        colorSpace: raw.separation({ name, alternate: cmyk(0, 0, 0, 0.2) }),
        bitsPerComponent: 8,
        samples,
      });
      raw.addPage({ mediaBox: box }).draw(content => {
        content.image(rawImage, [20, 0, 0, 20, 0, 0]);
      });
      const savedBytes = document.save();
      expect(savedBytes.toBytes()).toStrictEqual(raw.save().toBytes());
      const saved = reload(savedBytes);
      const written = pageResource(saved, 0, 'XObject', 'Im1');
      expect(entry(saved, written, 'Decode')).toStrictEqual(pdfArray([pdfInteger(0), pdfInteger(1)]));
      expect(streamBytes(written)).toStrictEqual(samples);
      const foreign = createDocument();
      expect(() => foreign.image({ source, colorSpace: separation })).toThrow(ValidationError);
    }
  });

  it.each([
    { width: 0 },
    { height: 0 },
    { width: 1.5 },
    { height: -1 },
    { width: Number.MAX_SAFE_INTEGER + 1 },
    { samples: new Uint8Array(2) },
    { samples: new Uint8Array(4) },
    { components: 2 },
    { bitsPerComponent: 4 },
    { softMask: { width: 0, height: 1, samples: new Uint8Array() } },
    { softMask: { width: 2, height: 1, samples: new Uint8Array(1) } },
    { softMask: { width: 2, height: 1, samples: new Uint8Array(3) } },
  ])('rejects invalid prepared sample dimensions and layouts: %j', invalid => {
    const options: PrepareImageOptions = { width: 1, height: 1, components: 3, bitsPerComponent: 8, samples: new Uint8Array(3) };
    Object.assign(options, invalid);
    expect(() => prepareImage(options)).toThrow(ValidationError);
  });

  it.each([7, 8, 9])('validates packed stencil rows at width %s', width => {
    const length = Math.ceil(width / 8) * 2;
    const options: PrepareImageOptions = { width, height: 2, components: 1, bitsPerComponent: 1, samples: noise(length) };
    const source = prepareImage(options);
    const document = createDocument();
    const image = document.image({ source, colorSpace: 'ImageMask' });
    document.addPage({ mediaBox: box }).draw(content => {
      content.image(image, [20, 0, 0, 20, 0, 0]);
    });
    const saved = reload(document.save());
    expect(streamBytes(pageResource(saved, 0, 'XObject', 'Im1'))).toStrictEqual(options.samples);
    for (const delta of [-1, 1]) {
      expect(() => prepareImage({ ...options, samples: noise(length + delta) })).toThrow(ValidationError);
    }
  });

  it.each(['DeviceGray', 'DeviceCMYK', 'ImageMask'] as const)('rejects an RGB source bound to %s', colorSpace => {
    const source = prepareImage({ width: 1, height: 1, components: 3, bitsPerComponent: 8, samples: Uint8Array.of(1, 2, 3) });
    expect(() => createDocument().image({ source, colorSpace })).toThrow(ValidationError);
  });

  it('rejects forged prepared handles and stencil data bound as gray', () => {
    const source = prepareImage({ width: 1, height: 1, components: 1, bitsPerComponent: 1, samples: Uint8Array.of(0x80) });
    const document = createDocument();
    expect(() => document.image({ source, colorSpace: 'DeviceGray' })).toThrow(ValidationError);
    expect(() => document.image({ source: { kind: 'PreparedImage' }, colorSpace: 'DeviceGray' })).toThrow(ValidationError);
    const options: ImageSourceOptions = { source, colorSpace: 'ImageMask' };
    Object.assign(options, { colorSpace: 'Invalid' });
    expect(() => document.image(options)).toThrow(ValidationError);
  });
});
