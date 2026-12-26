import type { PrepareFlateImageOptions, PrepareImageLimits, PrepareJpegImageOptions } from './encodedImage.ts';
import type { ImageOptions, ImageSourceOptions, PrepareImageOptions } from './image.ts';

import { zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { decodeStream } from '../filter/decodeStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { dynamicBlock, lengths, zlib } from '../flate/testing/dynamicBlockFixture.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { pt } from '../length/length.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';

import { createDocumentHandles } from './documentHandles.ts';
import { prepareFlateImage, prepareJpegImage } from './encodedImage.ts';
import { imageObject, prepareImage, softMaskObject } from './image.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { imageRecord } from './resourceRecord.ts';
import { adobeSegment, blankImageJpeg, damagedImageJpeg, dnlImageJpeg, imageJpeg, jfifSegment, rgbImageJpeg } from './testing/encodedImageFixture.ts';
import { entry, pageResource, reload } from './testing/inspectSaved.ts';

const box = rect(pt(0), pt(0), pt(24), pt(24));
const gray = { width: 2, height: 2, colorSpace: 'DeviceGray', bitsPerComponent: 8 } as const;
const samples = Uint8Array.of(23, 197, 79, 143);
const flate = { width: 2, height: 2, components: 1, bitsPerComponent: 8, data: deflateZlib(samples) } as const;
const save = (options: ImageOptions | ImageSourceOptions) => {
  const document = createDocument();
  const image = document.image(options);
  document.addPage({ mediaBox: box }).draw(content => {
    content.image(image, [24, 0, 0, 24, 0, 0]);
  });
  return document.save();
};
const attach = (options: PrepareFlateImageOptions): ImageSourceOptions => ({ source: prepareFlateImage(options), colorSpace: 'DeviceGray' });
// The saved image stream, which must be the JPEG unchanged.
const passedThrough = (data: Uint8Array, components: 1 | 3 | 4, width = 8, height = 8): Uint8Array => {
  const source = prepareJpegImage({ width, height, components, bitsPerComponent: 8, data });
  const colorSpace = components === 1 ? 'DeviceGray' : components === 3 ? 'DeviceRGB' : 'DeviceCMYK';
  const image = pageResource(reload(save({ source, colorSpace })), 0, 'XObject', 'Im1');
  if (image.kind !== 'stream') {
    throw new Error('missing image');
  }
  return heldContiguousBytes(image.data);
};
const refusal = (data: Uint8Array, components: 1 | 3 | 4, reason: string, width = 8, height = 8): void => {
  for (const validateJpeg of [true, false]) {
    const run = () => prepareJpegImage({ width, height, components, bitsPerComponent: 8, data }, { validateJpeg });
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason }));
  }
};

// A literal 42 and then length 3 at distance 1 fill a 2 by 2 gray image with 42; the trees differ only in whether zlib's inflate accepts them.
const runOf42 = (distance: Array<number>, literal = lengths(258, { 42: 1, 256: 2, 257: 2 })): Uint8Array =>
  zlib(dynamicBlock(literal, distance, [42, [257, 0], 256]), Uint8Array.of(42, 42, 42, 42));

describe('encoded image', () => {
  it('writes the same complete PDF from raw and Flate samples, including an encoded soft mask', () => {
    const softMask = { width: 1, height: 3, samples: Uint8Array.of(51, 219, 97) };
    const raw = save({ ...gray, samples, softMask });
    const written = save(attach({ ...flate, softMask: { width: 1, height: 3, data: deflateZlib(softMask.samples), filter: 'FlateDecode' } }));
    expect(written.toBytes()).toStrictEqual(raw.toBytes());
  });

  it.each([3, 5])('rejects %s decoded bytes when four are declared', length => {
    {
      const run = () => save(attach({ ...flate, data: deflateZlib(new Uint8Array(length)) }));
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'image-data-length' }));
    }
  });

  it.each([1, 2, 10, 11, 12, 13, 14, 15])('accepts predictor %s and retains its exact stream', predictor => {
    // Two unequal rows; every PNG tag and TIFF horizontal difference has a distinct reconstruction.
    const inputs = [
      [0, 23, 197, 0, 79, 143],
      [1, 23, 174, 1, 79, 64],
      [2, 23, 197, 2, 56, 202],
      [3, 23, 186, 3, 68, 5],
      [4, 23, 174, 4, 56, 202],
      [1, 23, 174, 4, 56, 202],
    ];
    const predicted = predictor === 1 ? samples : predictor === 2 ? Uint8Array.of(23, 174, 79, 64) : Uint8Array.from(inputs[Math.min(predictor - 10, 5)] ?? []);
    const data = deflateZlib(predicted);
    const written = reload(save(attach({ ...flate, data, decodeParms: { predictor, columns: 2, colors: 1, bitsPerComponent: 8 } })));
    const image = pageResource(written, 0, 'XObject', 'Im1');
    if (image.kind !== 'stream') {
      throw new Error('missing image stream');
    }
    expect(heldContiguousBytes(image.data)).toStrictEqual(data);
    withOperation([], { maxProcessedBytes: 1000, maxImageBytes: 1000 }, () => {
      expect(
        decodeStream(image, {
          maxDecodedBytes: 4,
          meter: currentMeter(),
          warn: warning => {
            throw new Error(warning.code);
          },
        }),
      ).toStrictEqual(samples);
    });
  });

  it.each([0, 3, 9, 16, 255])('refuses undefined predictor %s', predictor => {
    const run = () => save(attach({ ...flate, data: deflateZlib(Uint8Array.of(0, 23, 197, 0, 79, 143)), decodeParms: { predictor, columns: 2 } }));
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
  });

  it('reports missing PNG row tags as a row-length mismatch', () => {
    const data = deflateZlib(samples);
    const run = () => save(attach({ ...flate, data, decodeParms: { predictor: 15, columns: 2 } }));
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'image-data-length' }));
  });

  it.each([
    { columns: 1, colors: 1, bitsPerComponent: 8 },
    { columns: 2, colors: 3, bitsPerComponent: 8 },
    { columns: 2, colors: 1, bitsPerComponent: 1 },
  ])('rejects a predictor layout that disagrees with the image: %j', decodeParms => {
    {
      const run = () => save(attach({ ...flate, decodeParms: { predictor: 12, ...decodeParms } }));
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'image-predictor-layout' }));
    }
  });

  it('rejects an extra PNG row tag even when the reconstructed byte count matches', () => {
    const data = deflateZlib(Uint8Array.of(0, 23, 197, 0, 79, 143, 0));
    {
      const run = () => save(attach({ ...flate, data, decodeParms: { predictor: 15, columns: 2 } }));
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'image-data-length' }));
    }
  });

  it.each([
    ['a literal/length code of two two-bit codes', runOf42([1], lengths(258, { 42: 2, 256: 2, 257: 2 }))],
    ['a distance code of one two-bit code', runOf42([2])],
  ])('refuses a zlib stream with %s, which zlib refuses as incomplete', (_, data) => {
    const run = () => prepareFlateImage({ ...flate, data });
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
  });

  it.each([
    ['a distance code of one one-bit code', runOf42([1])],
    ['a complete distance code of two one-bit codes', runOf42([1, 1])],
  ])('retains a zlib stream with %s unchanged', (_, data) => {
    const image = pageResource(reload(save(attach({ ...flate, data }))), 0, 'XObject', 'Im1');
    if (image.kind !== 'stream') {
      throw new Error('missing image stream');
    }
    expect(heldContiguousBytes(image.data)).toStrictEqual(data);
  });

  it.each(['checksum', 'truncated', 'tag', 'predictor'] as const)('rejects malformed Flate input: %s', kind => {
    const data = flate.data.slice();
    if (kind === 'checksum') {
      data[data.length - 1] = 0;
    }
    const options =
      kind === 'tag'
        ? { ...flate, data: deflateZlib(Uint8Array.of(5, 23, 197, 0, 79, 143)), decodeParms: { predictor: 15, columns: 2 } }
        : kind === 'predictor'
          ? { ...flate, decodeParms: { predictor: 3 } }
          : { ...flate, data: kind === 'truncated' ? data.subarray(0, 3) : data };
    {
      const run = () => save(attach(options));
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
    }
  });
});

describe('encoded image ownership and limits', () => {
  it('copies encoded image and mask arrays before returning', () => {
    const data = flate.data.slice();
    const mask = deflateZlib(Uint8Array.of(47, 201));
    const options = { ...flate, data, softMask: { width: 2, height: 1, filter: 'FlateDecode', data: mask } } as const;
    const expected = save(attach(options)).toBytes();
    const source = prepareFlateImage(options);
    data.fill(0);
    mask.fill(0);
    expect(save({ source, colorSpace: 'DeviceGray' }).toBytes()).toStrictEqual(expected);
  });

  it('retains an independent encoding and shares both stream arrays across attachments and writes', () => {
    const data = zlibSync(samples, { level: 0 });
    const alpha = Uint8Array.of(13, 109, 201);
    const maskData = zlibSync(alpha, { level: 0 });
    expect(data).not.toStrictEqual(deflateZlib(samples));
    const source = prepareFlateImage({ ...flate, data, softMask: { width: 3, height: 1, data: maskData, filter: 'FlateDecode' } });
    const records = [0, 1].map(() => {
      const handles = createDocumentHandles({ fractionDigits: 5, asciiOnlyColorants: false, object: () => pdfReference(3, 0) });
      return imageRecord(handles.records, handles.image({ source, colorSpace: 'DeviceGray' }));
    });
    const previous: Array<Uint8Array> = [];
    for (const record of records) {
      if (record.softMask === undefined) {
        throw new Error('missing mask');
      }
      for (let write = 0; write < 2; write++) {
        for (const [index, object] of [imageObject(record), softMaskObject(record.softMask)].entries()) {
          if (object.kind !== 'stream') {
            throw new Error('missing stream');
          }
          expect(object.data).toStrictEqual(index === 0 ? data : maskData);
          if (previous[index] === undefined) {
            previous[index] = heldContiguousBytes(object.data);
          }
          expect(object.data).toBe(previous[index]);
        }
      }
    }
  });

  it.each([1, 2, 15])('validates packed stencil rows with predictor %s', predictor => {
    const packed = Uint8Array.of(0xb3, 0x80, 0x69, 0);
    const predicted = predictor === 1 ? packed : predictor === 2 ? Uint8Array.of(0xea, 0, 0x5d, 0x80) : Uint8Array.of(0, 0xb3, 0x80, 0, 0x69, 0);
    const source = prepareFlateImage({
      width: 9,
      height: 2,
      components: 1,
      bitsPerComponent: 1,
      data: deflateZlib(predicted),
      decodeParms: { predictor, columns: 9, bitsPerComponent: 1 },
    });
    const written = reload(save({ source, colorSpace: 'ImageMask' }));
    const stream = pageResource(written, 0, 'XObject', 'Im1');
    if (stream.kind !== 'stream') {
      throw new Error('missing stencil');
    }
    withOperation([], { maxProcessedBytes: 1000, maxImageBytes: 1000 }, () => {
      expect(
        decodeStream(stream, {
          maxDecodedBytes: 4,
          meter: currentMeter(),
          warn: () => {
            throw new Error('unexpected warning');
          },
        }),
      ).toStrictEqual(packed);
    });
    expect(entry(written, stream, 'Decode')).toStrictEqual(pdfArray([pdfInteger(1), pdfInteger(0)]));
  });

  it('uses PDF predictor defaults and snapshots parameters', () => {
    const decodeParms = { predictor: 2 };
    const data = deflateZlib(samples);
    const source = prepareFlateImage({ width: 1, height: 4, components: 1, bitsPerComponent: 8, data, decodeParms });
    decodeParms.predictor = 3;
    const written = reload(save({ source, colorSpace: 'DeviceGray' }));
    const parms = entry(written, pageResource(written, 0, 'XObject', 'Im1'), 'DecodeParms');
    expect(['Predictor', 'Colors', 'BitsPerComponent', 'Columns'].map(key => entry(written, parms, key))).toStrictEqual([2, 1, 8, 1].map(pdfInteger));
  });

  it.each([null, 'predictor', { predictor: 1.5 }, { colors: 0 }, { columns: Number.POSITIVE_INFINITY }, { bitsPerComponent: 3 }])(
    'rejects invalid decode parameters %j',
    decodeParms => {
      const options: PrepareFlateImageOptions = { ...flate };
      Object.assign(options, { decodeParms });
      {
        const run = () => save(attach(options));
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
      }
    },
  );

  it.each([new Uint8ClampedArray([1, 2]), new Uint16Array([1, 2]), [1, 2]])('accepts Uint8Array and rejects an unsupported encoded array %j', data => {
    expect(prepareFlateImage(flate).kind).toBe('PreparedImage');
    const options: PrepareFlateImageOptions = { ...flate };
    Object.assign(options, { data });
    {
      const run = () => save(attach(options));
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
    }
  });

  it.each([{ maxDecodedBytes: -1 }, { maxProcessedBytes: 1.5 }, Object.assign({}, { validateJpeg: 'yes' })])('rejects invalid validation limits %j', limits => {
    {
      const input: PrepareImageLimits = {};
      Object.assign(input, limits);
      const run = () => prepareFlateImage(flate, input);
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
  });

  it.each(['maxRowBytes', 'maxCoefficientBytes', 'maxScans', 'maxDecodeSteps'] as const)(
    'rejects %s below 1 or fractional for Flate and JPEG input, and accepts 1 where no JPEG is validated',
    limit => {
      for (const value of [0, 1.5]) {
        const limits: PrepareImageLimits = {};
        Object.assign(limits, { [limit]: value });
        for (const run of [
          () => prepareFlateImage(flate, limits),
          () => prepareJpegImage({ width: 8, height: 8, components: 3, bitsPerComponent: 8, data: imageJpeg(3) }, limits),
        ]) {
          expect(run).toThrow(InvalidArgumentError);
          expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
        }
      }
      expect(save(attach(flate)).toBytes()).toStrictEqual(save({ source: prepareFlateImage(flate, { [limit]: 1 }), colorSpace: 'DeviceGray' }).toBytes());
    },
  );

  // As LoadOptions and the content limits read them, null takes the default.
  it.each(['validateJpeg', 'maxDecodedBytes', 'maxProcessedBytes', 'maxRowBytes', 'maxCoefficientBytes', 'maxScans', 'maxDecodeSteps'] as const)(
    'reads a %s of null as absent for Flate and JPEG input',
    field => {
      const limits: PrepareImageLimits = {};
      Object.assign(limits, { [field]: null });
      const jpeg = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data: imageJpeg(3, true) } as const;
      const written = (flateLimits: PrepareImageLimits, jpegLimits: PrepareImageLimits) => [
        save({ source: prepareFlateImage(flate, flateLimits), colorSpace: 'DeviceGray' }).toBytes(),
        save({ source: prepareJpegImage(jpeg, jpegLimits), colorSpace: 'DeviceRGB' }).toBytes(),
      ];
      expect(written(limits, limits)).toStrictEqual(written({}, {}));
      // A null validateJpeg validates, as the default does, so a JPEG whose scans are damaged is refused.
      const damaged = () => prepareJpegImage({ ...jpeg, data: damagedImageJpeg('ac') }, limits);
      expect(damaged).toThrow(InvalidArgumentError);
      expect(damaged).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
    },
  );

  it('counts the mask and main image against one validation budget', () => {
    const options: PrepareFlateImageOptions = { ...flate, softMask: { width: 2, height: 2, data: flate.data, filter: 'FlateDecode' } };
    const cost = 2 * (flate.data.length + samples.length);
    expect(prepareFlateImage(options, { maxProcessedBytes: cost }).kind).toBe('PreparedImage');
    {
      const run = () => prepareFlateImage(options, { maxProcessedBytes: cost - 1 });
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    }
    {
      const run = () => prepareFlateImage({ ...options, softMask: { width: 2, height: 3, data: flate.data, filter: 'FlateDecode' } });
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'image-data-length' }));
    }
  });

  it('attaches a prepared encoding without charging validation to a document', () => {
    const source = prepareFlateImage(flate);
    const document = createDocument();
    withOperation([document], { maxProcessedBytes: 0, maxImageBytes: 1000 }, () => {
      const image = document.image({ source, colorSpace: 'DeviceGray' });
      expect(image.kind).toBe('PdfImage');
      expect(currentMeter().used).toBe(0);
    });
    expect(document.save().toBytes()).toStrictEqual(document.save().toBytes());
  });

  it('returns the same unrecompressed payloads on two saves in each of two documents', () => {
    const bytes = Uint8Array.from({ length: 16_384 }, (_, index) => (index * 73 + 19) % 256);
    const data = zlibSync(bytes, { level: 0 });
    const source = prepareFlateImage({ width: 128, height: 128, components: 1, bitsPerComponent: 8, data });
    let previous: Uint8Array | undefined;
    for (let documentIndex = 0; documentIndex < 2; documentIndex++) {
      const document = createDocument();
      document.image({ source, colorSpace: 'DeviceGray' });
      for (let write = 0; write < 2; write++) {
        const payloads = document.save().chunks.filter(chunk => chunk.length >= 16_384);
        expect(payloads).toStrictEqual([data]);
        previous ??= payloads[0];
        expect(payloads[0]).toBe(previous);
      }
    }
  });

  it.each([1, 12])('bounds inflated and predicted output for predictor %s at the limit and one past it', predictor => {
    const data = predictor === 1 ? flate.data : deflateZlib(Uint8Array.of(2, 23, 197, 2, 56, 202));
    const options: PrepareFlateImageOptions = { ...flate, data, decodeParms: { predictor, columns: 2 } };
    const cost = data.length + (predictor === 1 ? 4 : 6 + 4);
    expect(prepareFlateImage(options, { maxDecodedBytes: 4, maxProcessedBytes: cost }).kind).toBe('PreparedImage');
    {
      const run = () => prepareFlateImage(options, { maxDecodedBytes: 3 });
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    }
    {
      const run = () => prepareFlateImage(options, { maxProcessedBytes: cost - 1 });
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    }
  });

  it('attaches to a loaded document independently of its decode limits', () => {
    const source = prepareFlateImage(flate, { maxDecodedBytes: 4 });
    const document = loadDocument(createDocument().save().toBytes(), { maxDecodedBytes: 1 });
    withOperation([document], { maxProcessedBytes: 0, maxImageBytes: 1000 }, () => {
      expect(document.image({ source, colorSpace: 'DeviceGray' }).kind).toBe('PdfImage');
      expect(currentMeter().used).toBe(0);
    });
  });

  it.each(['data', 'filter', 'decodeParms'] as const)('rejects %s alongside a prepared source or raw samples', field => {
    const source = prepareImage({ width: 2, height: 2, components: 1, bitsPerComponent: 8, samples });
    const options: ImageSourceOptions = { source, colorSpace: 'DeviceGray' };
    Object.assign(options, { [field]: undefined });
    {
      const run = () => save(options);
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
    const raw = { ...gray, samples };
    Object.assign(raw, { [field]: undefined });
    {
      const run = () => createDocument().image(raw);
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
  });
});

describe('JPEG image registration', () => {
  it('checks JPEG decoded-size and encoded-byte budgets at the boundary', () => {
    const data = imageJpeg(3);
    const options: PrepareJpegImageOptions = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data };
    expect(prepareJpegImage(options, { maxDecodedBytes: 192, maxProcessedBytes: data.length + 3 }).kind).toBe('PreparedImage');
    {
      const run = () => prepareJpegImage(options, { maxDecodedBytes: 191 });
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    }
    {
      const run = () => prepareJpegImage(options, { maxProcessedBytes: data.length + 2 });
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    }
  });

  it('refuses progressive output past the processed-bytes budget before it allocates coefficients', () => {
    // A progressive frame is validated at full scale, 8 by 8 by 3 bytes; a coefficient limit of 1 byte shows whether the scans were reached.
    const data = imageJpeg(3, true);
    const options: PrepareJpegImageOptions = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data };
    const over = () => prepareJpegImage(options, { maxProcessedBytes: data.length + 191, maxCoefficientBytes: 1 });
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    const fits = () => prepareJpegImage(options, { maxProcessedBytes: data.length + 192, maxCoefficientBytes: 1 });
    expect(fits).toThrow(ResourceLimitError);
    expect(fits).toThrow(expect.objectContaining({ reason: 'max-coefficient-bytes' }));
  });

  it.each([1, 3, 4] as const)('preserves baseline and progressive JPEG streams with %s components', components => {
    for (const progressive of [false, true]) {
      for (const adobe of [false, true]) {
        const data = imageJpeg(components, progressive, adobe);
        const colorSpace = components === 1 ? 'DeviceGray' : components === 3 ? 'DeviceRGB' : 'DeviceCMYK';
        const source = prepareJpegImage({ width: 8, height: 8, components, bitsPerComponent: 8, data });
        const written = reload(save({ source, colorSpace }));
        expect([written.structure.headerVersion, written.catalog().get(pdfName('Version').bytes)]).toStrictEqual(['1.7', undefined]);
        const image = pageResource(written, 0, 'XObject', 'Im1');
        if (image.kind !== 'stream') {
          throw new Error('missing JPEG image');
        }
        expect(heldContiguousBytes(image.data)).toStrictEqual(data);
        expect(entry(written, image, 'Filter')).toStrictEqual(pdfName('DCTDecode'));
        expect(image.dictionary.get(pdfName('Decode').bytes)).toStrictEqual(
          components === 4 && adobe ? pdfArray([1, 0, 1, 0, 1, 0, 1, 0].map(pdfInteger)) : undefined,
        );
      }
    }
  });

  it.each([{ width: 7 }, { height: 9 }, { components: 1 }, { components: 4 }] as const)(
    'rejects a declaration inconsistent with the JPEG frame: %j',
    change => {
      const options: PrepareJpegImageOptions = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data: imageJpeg(3), ...change };
      {
        const run = () => prepareJpegImage(options);
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'image-jpeg-layout' }));
      }
    },
  );

  it('rejects JPEG stencil data and truncated headers', () => {
    {
      const options = { width: 8, height: 8, components: 1, bitsPerComponent: 8, data: imageJpeg(1) } as const;
      Object.assign(options, { bitsPerComponent: 1 });
      const run = () => prepareJpegImage(options);
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'image-jpeg-layout' }));
    }
    {
      const run = () => prepareJpegImage({ ...flate, data: Uint8Array.of(255, 216, 255) });
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
    }
  });

  it('accepts an encoded gray JPEG soft mask', () => {
    const data = imageJpeg(1);
    const written = reload(save(attach({ ...flate, softMask: { width: 8, height: 8, data, filter: 'DCTDecode' } })));
    const mask = entry(written, pageResource(written, 0, 'XObject', 'Im1'), 'SMask');
    if (mask.kind !== 'stream') {
      throw new Error('missing mask');
    }
    expect(heldContiguousBytes(mask.data)).toStrictEqual(data);
    expect(entry(written, mask, 'Filter')).toStrictEqual(pdfName('DCTDecode'));
    expect([...decodeJpeg(data).rows()].flatMap(row => [...row])).toStrictEqual(Array.from({ length: 64 }, () => 32));
  });
});

describe('JPEG pass-through validation', () => {
  const options = { width: 8, height: 8, components: 3, bitsPerComponent: 8 } as const;

  it.each([0, 8, 16])('refuses DNL even with SOF height %s', height => {
    for (const validateJpeg of [true, false]) {
      const run = () => prepareJpegImage({ ...options, data: dnlImageJpeg(height) }, { validateJpeg });
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'image-jpeg-dnl' }));
    }
  });

  it('refuses RGB component labels without Adobe APP14', () => {
    for (const validateJpeg of [true, false]) {
      const run = () => prepareJpegImage({ ...options, data: rgbImageJpeg(false) }, { validateJpeg });
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'image-jpeg-color-transform' }));
    }
    const source = prepareJpegImage({ ...options, data: rgbImageJpeg(true) });
    const written = reload(save({ source, colorSpace: 'DeviceRGB' }));
    const image = pageResource(written, 0, 'XObject', 'Im1');
    if (image.kind !== 'stream') {
      throw new Error('missing image');
    }
    expect(heldContiguousBytes(image.data)).toStrictEqual(rgbImageJpeg(true));
  });

  it.each(['cut', 'codes', 'dc', 'ac'] as const)('refuses damaged %s entropy data with an intact EOI', kind => {
    const run = () => prepareJpegImage({ ...options, data: damagedImageJpeg(kind) });
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
    const data = damagedImageJpeg(kind);
    const source = prepareJpegImage({ ...options, data }, { validateJpeg: false });
    const image = pageResource(reload(save({ source, colorSpace: 'DeviceRGB' })), 0, 'XObject', 'Im1');
    if (image.kind !== 'stream') {
      throw new Error('missing image');
    }
    expect(heldContiguousBytes(image.data)).toStrictEqual(data);
  });

  it('refuses a DC table value above 11 that the scan never codes, with validation on and off', () => {
    const data = imageJpeg(3);
    // The DC table lists categories 0 to 11 in order after its selector and 16 counts; the scan codes only categories 5 and 7, so category 9 is unused.
    const table = data.findIndex((value, index) => value === 0xc4 && data[index - 1] === 0xff);
    const offset = table + 3 + 1 + 16 + 9;
    expect(data[offset]).toBe(9);
    data[offset] = 53;
    for (const validateJpeg of [true, false]) {
      const run = () => prepareJpegImage({ ...options, data }, { validateJpeg });
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
    }
  });

  it('refuses a frame wider or taller than 65,500 pixels, the largest libjpeg decodes', () => {
    // 65,500 and 65,501 samples both take 8,188 data units, so each pair differs only in its SOF.
    for (const [width, height] of [
      [65_500, 1],
      [1, 65_500],
    ] as const) {
      const data = blankImageJpeg({ width, height, sampling: [0x11] });
      expect(passedThrough(data, 1, width, height)).toStrictEqual(data);
    }
    for (const [width, height] of [
      [65_501, 1],
      [1, 65_501],
    ] as const) {
      refusal(blankImageJpeg({ width, height, sampling: [0x11] }), 1, 'image-jpeg-dimensions', width, height);
    }
  });

  it.each([
    [65_501, 'image-jpeg-dimensions'],
    [65_500, 'image-jpeg-dnl'],
  ] as const)('measures a DNL height of %s against 65,500 pixels before refusing DNL', (height, reason) => {
    for (const validateJpeg of [true, false]) {
      const data = blankImageJpeg({ width: 8, height, sampling: [0x11], dnl: true });
      const run = () => prepareJpegImage({ width: 8, height, components: 1, bitsPerComponent: 8, data }, { validateJpeg });
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason }));
    }
  });

  it('refuses a JFIF segment of a major version other than 1, wherever it is', () => {
    const colour = [0x11, 0x11, 0x11];
    for (const data of [
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(1)] }),
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(1)], between: [jfifSegment(1)] }),
      // libjpeg reads the version only from a segment that holds all 14 bytes of fixed fields.
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(1), jfifSegment(2, 13)] }),
    ]) {
      expect(passedThrough(data, 3)).toStrictEqual(data);
    }
    for (const data of [
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(0)] }),
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(2)] }),
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(1), jfifSegment(2)] }),
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(1)], between: [jfifSegment(2)] }),
      // A later segment of version 1 leaves the earlier one refused.
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(2), jfifSegment(1)] }),
      blankImageJpeg({ width: 8, height: 8, sampling: colour, before: [jfifSegment(2)], between: [jfifSegment(1)] }),
    ]) {
      refusal(data, 3, 'image-jpeg-jfif-version');
    }
  });

  it('refuses Adobe transform 1, YCbCr, on four components, the only flag libjpeg warns about that the decoder accepts', () => {
    const four = [0x11, 0x11, 0x11, 0x11];
    for (const [data, components] of [
      [blankImageJpeg({ width: 8, height: 8, sampling: four, before: [adobeSegment(0)] }), 4],
      [blankImageJpeg({ width: 8, height: 8, sampling: four, before: [adobeSegment(2)] }), 4],
      // The flag of the last APP14 segment before the first scan decides.
      [blankImageJpeg({ width: 8, height: 8, sampling: four, before: [adobeSegment(1), adobeSegment(2)] }), 4],
      [blankImageJpeg({ width: 8, height: 8, sampling: four, before: [adobeSegment(0)], between: [adobeSegment(1)] }), 4],
      [blankImageJpeg({ width: 8, height: 8, sampling: [0x11, 0x11, 0x11], before: [adobeSegment(1)] }), 3],
    ] as const) {
      expect(passedThrough(data, components)).toStrictEqual(data);
    }
    refusal(blankImageJpeg({ width: 8, height: 8, sampling: four, before: [adobeSegment(1)] }), 4, 'image-jpeg-color-transform');
    refusal(blankImageJpeg({ width: 8, height: 8, sampling: four, before: [adobeSegment(2), adobeSegment(1)] }), 4, 'image-jpeg-color-transform');
  });

  it('refuses sampling factors that do not divide the largest factor of their direction', () => {
    for (const [sampling, width, height] of [
      [[0x21, 0x11, 0x11], 16, 8],
      [[0x31, 0x11, 0x11], 24, 8],
      [[0x41, 0x21, 0x11], 32, 8],
      [[0x22, 0x21, 0x12], 16, 16],
      [[0x11, 0x21, 0x11], 16, 8],
    ] as const) {
      const data = blankImageJpeg({ width, height, sampling });
      expect(passedThrough(data, 3, width, height)).toStrictEqual(data);
    }
    for (const [sampling, width, height] of [
      [[0x31, 0x21, 0x11], 24, 8],
      [[0x11, 0x21, 0x31], 24, 8],
      [[0x13, 0x12, 0x11], 8, 24],
      [[0x23, 0x12, 0x11], 16, 24],
    ] as const) {
      refusal(blankImageJpeg({ width, height, sampling }), 3, 'image-jpeg-sampling', width, height);
    }
  });

  it.each([
    ['garbage', Uint8Array.of(1, 2, 3, 4)],
    ['second image', imageJpeg(1)],
  ] as const)('refuses %s after the first JPEG EOI', (_, suffix) => {
    const run = () => prepareJpegImage({ ...options, data: Uint8Array.from([...imageJpeg(3), ...suffix]) });
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'image-jpeg-trailing-data' }));
  });
});

describe('image input boundaries', () => {
  it('requires encoded data to be prepared before attaching it', () => {
    const options: ImageOptions = { ...gray, samples };
    Reflect.deleteProperty(options, 'samples');
    Object.assign(options, { data: flate.data, filter: 'FlateDecode' });
    const run = () => createDocument().image(options);
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
  });

  it('refuses encoded image or mask data in prepareImage, which takes raw samples only', () => {
    const image: PrepareImageOptions = { width: 2, height: 2, components: 1, bitsPerComponent: 8, samples };
    Reflect.deleteProperty(image, 'samples');
    Object.assign(image, { data: flate.data, filter: 'FlateDecode' });
    const masked: PrepareImageOptions = { width: 2, height: 2, components: 1, bitsPerComponent: 8, samples };
    Object.assign(masked, { softMask: { width: 2, height: 2, data: flate.data, filter: 'FlateDecode' } });
    for (const options of [image, masked]) {
      const run = () => prepareImage(options);
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
    // The same encoded mask is accepted beside encoded image data.
    expect(save(attach({ ...flate, softMask: { width: 2, height: 2, data: flate.data, filter: 'FlateDecode' } })).toBytes()).toStrictEqual(
      save({ source: prepareImage({ ...masked, softMask: { width: 2, height: 2, samples } }), colorSpace: 'DeviceGray' }).toBytes(),
    );
  });

  it.each([
    ['filter', 'FlateDecode'],
    ['filter', 'DCTDecode'],
    ['filter', undefined],
    ['samples', samples],
  ] as const)('refuses %s %j on the image of an encoded preparation function, which names the filter itself', (field, value) => {
    const flateOptions: PrepareFlateImageOptions = { ...flate };
    const jpegOptions: PrepareJpegImageOptions = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data: imageJpeg(3) };
    for (const options of [flateOptions, jpegOptions]) {
      Object.assign(options, { [field]: value });
    }
    for (const run of [() => prepareFlateImage(flateOptions), () => prepareJpegImage(jpegOptions)]) {
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
    }
  });

  it('applies coefficient limits to JPEG validation but not trusted headers', () => {
    const options = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data: imageJpeg(3, true) } as const;
    const limits: PrepareImageLimits = {};
    Object.assign(limits, { maxCoefficientBytes: 383 });
    const run = () => prepareJpegImage(options, limits);
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'max-coefficient-bytes' }));
    Object.assign(limits, { maxCoefficientBytes: 384 });
    const source = prepareJpegImage(options, limits);
    Object.assign(limits, { maxCoefficientBytes: 1, validateJpeg: false });
    expect(save({ source: prepareJpegImage(options, limits), colorSpace: 'DeviceRGB' }).toBytes()).toStrictEqual(
      save({ source, colorSpace: 'DeviceRGB' }).toBytes(),
    );
  });
  it.each([false, true])('checks JPEG row and decoded output budgets at the scale that validates progressive=%s', progressive => {
    const data = imageJpeg(3, progressive);
    const options = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data } as const;
    const rowBytes = progressive ? 216 : 6;
    const outputBytes = progressive ? 192 : 3;
    const source = prepareJpegImage(options, { maxRowBytes: rowBytes, maxProcessedBytes: data.length + outputBytes });
    expect(save({ source, colorSpace: 'DeviceRGB' }).toBytes()).toStrictEqual(save({ source: prepareJpegImage(options), colorSpace: 'DeviceRGB' }).toBytes());
    for (const limits of [{ maxRowBytes: rowBytes - 1 }, { maxProcessedBytes: data.length + outputBytes - 1 }]) {
      const run = () => prepareJpegImage(options, limits);
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'maxRowBytes' in limits ? 'max-row-bytes' : 'max-processed-bytes' }));
    }
  });

  it('bounds JPEG scan count and entropy decoding work', () => {
    const data = damagedImageJpeg('ac');
    data[data.length - 3] = 0x7f;
    const options = { width: 8, height: 8, components: 3, bitsPerComponent: 8, data } as const;
    const source = prepareJpegImage(options, { maxScans: 2 });
    expect(save({ source, colorSpace: 'DeviceRGB' }).toBytes()).toStrictEqual(save({ source: prepareJpegImage(options), colorSpace: 'DeviceRGB' }).toBytes());
    const scans = () => prepareJpegImage(options, { maxScans: 1 });
    expect(scans).toThrow(ResourceLimitError);
    expect(scans).toThrow(expect.objectContaining({ reason: 'max-scans' }));
    const sequential = imageJpeg(3);
    // Three blocks of 64 coefficients plus every entropy-coded byte; the SOS segment and EOI occupy 16 bytes.
    const steps = 3 * 64 + sequential.length - sequential.findIndex((value, index) => value === 0xff && sequential[index + 1] === 0xda) - 16;
    const checked = prepareJpegImage({ ...options, data: sequential }, { maxDecodeSteps: steps });
    expect(save({ source: checked, colorSpace: 'DeviceRGB' }).toBytes()).toStrictEqual(
      save({ source: prepareJpegImage({ ...options, data: sequential }), colorSpace: 'DeviceRGB' }).toBytes(),
    );
    const work = () => prepareJpegImage({ ...options, data: sequential }, { maxDecodeSteps: steps - 1 });
    expect(work).toThrow(ResourceLimitError);
    expect(work).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
  });
});
