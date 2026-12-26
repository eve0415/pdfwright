import type { PdfObject } from '../object/pdfObject.ts';
import type { SavedPdf, StreamedSavedPdf } from '../write/savedPdf.ts';

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { magick, runChecked, runQpdf } from '../../../../scripts/readerOracle.ts';
import { createColorTransform } from '../color/createColorTransform.ts';
import { compareDocuments } from '../compare/compareDocuments.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData as decodedDataRaw } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { checkPdfX4 } from '../pdfx/checkPdfX4.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertImages as convertImagesRaw } from './convertImages.ts';
import { convertToCmyk } from './convertToCmyk.ts';
import { convertImageRow, readImageSample } from './imageRows.ts';
import { jpxColorFamily } from './jpxColor.ts';
import { rewritePageColors as rewritePageColorsRaw } from './rewritePage.ts';

const convertImages = inOperationOf(convertImagesRaw);
const decodedData = inOperationOf(decodedDataRaw);
const rewritePageColors = inOperationOf(rewritePageColorsRaw);

const fixture = async (name: string): Promise<Uint8Array> =>
  Uint8Array.from(await readFile(new URL(`../../../../tests/fixtures/icc/${name}`, import.meta.url)));
const source = parseIccProfile(await fixture('sRGB.icm'));
const destination = parseIccProfile(await fixture('fogra28l.icc'));
const displayP3 = parseIccProfile(await fixture('DisplayP3-v4.icc'));
const pixels = Uint8Array.of(0, 0, 0, 255, 128, 64);

const jpegFixture = async (): Promise<Uint8Array> =>
  magick(['ppm:-', '-sampling-factor', '1x1,1x1,1x1', '-quality', '90', 'jpeg:-'], Uint8Array.of(...new TextEncoder().encode('P6\n2 1\n255\n'), ...pixels));
const progressiveJpegFixture = async (): Promise<Uint8Array> =>
  magick(
    ['ppm:-', '-sampling-factor', '1x1,1x1,1x1', '-interlace', 'JPEG', '-quality', '90', 'jpeg:-'],
    Uint8Array.of(...new TextEncoder().encode('P6\n2 1\n255\n'), ...pixels),
  );
// jpegtran rewrites a progressive file as a sequential one with the same coefficients, so decoding it gives the samples libjpeg's transcode defines.
const sequentialTranscode = async (jpeg: Uint8Array): Promise<Uint8Array> => {
  const { stdout, stderr } = await runChecked('jpegtran', [], jpeg);
  expect(stderr).toBe('');
  return stdout;
};
const grayJpegFixture = async (): Promise<Uint8Array> =>
  magick(['pgm:-', '-quality', '90', 'jpeg:-'], Uint8Array.of(...new TextEncoder().encode('P5\n2 1\n255\n'), 0, 200));
const cmykJpegFixture = async (): Promise<Uint8Array> =>
  magick(['ppm:-', '-colorspace', 'CMYK', '-quality', '90', 'jpeg:-'], Uint8Array.of(...new TextEncoder().encode('P6\n2 1\n255\n'), ...pixels));

const jpegSegment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [
  255,
  marker,
  Math.floor((payload.length + 2) / 256),
  (payload.length + 2) % 256,
  ...payload,
];

const largeZeroJpeg = (): Uint8Array => {
  const huffman = (selector: number): Array<number> => jpegSegment(0xc4, [selector, 1, ...Array.from({ length: 15 }, () => 0), 0]);
  const entropy = new Uint8Array(49_152);
  return Uint8Array.from([
    255,
    0xd8,
    ...jpegSegment(0xdb, [0, ...Array.from({ length: 64 }, () => 1)]),
    ...huffman(0),
    ...huffman(0x10),
    ...jpegSegment(0xc0, [8, 4, 0, 32, 0, 3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0]),
    ...jpegSegment(0xda, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]),
    ...entropy,
    255,
    0xd9,
  ]);
};

const streamed = (saved: SavedPdf): StreamedSavedPdf => {
  if (saved.kind !== 'streamed') {
    throw new Error('expected a streamed save');
  }
  return saved;
};

const qpdfCheck = async (chunks: ReadonlyArray<Uint8Array>): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-image-'));
  try {
    const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const file = path.join(directory, 'converted.pdf');
    await writeFile(file, bytes);
    // runQpdf rejects unless qpdf exits 0; exit 3 is how it reports a file it had to warn about or recover.
    const check = await runQpdf(['--check', file]);
    expect(`${check.stdout}${check.stderr}`).not.toMatch(/warning|recover|error:/iu);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

interface ImagePdfOptions {
  readonly width?: number;
  readonly height?: number;
  readonly bits?: number;
  readonly colorSpace?: string;
  readonly decode?: string;
  readonly mask?: string;
  readonly decodeParms?: string;
  readonly intent?: string;
  readonly pageContent?: string;
  readonly objects?: ReadonlyArray<{ readonly number: number; readonly body: string }>;
  readonly pageResources?: string;
}

const twoImages = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</XObject<</Im 5 0 R>>>>>>' },
      { number: 4, body: streamBody('', '/Im Do') },
      { number: 5, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode', 'jpeg') },
      { number: 6, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 7 0 R/Resources<</XObject<</Im 8 0 R>>>>>>' },
      { number: 7, body: streamBody('', '/Im Do') },
      { number: 8, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode', 'jpeg') },
    ],
    trailer: '/Root 1 0 R',
  },
]);

const imageDictionary = (filter: string, options?: ImagePdfOptions): string => {
  const colorSpace = options?.colorSpace === '' ? '' : `/ColorSpace${options?.colorSpace ?? '/DeviceRGB'}`;
  return `/Type/XObject/Subtype/Image/Width ${String(options?.width ?? 2)}/Height ${String(options?.height ?? 1)}/BitsPerComponent ${String(options?.bits ?? 8)}${colorSpace}/Filter${filter.startsWith('[') ? '' : '/'}${filter}${options?.decode ?? ''}${options?.mask ?? ''}${options?.decodeParms ?? ''}${options?.intent ?? ''}`;
};

const imagePdf = (filter: string, data: Uint8Array, options?: ImagePdfOptions): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</XObject<</Im 5 0 R>>${options?.pageResources ?? ''}>>>>`,
        },
        { number: 4, body: streamBody('', options?.pageContent ?? '/Im Do') },
        {
          number: 5,
          body: streamBody(imageDictionary(filter, options), latin1Text(data)),
        },
        ...(options?.objects ?? []),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const jp2Color = (enumeration: number): Uint8Array =>
  Uint8Array.of(
    0,
    0,
    0,
    12,
    0x6a,
    0x50,
    0x20,
    0x20,
    0x0d,
    0x0a,
    0x87,
    0x0a,
    0,
    0,
    0,
    23,
    0x6a,
    0x70,
    0x32,
    0x68,
    0,
    0,
    0,
    15,
    0x63,
    0x6f,
    0x6c,
    0x72,
    1,
    0,
    0,
    0,
    0,
    0,
    enumeration,
  );

const be32 = (value: number): Array<number> => [
  Math.floor(value / 16_777_216) % 256,
  Math.floor(value / 65_536) % 256,
  Math.floor(value / 256) % 256,
  value % 256,
];
const joined = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
};
const jp2Box = (name: string, payload: Uint8Array): Uint8Array => {
  const nameBytes = Array.from({ length: name.length }, (_, index) => name.codePointAt(index) ?? 0);
  return joined([Uint8Array.of(...be32(payload.length + 8), ...nameBytes), payload]);
};
const jp2Icc = (profile: Uint8Array): Uint8Array => {
  const signature = jp2Color(16).subarray(0, 12);
  const colr = jp2Box('colr', joined([Uint8Array.of(2, 0, 0), profile]));
  const header = jp2Box('jp2h', colr);
  return joined([signature, header]);
};

const DEFAULT_TRANSFORM = { intent: 'relativeColorimetric', blackPointCompensation: true } as const;
const rgbRow = (rgb: ArrayLike<number>, intent: 'relativeColorimetric' | 'perceptual' = 'relativeColorimetric'): Uint8Array => {
  const output = new Uint8Array((rgb.length / 3) * 4);
  createColorTransform({ kind: 'icc', profile: source }, destination, { ...DEFAULT_TRANSFORM, intent }).convertRow8(
    Uint8Array.from(rgb),
    output,
    rgb.length / 3,
  );
  return output;
};
const convertOptions = { sourceRgbProfile: source, outputProfile: destination };

// ICC.1:2022, 7.2.2: the header's size field counts the whole profile, so the padding is part of the profile.
const profileOf = (length: number): string => {
  const bytes = new Uint8Array(length);
  bytes.set(source.bytes);
  new DataView(bytes.buffer).setUint32(0, length);
  return latin1Text(bytes);
};

// The error `run` throws, so that its class and message can be checked apart; a thrown non-Error is wrapped so that the class check fails on it.
const thrownBy = (run: () => void): Error | undefined => {
  try {
    run();
  } catch (error: unknown) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return undefined;
};

const keyed = (bound: number): ReturnType<typeof loadDocument> =>
  loadDocument(imagePdf('FlateDecode', deflateZlib(pixels), { mask: `/Mask[0 ${String(bound)} 0 0 0 0]` }));

const withProfile = (length: number): Uint8Array =>
  imagePdf('DCTDecode', Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), {
    pageResources: '/ColorSpace<</DefaultRGB[/ICCBased 6 0 R]>>',
    objects: [{ number: 6, body: streamBody('/N 3', profileOf(length)) }],
  });

const imageStream = (value: PdfObject): Extract<PdfObject, { kind: 'stream' }> => {
  if (value.kind !== 'stream') {
    throw new Error('image is missing');
  }
  return value;
};

const dictionaryValue = (value: PdfObject): Extract<PdfObject, { kind: 'dictionary' }> => {
  if (value.kind !== 'dictionary') {
    throw new Error('expected dictionary');
  }
  return value;
};

const imageColorFamily = (document: ReturnType<typeof loadDocument>, number: number): string => {
  const image = imageStream(document.get(pdfReference(number, 0)));
  const colorSpace = image.dictionary.get(pdfName('ColorSpace').bytes);
  if (colorSpace?.kind !== 'array' || colorSpace.items[0]?.kind !== 'name') {
    throw new Error('image has no array colour space');
  }
  return new TextDecoder('latin1').decode(colorSpace.items[0].bytes);
};

const embeddedProfile = (document: ReturnType<typeof loadDocument>, imageNumber: number): Uint8Array => {
  const image = imageStream(document.get(pdfReference(imageNumber, 0)));
  const space = image.dictionary.get(pdfName('ColorSpace').bytes);
  if (space?.kind !== 'array') {
    throw new Error('image is not ICCBased');
  }
  const [, reference] = space.items;
  if (reference?.kind !== 'reference') {
    throw new Error('ICC profile is missing');
  }
  return heldContiguousBytes(imageStream(document.get(reference)).data);
};

const imageData = (document: ReturnType<typeof loadDocument>): Uint8Array => {
  const image = imageStream(document.get(pdfReference(5, 0)));
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('image is missing');
  }
  const data = decodedData(internals, image);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return data;
};

const namedImage = (document: ReturnType<typeof loadDocument>, name: string): Extract<PdfObject, { kind: 'stream' }> => {
  const xobjects = document.page(0).resources().get(pdfName('XObject').bytes);
  if (xobjects?.kind !== 'dictionary') {
    throw new Error('page XObjects are missing');
  }
  const reference = xobjects.entries.get(pdfName(name).bytes);
  if (reference?.kind !== 'reference') {
    throw new Error('inline image XObject is missing');
  }
  return imageStream(document.get(reference));
};

const stencilData = (document: ReturnType<typeof loadDocument>): Uint8Array => {
  const image = imageStream(document.get(pdfReference(5, 0)));
  const mask = image.dictionary.get(pdfName('Mask').bytes);
  if (mask?.kind !== 'reference') {
    throw new Error('missing explicit mask');
  }
  const stencil = imageStream(document.get(mask));
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('missing document internals');
  }
  const data = decodedData(internals, stencil);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return data;
};

describe('image colour conversion', () => {
  it('converts Flate RGB samples by row and writes CMYK samples', () => {
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(pixels)));
    const report = convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Uint8Array(8);
    transform.convertRow8(pixels, expected, 2);
    const image = imageStream(document.get(pdfReference(5, 0)));
    expect(report.converted).toBe(1);
    expect(image.dictionary.get(pdfName('ColorSpace').bytes)).toStrictEqual(pdfName('DeviceCMYK'));
    expect(imageData(document)).toStrictEqual(expected);
  });

  it('rejects an image whose decoded data is shorter than its dimensions', () => {
    const compressed = deflateZlib(new Uint8Array());
    const document = loadDocument(imagePdf('FlateDecode', compressed, { width: 10_000, height: 10_000 }));
    expect(() => {
      convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    }).toThrow(ValidationError);
    expect(document.save().mode).toBe('incremental');
  });

  it('streams converted image data above the former in-memory ceiling', async () => {
    const compressed = deflateZlib(new Uint8Array(1024 * 1024 * 3));
    const document = loadDocument(imagePdf('FlateDecode', compressed, { width: 1024, height: 1024 }));
    expect(convertImages(document, { sourceRgbProfile: source, outputProfile: destination }).converted).toBe(1);
    const saved = streamed(document.save());
    const chunks: Array<Uint8Array> = [];
    for await (const chunk of saved.toStream()) {
      chunks.push(chunk);
    }
    expect(saved.measureByteLength()).toBe(chunks.reduce((total, chunk) => total + chunk.length, 0));
    const reloaded = loadDocument(chunks);
    await qpdfCheck(chunks);
    expect(imageData(reloaded)).toHaveLength(1024 * 1024 * 4);
    expect(compareDocuments(document, reloaded, { include: ['resources'] }).differences).toStrictEqual([]);
    const image = imageStream(reloaded.get(pdfReference(5, 0)));
    expect(image.dictionary.get(pdfName('Length').bytes)?.kind).toBe('reference');
  });

  it('uses image Intent unless the caller fixes the conversion intent', () => {
    const compressed = deflateZlib(pixels);
    const relative = loadDocument(imagePdf('FlateDecode', compressed));
    const perceptual = loadDocument(imagePdf('FlateDecode', compressed, { intent: '/Intent/Perceptual' }));
    const overridden = loadDocument(imagePdf('FlateDecode', compressed, { intent: '/Intent/Perceptual' }));
    convertImages(relative, { sourceRgbProfile: source, outputProfile: destination });
    convertImages(perceptual, { sourceRgbProfile: source, outputProfile: destination });
    convertImages(overridden, { sourceRgbProfile: source, outputProfile: destination, intent: 'relativeColorimetric' });
    expect(imageData(perceptual)).not.toStrictEqual(imageData(relative));
    expect(imageData(overridden)).toStrictEqual(imageData(relative));
  });

  it('uses the current page rendering intent when an image has no Intent', () => {
    const compressed = deflateZlib(pixels);
    const fromPage = loadDocument(imagePdf('FlateDecode', compressed, { pageContent: '/Perceptual ri /Im Do' }));
    const fromImage = loadDocument(imagePdf('FlateDecode', compressed, { intent: '/Intent/Perceptual' }));
    convertImages(fromPage, { sourceRgbProfile: source, outputProfile: destination });
    convertImages(fromImage, { sourceRgbProfile: source, outputProfile: destination });
    expect(imageData(fromPage)).toStrictEqual(imageData(fromImage));
    expect(imageData(fromPage)).toStrictEqual(rgbRow(pixels, 'perceptual'));
    expect(imageData(fromPage)).not.toStrictEqual(rgbRow(pixels));
  });

  it('keeps a DCT image encoded and tags DeviceRGB with the caller profile', () => {
    const encoded = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
    const document = loadDocument(imagePdf('DCTDecode', encoded));
    const report = convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const image = imageStream(document.get(pdfReference(5, 0)));
    expect(report.keptRgbImages).toHaveLength(1);
    expect(report.keptRgbImages[0]?.tagged).toBe('added');
    expect(image.data).toStrictEqual(encoded);
    const space = image.dictionary.get(pdfName('ColorSpace').bytes);
    expect(space?.kind === 'array' ? space.items[0] : undefined).toStrictEqual(pdfName('ICCBased'));
    expect(parseIccProfile(embeddedProfile(document, 5)).identity).toStrictEqual(source.identity);
    const profile = space?.kind === 'array' && space.items[1]?.kind === 'reference' ? imageStream(document.get(space.items[1])) : undefined;
    expect(profile?.dictionary.get(pdfName('N').bytes)).toStrictEqual(pdfInteger(3));
  });

  it('embeds each distinct RGB source profile for kept DCT images', () => {
    const document = loadDocument(twoImages.bytes);
    const profile = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries([[pdfName('N').bytes, pdfInteger(3)]]), data: displayP3.bytes });
    const page = dictionaryValue(document.get(document.page(1).reference));
    const resources = document.page(1).resources();
    const colors = new PdfDictionaryEntries([[pdfName('DefaultRGB').bytes, pdfArray([pdfName('ICCBased'), profile])]]);
    resources.set(pdfName('ColorSpace').bytes, pdfDictionary(colors));
    page.entries.set(pdfName('Resources').bytes, pdfDictionary(resources));
    document.set(document.page(1).reference, page);
    const report = convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const identities = [embeddedProfile(document, 5), embeddedProfile(document, 8)].map(bytes => parseIccProfile(bytes).identity);
    expect(report.keptRgbImages).toHaveLength(2);
    expect(identities).toStrictEqual([source.identity, displayP3.identity]);
  });

  it('makes a CalRGB DefaultRGB explicit on a kept DCT image', () => {
    const document = loadDocument(imagePdf('DCTDecode', Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)));
    const page = dictionaryValue(document.get(document.page(0).reference));
    const white = pdfArray([pdfReal(0.9505), pdfInteger(1), pdfReal(1.089)]);
    const parameters = new PdfDictionaryEntries([[pdfName('WhitePoint').bytes, white]]);
    const calibrated = pdfArray([pdfName('CalRGB'), pdfDictionary(parameters)]);
    const colors = new PdfDictionaryEntries([[pdfName('DefaultRGB').bytes, calibrated]]);
    const resources = document.page(0).resources();
    resources.set(pdfName('ColorSpace').bytes, pdfDictionary(colors));
    page.entries.set(pdfName('Resources').bytes, pdfDictionary(resources));
    document.set(document.page(0).reference, page);
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    expect(imageColorFamily(document, 5)).toBe('CalRGB');
  });

  it.each([
    { bits: 1, packed: Uint8Array.of(0xa0), rgb: [1, 0, 1] },
    { bits: 2, packed: Uint8Array.of(0x2c), rgb: [0, 2 / 3, 1] },
    { bits: 4, packed: Uint8Array.of(0x08, 0xf0), rgb: [0, 8 / 15, 1] },
  ])('unpacks $bits-bit RGB samples into one CMYK pixel', ({ bits, packed, rgb }) => {
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(packed), { width: 1, bits }));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Float64Array(4);
    transform.convert(Float64Array.from(rgb), expected);
    expect(imageData(document)).toStrictEqual(Uint8Array.from(expected, value => Math.round(value * 255)));
  });

  it('applies an image Decode array before converting samples', () => {
    const raw = Uint8Array.of(0, 128, 255);
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(raw), { width: 1, decode: '/Decode[1 0 0 1 0 1]' }));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Float64Array(4);
    transform.convert(Float64Array.of(1, 128 / 255, 1), expected);
    expect(imageData(document)).toStrictEqual(Uint8Array.from(expected, value => Math.round(value * 255)));
  });

  it('keeps 16-bit output samples in network byte order', () => {
    const raw = Uint8Array.of(0x80, 0x00, 0x40, 0x00, 0xff, 0xff);
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(raw), { width: 1, bits: 16 }));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Uint16Array(4);
    transform.convertRow16(Uint16Array.of(0x80_00, 0x40_00, 0xff_ff), expected, 1);
    const bytes = Uint8Array.from([...expected].flatMap(value => [Math.floor(value / 256), value % 256]));
    expect(imageData(document)).toStrictEqual(bytes);
  });

  it('replaces an RGB colour-key mask with an explicit stencil', () => {
    // ISO 32000-1:2008, 8.9.6.4: a pixel is masked only when every component lies in its range, so (0, 128, 0) stays painted.
    const keyed = Uint8Array.of(...pixels, 0, 128, 0);
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(keyed), { width: 3, mask: '/Mask[0 0 0 0 0 0]' }));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    expect(stencilData(document)).toStrictEqual(Uint8Array.of(0b1000_0000));
    const mask = imageStream(document.get(pdfReference(5, 0))).dictionary.get(pdfName('Mask').bytes);
    const stencil = imageStream(mask?.kind === 'reference' ? document.get(mask) : { kind: 'null' }).dictionary;
    expect(['ImageMask', 'BitsPerComponent', 'Width', 'Height'].map(key => stencil.get(pdfName(key).bytes))).toStrictEqual([
      { kind: 'boolean', value: true },
      pdfInteger(1),
      pdfInteger(3),
      pdfInteger(1),
    ]);
    expect(imageData(document)).toStrictEqual(rgbRow(keyed));
  });

  it('accepts a colour-key bound of 2^bits - 1 and refuses 2^bits', () => {
    // ISO 32000-1:2008, 8.9.6.4: each range bound lies between 0 and 2^BitsPerComponent - 1.
    const accepted = keyed(255);
    expect(convertImages(accepted, convertOptions).converted).toBe(1);
    expect(stencilData(accepted)).toStrictEqual(Uint8Array.of(0b1000_0000));
    expect(() => convertImages(keyed(256), convertOptions)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
  });

  it('uses the parser predictor before converting a Flate image', () => {
    const predicted = Uint8Array.of(0, ...pixels);
    const parameters = '/DecodeParms<</Predictor 15/Colors 3/BitsPerComponent 8/Columns 2>>';
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(predicted), { decodeParms: parameters }));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Uint8Array(8);
    transform.convertRow8(pixels, expected, 2);
    expect(imageData(document)).toStrictEqual(expected);
  });

  it('converts CalGray image samples without applying K-only substitution', () => {
    const colorSpace = '[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]';
    const samples = Uint8Array.of(0, 128);
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(samples), { width: 2, colorSpace }));
    const report = convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const gray = (gamma: number): Uint8Array => {
      const output = new Uint8Array(8);
      createColorTransform({ kind: 'calGray', whitePoint: { x: 0.9505, y: 1, z: 1.089 }, gamma }, destination, DEFAULT_TRANSFORM).convertRow8(
        samples,
        output,
        2,
      );
      return output;
    };
    expect(report.converted).toBe(1);
    expect(imageData(document)).toStrictEqual(gray(2.2));
    expect(gray(2.2)).not.toStrictEqual(gray(1));
    expect(gray(2.2).subarray(0, 4)).not.toStrictEqual(Uint8Array.of(0, 0, 0, 255));
  });

  it('refuses compressed RGB images when requested', () => {
    const document = loadDocument(imagePdf('DCTDecode', Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)));
    expect(() => {
      convertImages(document, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'refuse' });
    }).toThrow(expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'compressed-rgb-image' }));
  });

  it.each([
    { name: 'a generated DCT RGB image', fixture: jpegFixture, progressive: false },
    { name: 'a generated progressive DCT RGB image', fixture: progressiveJpegFixture, progressive: true },
  ])('transcodes $name to streamed Flate CMYK with PDF/X metadata', async ({ fixture: makeJpeg, progressive }) => {
    const jpeg = await makeJpeg();
    const sequential = progressive ? await sequentialTranscode(jpeg) : jpeg;
    expect([decodeJpeg(jpeg).progressive, decodeJpeg(sequential).progressive]).toStrictEqual([progressive, false]);
    const document = loadDocument(imagePdf('DCTDecode', jpeg));
    const report = convertToCmyk(document, {
      sourceRgbProfile: source.bytes,
      outputProfile: destination.bytes,
      outputIntent: { outputConditionIdentifier: 'FOGRA28' },
      pdfx: {
        trapped: 'False',
        documentId: 'uuid:6a769151-c839-4e89-9252-371ad5926a53',
        metadataDate: pdfDate({ year: 2024, month: 1, day: 1, hour: 0, minute: 0, second: 0, offset: 'Z' }),
      },
      compressedRgbImages: 'transcode',
    });
    expect([report.images.converted, report.images.keptRgbImages.length]).toStrictEqual([1, 0]);
    const saved = streamed(document.save());
    const chunks: Array<Uint8Array> = [];
    for await (const chunk of saved.toStream()) {
      chunks.push(chunk);
    }
    await qpdfCheck(chunks);
    const reloaded = loadDocument(chunks);
    const image = imageStream(reloaded.get(pdfReference(5, 0)));
    expect(image.dictionary.get(pdfName('Filter').bytes)).toStrictEqual(pdfName('FlateDecode'));
    expect(image.dictionary.get(pdfName('ColorSpace').bytes)).toStrictEqual(pdfName('DeviceCMYK'));
    const rgb = joined([...decodeJpeg(sequential).rows()]);
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Uint8Array(8);
    transform.convertRow8(rgb, expected, 2);
    expect(imageData(reloaded)).toStrictEqual(expected);
    expect(reloaded.catalog().has(pdfName('Metadata').bytes)).toBe(true);
    expect(checkPdfX4(reloaded).summary).toBe('no-violation-found-by-these-rules');
  });

  it.each([
    { name: 'inline JPEG', fixture: jpegFixture, progressive: false },
    { name: 'inline progressive JPEG', fixture: progressiveJpegFixture, progressive: true },
  ])('moves a transcoded $name into a streamed Flate image XObject', async ({ fixture: makeJpeg, progressive }) => {
    const jpeg = await makeJpeg();
    const sequential = progressive ? await sequentialTranscode(jpeg) : jpeg;
    expect([decodeJpeg(jpeg).progressive, decodeJpeg(sequential).progressive]).toStrictEqual([progressive, false]);
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(pixels)));
    const content = joined([new TextEncoder().encode('BI /W 2 /H 1 /BPC 8 /CS /RGB /F /DCT ID\n'), jpeg, new TextEncoder().encode('\nEI')]);
    document.replaceStreamData(pdfReference(4, 0), content, { filter: 'FlateDecode' });
    expect(rewritePageColors(document, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' }).inlineImages).toBe(1);
    const saved = streamed(document.save());
    const chunks: Array<Uint8Array> = [];
    for await (const chunk of saved.toStream()) {
      chunks.push(chunk);
    }
    await qpdfCheck(chunks);
    const reloaded = loadDocument(chunks);
    const image = namedImage(reloaded, 'PWIM0');
    expect(['ColorSpace', 'Filter', 'Width', 'Height', 'BitsPerComponent'].map(key => image.dictionary.get(pdfName(key).bytes))).toStrictEqual([
      pdfName('DeviceCMYK'),
      pdfName('FlateDecode'),
      pdfInteger(2),
      pdfInteger(1),
      pdfInteger(8),
    ]);
    const internals = internalsOf(reloaded);
    const data = internals === undefined ? 'no internals' : decodedData(internals, image);
    expect(data).toStrictEqual(rgbRow([...joined([...decodeJpeg(sequential).rows()])]));
  });

  it('limits total decoded JPEG bytes in XObject and inline transcode', () => {
    const jpeg = largeZeroJpeg();
    expect(jpeg).toHaveLength(49_302);
    expect(() => decodeJpeg(jpeg, { maxDecodedBytes: 1_048_576 })).toThrow(ResourceLimitError);
    expect(() => decodeJpeg(jpeg, { maxDecodedBytes: 1_048_576 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    const xobject = loadDocument(imagePdf('DCTDecode', jpeg, { width: 8192, height: 1024 }), { maxDecodedBytes: 1_048_576 });
    expect(() => convertImages(xobject, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' })).toThrow(
      ResourceLimitError,
    );
    expect(() => convertImages(xobject, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' })).toThrow(
      expect.objectContaining({ reason: 'max-decoded-bytes' }),
    );

    const inline = loadDocument(imagePdf('FlateDecode', deflateZlib(pixels)), { maxDecodedBytes: 1_048_576 });
    const content = joined([new TextEncoder().encode('BI /W 8192 /H 1024 /BPC 8 /CS /RGB /F /DCT ID\n'), jpeg, new TextEncoder().encode('\nEI')]);
    inline.replaceStreamData(pdfReference(4, 0), content, { filter: 'FlateDecode' });
    expect(() => rewritePageColors(inline, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' })).toThrow(
      ResourceLimitError,
    );
    expect(() => rewritePageColors(inline, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' })).toThrow(
      expect.objectContaining({ reason: 'max-decoded-bytes' }),
    );
  });

  it('honours DCT DecodeParms ColorTransform without Adobe APP14', async () => {
    const jpeg = await jpegFixture();
    const document = loadDocument(imagePdf('DCTDecode', jpeg, { decodeParms: '/DecodeParms<</ColorTransform 0>>' }));
    expect(decodeJpeg(jpeg).adobeColorTransform).toBeUndefined();
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' });
    const rows = joined([...decodeJpeg(jpeg, { colorTransform: 0 }).rows()]);
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Uint8Array(8);
    transform.convertRow8(rows, expected, 2);
    expect(imageData(document)).toStrictEqual(expected);
  });

  it.each(['2', '-1', '0.5'])('reports PDF JPEG ColorTransform %s as a parse error', async value => {
    const jpeg = await jpegFixture();
    const xobject = loadDocument(imagePdf('DCTDecode', jpeg, { decodeParms: `/DecodeParms<</ColorTransform ${value}>>` }));
    const fromXObject = thrownBy(() => convertImages(xobject, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' }));
    expect(fromXObject).toBeInstanceOf(ParseError);
    expect(fromXObject?.message).toMatch(/ColorTransform/u);

    const inline = loadDocument(imagePdf('FlateDecode', deflateZlib(pixels)));
    const content = joined([
      new TextEncoder().encode(`BI /W 2 /H 1 /BPC 8 /CS /RGB /F /DCT /DP<</ColorTransform ${value}>> ID\n`),
      jpeg,
      new TextEncoder().encode('\nEI'),
    ]);
    inline.replaceStreamData(pdfReference(4, 0), content, { filter: 'FlateDecode' });
    const fromInline = thrownBy(() => rewritePageColors(inline, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' }));
    expect(fromInline).toBeInstanceOf(ParseError);
    expect(fromInline?.message).toMatch(/inline .*ColorTransform/u);
  });

  it('refuses JPEG 2000 under the transcode policy', () => {
    const document = loadDocument(imagePdf('JPXDecode', jp2Color(16), { colorSpace: '' }));
    expect(() => {
      convertImages(document, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' });
    }).toThrow(expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'compressed-rgb-image' }));
  });

  it('keeps a JPX image whose JP2 colr box names sRGB', () => {
    const encoded = jp2Color(16);
    const document = loadDocument(imagePdf('JPXDecode', encoded, { colorSpace: '' }));
    const report = convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    const image = imageStream(document.get(pdfReference(5, 0)));
    expect(report.keptRgbImages).toHaveLength(1);
    expect(report.keptRgbImages[0]?.tagged).toBe('jpx-colr');
    expect(image.data).toStrictEqual(encoded);
    expect(image.dictionary.get(pdfName('ColorSpace').bytes)).toBeUndefined();
  });

  it('refuses an untagged JPX image whose colr box names sYCC', () => {
    const document = loadDocument(imagePdf('JPXDecode', jp2Color(18), { colorSpace: '' }));
    expect(() => {
      convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    }).toThrow(expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'jpx-color-space' }));
  });

  it('classifies the RGB and CMYK ICC profiles in a JP2 colr box', () => {
    expect([jpxColorFamily(jp2Icc(source.bytes), 16 * 1024 * 1024), jpxColorFamily(jp2Icc(destination.bytes), 16 * 1024 * 1024)]).toStrictEqual([
      'rgb',
      'cmyk',
    ]);
  });

  it('treats an unsupported embedded ICC profile as unclassifiable', () => {
    const unsupported = Uint8Array.from(source.bytes);
    unsupported[8] = 5;
    expect([jpxColorFamily(jp2Icc(unsupported), 16 * 1024 * 1024)]).toStrictEqual([undefined]);
  });

  it('leaves an image mask untouched', () => {
    // ISO 32000-1:2008, 8.9.6.2: an image mask has no colour space; its samples are a stencil.
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(Uint8Array.of(0x80)), { width: 1, bits: 1, colorSpace: '', mask: '/ImageMask true' }));
    const before = document.save().toBytes();
    expect(convertImages(document, convertOptions)).toStrictEqual({ converted: 0, keptRgbImages: [] });
    expect(document.save().toBytes()).toStrictEqual(before);
  });

  it('refuses an image without a ColorSpace that is not JPX', () => {
    expect(() => convertImages(loadDocument(imagePdf('FlateDecode', deflateZlib(pixels), { colorSpace: '' })), convertOptions)).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }),
    );
  });

  it('refuses one image shared under two DefaultRGB spaces', () => {
    const shared = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</XObject<</Im 5 0 R>>>>>>' },
          { number: 4, body: streamBody('', '/Im Do') },
          { number: 5, body: streamBody(imageDictionary('FlateDecode'), latin1Text(deflateZlib(pixels))) },
          {
            number: 6,
            body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</XObject<</Im 5 0 R>>/ColorSpace<</DefaultRGB[/ICCBased 7 0 R]>>>>>>',
          },
          { number: 7, body: streamBody('/N 3', latin1Text(displayP3.bytes)) },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    expect(() => convertImages(loadDocument(shared), convertOptions)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
  });

  it('refuses an image without Intent drawn under two rendering intents', () => {
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(pixels), { pageContent: '/Im Do /Perceptual ri /Im Do' }));
    expect(() => convertImages(document, convertOptions)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    const fixed = loadDocument(imagePdf('FlateDecode', deflateZlib(pixels), { pageContent: '/Im Do /Perceptual ri /Im Do' }));
    expect(convertImages(fixed, { ...convertOptions, intent: 'relativeColorimetric' }).converted).toBe(1);
  });

  it.each([
    { decode: '/Decode[0 1 0 1]', what: 'a Decode array of four numbers' },
    { decode: '/Decode[0 1 0 1 0 /One]', what: 'a Decode entry that is a name' },
    { decode: '', bits: 3, what: 'BitsPerComponent 3' },
    { decode: '', bits: 32, what: 'BitsPerComponent 32' },
    { decode: '', width: 0, what: 'Width 0' },
  ])('refuses an image with $what', ({ decode, bits, width }) => {
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(pixels), { decode, bits: bits ?? 8, width: width ?? 2 }));
    expect(() => convertImages(document, convertOptions)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
  });

  it('refuses unfiltered image data longer than its dimensions', () => {
    const document = loadDocument(imagePdf('[]', Uint8Array.of(...pixels, 0)));
    expect(() => convertImages(document, convertOptions)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
  });

  it('converts image data that only the general decoder reads', () => {
    const hex = `${[...pixels].map(value => value.toString(16).padStart(2, '0')).join('')}>`;
    const document = loadDocument(imagePdf('ASCIIHexDecode', new TextEncoder().encode(hex)));
    expect(convertImages(document, convertOptions).converted).toBe(1);
    expect(imageData(document)).toStrictEqual(rgbRow(pixels));
  });

  it('undoes a TIFF predictor before converting', () => {
    // ISO 32000-1:2008, 7.4.4.4 Table 8: Predictor 2 stores each component as its difference from the same component of the pixel to the left.
    const raw = Uint8Array.of(10, 20, 30, 255, 128, 64);
    const differenced = Uint8Array.of(10, 20, 30, 245, 108, 34);
    const parameters = '/DecodeParms<</Predictor 2/Colors 3/BitsPerComponent 8/Columns 2>>';
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(differenced), { decodeParms: parameters }));
    convertImages(document, convertOptions);
    expect(imageData(document)).toStrictEqual(rgbRow(raw));
  });

  it('accepts working rows of exactly maxDecodedBytes and refuses one byte more', () => {
    // Two RGB pixels: three 6-byte input rows and one 8-byte output row make 26 working bytes.
    const bytes = imagePdf('FlateDecode', deflateZlib(pixels));
    expect(convertImages(loadDocument(bytes, { maxDecodedBytes: 26 }), convertOptions).converted).toBe(1);
    expect(() => convertImages(loadDocument(bytes, { maxDecodedBytes: 25 }), convertOptions)).toThrow(ResourceLimitError);
    expect(() => convertImages(loadDocument(bytes, { maxDecodedBytes: 25 }), convertOptions)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('keeps a DCT image under a source profile of exactly 4 MiB and refuses one byte more', () => {
    const cap = 4 * 1024 * 1024;
    expect(convertImages(loadDocument(withProfile(cap)), convertOptions).keptRgbImages).toHaveLength(1);
    expect(() => convertImages(loadDocument(withProfile(cap + 1)), convertOptions)).toThrow(ResourceLimitError);
    expect(() => convertImages(loadDocument(withProfile(cap + 1)), convertOptions)).toThrow(expect.objectContaining({ reason: 'image-working-bytes' }));
  });

  it('refuses to transcode a DCT image that is not a single 8-bit RGB frame of its stated size', async () => {
    const jpeg = await jpegFixture();
    const gray = await grayJpegFixture();
    const cmyk = await cmykJpegFixture();
    const transcode = { ...convertOptions, compressedRgbImages: 'transcode' } as const;
    const calGray = '[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]';
    expect(() => convertImages(loadDocument(imagePdf('DCTDecode', jpeg, { colorSpace: calGray })), transcode)).toThrow(
      expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'compressed-rgb-image' }),
    );
    expect(() => convertImages(loadDocument(imagePdf('DCTDecode', jpeg, { bits: 16 })), transcode)).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }),
    );
    expect(() => convertImages(loadDocument(imagePdf('[/ASCIIHexDecode/DCTDecode]', jpeg)), transcode)).toThrow(
      expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'compressed-rgb-image' }),
    );
    expect(() => convertImages(loadDocument(imagePdf('DCTDecode', gray)), transcode)).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }),
    );
    expect(() => convertImages(loadDocument(imagePdf('DCTDecode', cmyk)), transcode)).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }),
    );
    expect(() => convertImages(loadDocument(imagePdf('DCTDecode', jpeg, { width: 3 })), transcode)).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }),
    );
    expect(convertImages(loadDocument(imagePdf('DCTDecode', jpeg)), transcode).converted).toBe(1);
  });

  it('reports a DCT image that already carries ICCBased as existing and leaves its dictionary unchanged', () => {
    const document = loadDocument(
      imagePdf('DCTDecode', Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), {
        colorSpace: '[/ICCBased 6 0 R]',
        objects: [{ number: 6, body: streamBody('/N 3', latin1Text(displayP3.bytes)) }],
      }),
    );
    const before = imageStream(document.get(pdfReference(5, 0)));
    const report = convertImages(document, convertOptions);
    expect(report.keptRgbImages).toStrictEqual([{ ref: pdfReference(5, 0), filter: 'DCTDecode', tagged: 'existing' }]);
    expect(imageStream(document.get(pdfReference(5, 0)))).toStrictEqual(before);
  });

  it('shares one embedded profile between kept DCT images with the same source', () => {
    const document = loadDocument(twoImages.bytes);
    convertImages(document, convertOptions);
    const references = [5, 8].map(number => {
      const space = imageStream(document.get(pdfReference(number, 0))).dictionary.get(pdfName('ColorSpace').bytes);
      return space?.kind === 'array' ? space.items[1] : undefined;
    });
    expect(references[0]?.kind).toBe('reference');
    expect(references[1]).toStrictEqual(references[0]);
  });

  it('refuses an untagged sRGB JPX image when compressed RGB images are refused', () => {
    const document = loadDocument(imagePdf('JPXDecode', jp2Color(16), { colorSpace: '' }));
    expect(() => convertImages(document, { ...convertOptions, compressedRgbImages: 'refuse' })).toThrow(
      expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'compressed-rgb-image' }),
    );
  });

  it('refuses a form that draws itself while it collects image intents', () => {
    const document = loadDocument(
      imagePdf('FlateDecode', deflateZlib(pixels), {
        pageContent: '/Fm Do',
        pageResources: '',
        objects: [{ number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</Fm 6 0 R/Im 5 0 R>>>>', '/Fm Do') }],
      }),
    );
    const page = dictionaryValue(document.get(document.page(0).reference));
    const resources = document.page(0).resources();
    resources.set(pdfName('XObject').bytes, pdfDictionary(new PdfDictionaryEntries([[pdfName('Fm').bytes, pdfReference(6, 0)]])));
    page.entries.set(pdfName('Resources').bytes, pdfDictionary(resources));
    document.set(document.page(0).reference, page);
    expect(() => convertImages(document, convertOptions)).toThrow(ResourceLimitError);
    expect(() => convertImages(document, convertOptions)).toThrow(expect.objectContaining({ reason: 'recursive-form' }));
  });

  it.each([
    { decode: '/Decode[1 0 0 1 0 1]', rgb: [1 - 0x80_00 / 65_535, 0x40_00 / 65_535, 1] },
    { decode: '/Decode[0 1 0 1 0 1]', rgb: [0x80_00 / 65_535, 0x40_00 / 65_535, 1] },
  ])('writes a 16-bit image with $decode as 16-bit big-endian CMYK', ({ decode, rgb }) => {
    const raw = Uint8Array.of(0x80, 0x00, 0x40, 0x00, 0xff, 0xff);
    const document = loadDocument(imagePdf('FlateDecode', deflateZlib(raw), { width: 1, bits: 16, decode }));
    convertImages(document, convertOptions);
    const output = new Float64Array(4);
    createColorTransform({ kind: 'icc', profile: source }, destination, DEFAULT_TRANSFORM).convert(Float64Array.from(rgb), output);
    const expected = [...output].flatMap(value => {
      const sample = Math.round(value * 65_535);
      return [Math.floor(sample / 256), sample % 256];
    });
    expect(imageData(document)).toStrictEqual(Uint8Array.from(expected));
    expect(imageStream(document.get(pdfReference(5, 0))).dictionary.get(pdfName('BitsPerComponent').bytes)).toStrictEqual(pdfInteger(16));
  });

  it('classifies only a well-formed JP2 header that names RGB', () => {
    const signature = jp2Color(16).subarray(0, 12);
    const colr = (payload: ReadonlyArray<number>): Uint8Array => jp2Box('colr', Uint8Array.from(payload));
    const header = (...boxes: ReadonlyArray<Uint8Array>): Uint8Array => joined([signature, jp2Box('jp2h', joined(boxes))]);
    const xl = (payload: Uint8Array): Uint8Array =>
      joined([Uint8Array.of(0, 0, 0, 1, ...new TextEncoder().encode('jp2h'), 0, 0, 0, 0, ...be32(payload.length + 16)), payload]);
    const badSignature = Uint8Array.from(jp2Color(16));
    badSignature[8] = 0x0e;
    const limit = 16 * 1024 * 1024;
    expect(
      [
        jp2Color(16),
        jp2Color(16).subarray(0, 10),
        badSignature,
        header(colr([1, 0, 0, 0, 0, 0, 16])),
        header(colr([1, 0, 0, 0, 0, 16])),
        header(jp2Box('ihdr', new Uint8Array(14))),
        header(jp2Box('ihdr', new Uint8Array(14)), colr([1, 0, 0, 0, 0, 0, 16])),
        joined([signature, xl(colr([1, 0, 0, 0, 0, 0, 16]))]),
        joined([jp2Box('jP  ', Uint8Array.of(0x0d, 0x0a, 0x87, 0x0a, 0, 0, 0, 0)), jp2Box('jp2h', colr([1, 0, 0, 0, 0, 0, 16]))]),
      ].map(bytes => jpxColorFamily(bytes, limit)),
    ).toStrictEqual(['rgb', undefined, undefined, 'rgb', undefined, undefined, 'rgb', 'rgb', undefined]);
  });

  it('reads an embedded JP2 profile of exactly the limit and refuses one byte more', () => {
    expect(jpxColorFamily(jp2Icc(source.bytes), source.bytes.length)).toBe('rgb');
    expect(() => jpxColorFamily(jp2Icc(source.bytes), source.bytes.length - 1)).toThrow(ResourceLimitError);
    expect(() => jpxColorFamily(jp2Icc(source.bytes), source.bytes.length - 1)).toThrow(expect.objectContaining({ reason: 'image-working-bytes' }));
  });
});

interface SoftMaskedImage {
  readonly dictionary: string;
  readonly data: Uint8Array;
}

const softMaskedPdf = (images: ReadonlyArray<SoftMaskedImage>, mask: SoftMaskedImage): Uint8Array => {
  const maskNumber = 5 + images.length;
  const names = images.map((_, index) => `/Im${String(index)} ${String(5 + index)} 0 R`).join('');
  return buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</XObject<<${names}>>>>>>` },
        { number: 4, body: streamBody('', images.map((_, index) => `/Im${String(index)} Do`).join(' ')) },
        ...images.map((image, index) => ({
          number: 5 + index,
          body: streamBody(`/Type/XObject/Subtype/Image${image.dictionary}/SMask ${String(maskNumber)} 0 R`, latin1Text(image.data)),
        })),
        { number: maskNumber, body: streamBody(`/Type/XObject/Subtype/Image/ColorSpace/DeviceGray${mask.dictionary}`, latin1Text(mask.data)) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};

const softMaskOf = (document: ReturnType<typeof loadDocument>, imageNumber: number): Extract<PdfObject, { kind: 'stream' }> => {
  const reference = imageStream(document.get(pdfReference(imageNumber, 0))).dictionary.get(pdfName('SMask').bytes);
  if (reference?.kind !== 'reference') {
    throw new Error('image has no soft mask');
  }
  return imageStream(document.get(reference));
};

const opaqueConversion = (data: Uint8Array, options: ImagePdfOptions): Uint8Array => {
  const document = loadDocument(imagePdf('FlateDecode', deflateZlib(data), options));
  convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
  return imageData(document);
};

describe('preblended soft-mask images', () => {
  const rgbParent = '/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode';
  const whiteMatte = { dictionary: '/Width 1/Height 1/BitsPerComponent 8/Matte[1 1 1]', data: Uint8Array.of(127) };
  const preblendedRed = { dictionary: rgbParent, data: deflateZlib(Uint8Array.of(255, 128, 128)) };

  it('removes the matte from RGB samples before converting them and drops Matte from the soft mask', () => {
    const document = loadDocument(softMaskedPdf([preblendedRed], whiteMatte));
    expect(convertImages(document, { sourceRgbProfile: source, outputProfile: destination }).converted).toBe(1);
    const reloaded = loadDocument(document.save().toBytes());
    expect(imageData(reloaded)).toStrictEqual(opaqueConversion(Uint8Array.of(255, 0, 0), { width: 1, decode: '/Decode[0 1 0 1 0 1]' }));
    const mask = softMaskOf(reloaded, 5);
    expect(mask.dictionary.get(pdfName('Matte').bytes)).toBeUndefined();
    expect(mask.data).toStrictEqual(Uint8Array.of(127));
    expect(reloaded.get(pdfReference(6, 0))).toStrictEqual({ kind: 'null' });
  });

  it('removes the matte from calibrated gray samples before converting them', () => {
    const colorSpace = '[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]';
    const parent = { dictionary: `/Width 1/Height 1/BitsPerComponent 8/ColorSpace${colorSpace}/Filter/FlateDecode`, data: deflateZlib(Uint8Array.of(128)) };
    const document = loadDocument(softMaskedPdf([parent], { dictionary: '/Width 1/Height 1/BitsPerComponent 8/Matte[1]', data: Uint8Array.of(127) }));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    expect(imageData(document)).toStrictEqual(opaqueConversion(Uint8Array.of(0), { width: 1, colorSpace, decode: '/Decode[0 1]' }));
    expect(softMaskOf(document, 5).dictionary.get(pdfName('Matte').bytes)).toBeUndefined();
  });

  it('applies the soft-mask Decode array to alpha before removing the matte', () => {
    const inverted = { dictionary: '/Width 1/Height 1/BitsPerComponent 8/Decode[1 0]/Matte[1 1 1]', data: Uint8Array.of(128) };
    const document = loadDocument(softMaskedPdf([preblendedRed], inverted));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    expect(imageData(document)).toStrictEqual(opaqueConversion(Uint8Array.of(255, 0, 0), { width: 1, decode: '/Decode[0 1 0 1 0 1]' }));
  });

  it('keeps the matte on a soft mask that a kept DCT image shares', () => {
    const kept = { dictionary: '/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode', data: new TextEncoder().encode('jpeg') };
    const document = loadDocument(softMaskedPdf([preblendedRed, kept], whiteMatte));
    const report = convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    expect([report.converted, report.keptRgbImages.length]).toStrictEqual([1, 1]);
    const reloaded = loadDocument(document.save().toBytes());
    expect(softMaskOf(reloaded, 5).dictionary.get(pdfName('Matte').bytes)).toBeUndefined();
    expect(softMaskOf(reloaded, 6).dictionary.get(pdfName('Matte').bytes)).toStrictEqual(pdfArray([pdfInteger(1), pdfInteger(1), pdfInteger(1)]));
  });

  it('rejects a Matte whose component count differs from the image colour space', () => {
    const mask = { dictionary: '/Width 1/Height 1/BitsPerComponent 8/Matte[1 1]', data: Uint8Array.of(127) };
    const document = loadDocument(softMaskedPdf([preblendedRed], mask));
    expect(() => {
      convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    }).toThrow(ValidationError);
    expect(document.save().mode).toBe('incremental');
  });

  it('rejects a preblended image whose soft mask has different dimensions', () => {
    const mask = { dictionary: '/Width 2/Height 1/BitsPerComponent 8/Matte[1 1 1]', data: Uint8Array.of(127, 127) };
    const document = loadDocument(softMaskedPdf([preblendedRed], mask));
    expect(() => {
      convertImages(document, { sourceRgbProfile: source, outputProfile: destination });
    }).toThrow(ValidationError);
  });

  it('removes the matte from transcoded JPEG samples', async () => {
    const jpeg = await jpegFixture();
    const parent = { dictionary: '/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode', data: jpeg };
    const alpha = 127 / 255;
    const document = loadDocument(softMaskedPdf([parent], { dictionary: '/Width 2/Height 1/BitsPerComponent 8/Matte[0 0 0]', data: Uint8Array.of(127, 127) }));
    convertImages(document, { sourceRgbProfile: source, outputProfile: destination, compressedRgbImages: 'transcode' });
    const rgb = joined([...decodeJpeg(jpeg).rows()]);
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
    const expected = new Uint8Array(8);
    const converted = new Float64Array(4);
    for (let pixel = 0; pixel < 2; pixel++) {
      const straight = Float64Array.from(rgb.subarray(pixel * 3, pixel * 3 + 3), value => Math.min(1, value / 255 / alpha));
      transform.convert(straight, converted);
      expected.set(
        Array.from(converted, value => Math.round(value * 255)),
        pixel * 4,
      );
    }
    expect(imageData(document)).toStrictEqual(expected);
    expect(softMaskOf(document, 5).dictionary.get(pdfName('Matte').bytes)).toBeUndefined();
  });

  it('removes the matte from 16-bit samples and writes 16-bit output', () => {
    // The unblended green and blue fall below 0 and clamp, so the straight colour is exactly (1, 0, 0).
    const parent = {
      dictionary: '/Width 1/Height 1/BitsPerComponent 16/ColorSpace/DeviceRGB/Filter/FlateDecode',
      data: deflateZlib(Uint8Array.of(0xff, 0xff, 0x80, 0x80, 0x80, 0x80)),
    };
    const document = loadDocument(softMaskedPdf([parent], whiteMatte));
    convertImages(document, convertOptions);
    expect(imageData(document)).toStrictEqual(opaqueConversion(Uint8Array.of(0xff, 0xff, 0, 0, 0, 0), { width: 1, bits: 16, decode: '/Decode[0 1 0 1 0 1]' }));
    expect(imageStream(document.get(pdfReference(5, 0))).dictionary.get(pdfName('BitsPerComponent').bytes)).toStrictEqual(pdfInteger(16));
  });

  it('keeps the stored components of a pixel whose alpha is 0', () => {
    // ISO 32000-1:2008, 11.6.5.3: a fully transparent pixel has no straight colour to recover.
    const document = loadDocument(softMaskedPdf([preblendedRed], { dictionary: '/Width 1/Height 1/BitsPerComponent 8/Matte[1 1 1]', data: Uint8Array.of(0) }));
    convertImages(document, convertOptions);
    expect(imageData(document)).toStrictEqual(opaqueConversion(Uint8Array.of(255, 128, 128), { width: 1, decode: '/Decode[0 1 0 1 0 1]' }));
  });
});

// ISO 32000-1:2008, 8.9.3: samples are packed high bit first, each row padded to a whole byte.
const packSamples = (samples: ReadonlyArray<number>, bits: number): Uint8Array => {
  if (bits === 16) {
    return Uint8Array.from(samples.flatMap(sample => [Math.floor(sample / 256), sample % 256]));
  }
  const text = samples.map(sample => sample.toString(2).padStart(bits, '0')).join('');
  const padded = text.padEnd(Math.ceil(text.length / 8) * 8, '0');
  return Uint8Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2));
};

const jp2Signature = jp2Color(16).subarray(0, 12);

describe('properties', () => {
  it('reads back every sample packed high bit first', async () => {
    const packed = fc
      .constantFrom(1, 2, 4, 8, 16)
      .chain(bits => fc.record({ bits: fc.constant(bits), samples: fc.array(fc.integer({ min: 0, max: 2 ** bits - 1 }), { minLength: 1, maxLength: 40 }) }));
    await fc.assert(
      fc.property(packed, ({ bits, samples }) => {
        const row = packSamples(samples, bits);
        expect(samples.map((_, index) => readImageSample(row, index, bits))).toStrictEqual(samples);
      }),
    );
  });

  it('classifies any byte string as RGB or not, or refuses it only for its profile size', async () => {
    const bytes = fc.oneof(
      fc.uint8Array({ maxLength: 64 }),
      fc.uint8Array({ maxLength: 64 }).map(tail => joined([jp2Signature, tail])),
      fc.uint8Array({ maxLength: 64 }).map(payload => joined([jp2Signature, jp2Box('jp2h', payload)])),
      fc.uint8Array({ maxLength: 64 }).map(payload => joined([jp2Signature, jp2Box('jp2h', jp2Box('colr', payload))])),
      // A colr box that names method 1 or 2 and ends the file within the fields that method needs.
      fc
        .tuple(fc.constantFrom(1, 2), fc.uint8Array({ maxLength: 6 }))
        .map(([method, payload]) => joined([jp2Signature, jp2Box('jp2h', jp2Box('colr', Uint8Array.of(method, ...payload)))])),
    );
    await fc.assert(
      fc.property(bytes, input => {
        let outcome: string;
        try {
          outcome = jpxColorFamily(input, 32) ?? 'none';
        } catch (error: unknown) {
          outcome = error instanceof ResourceLimitError ? error.reason : String(error);
        }
        expect(['rgb', 'gray', 'cmyk', 'none', 'image-working-bytes']).toContain(outcome);
      }),
    );
  });

  it('removes a matte by the preblending formula whenever the result needs no clipping', async () => {
    // ISO 32000-1:2008, 11.6.5.3: c' = m + alpha * (c - m), so c = m + (c' - m) / alpha.
    const transform = createColorTransform({ kind: 'icc', profile: source }, destination, DEFAULT_TRANSFORM);
    const unit = fc.double({ min: 0, max: 1, noNaN: true });
    const input = fc.record({
      stored: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 3, maxLength: 3 }),
      matte: fc.array(unit, { minLength: 3, maxLength: 3 }),
      alpha: fc.double({ min: 0.05, max: 1, noNaN: true }),
    });
    await fc.assert(
      fc.property(input, ({ stored, matte, alpha }) => {
        const straight = stored.map((sample, channel) => (matte[channel] ?? 0) + (sample / 255 - (matte[channel] ?? 0)) / alpha);
        fc.pre(straight.every(value => value >= 0 && value <= 1));
        const expected = new Float64Array(4);
        transform.convert(Float64Array.from(straight), expected);
        const row = convertImageRow(Uint8Array.from(stored), {
          width: 1,
          channels: 3,
          bits: 8,
          transform,
          decode: undefined,
          matte: { values: matte, alpha: Float64Array.of(alpha) },
        });
        expect(row).toStrictEqual(Uint8Array.from(expected, value => Math.round(value * 255)));
      }),
    );
  });
});
