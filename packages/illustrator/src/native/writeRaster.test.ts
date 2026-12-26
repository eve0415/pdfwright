import type { RasterItem, RasterSamples, SpotColor } from '../model/illustratorDocument.ts';
import type { NativeRasterOptions } from './writeRaster.ts';
import type { ImagePlane } from '@pdfwright/core';
import type { FlateRunOptions } from '@pdfwright/core/codec';

import { ResourceLimitError, ValidationError, contiguousStreamBytes, createImagePlaneEncoder, pdfDate } from '@pdfwright/core';
import { joinFlateRuns, md5, isUint8Array } from '@pdfwright/core/codec';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createRasterPlaneStore } from '../model/rasterPlanes.ts';
import { MATRIX_PLACEMENTS, cornerRaster } from '../testing/matrixRasters.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { nameBasedUuid, nameBasedUuidOfDigest } from './nameBasedUuid.ts';
import { createNativeWriter } from './nativeWriter.ts';
import { writeRaster } from './writeRaster.ts';

const encoder = new TextEncoder();
// Bounds 6 by 2 over 2 by 1 pixels give a horizontal scale of 3 and a vertical scale of 2, so swapping them shows.
const cmyk: RasterItem = {
  kind: 'raster',
  width: 2,
  height: 1,
  bounds: { x: 10, y: 20, width: 6, height: 2 },
  color: { space: 'cmyk', samples: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
  alpha: new Uint8Array([255, 0]),
};
const white: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } };

const render = (item: RasterItem, options: NativeRasterOptions): Uint8Array => {
  const writer = createNativeWriter();
  writeRaster(writer, item, options);
  return writer.finish();
};
// The decoder maps every byte to one character, so string offsets equal byte offsets.
const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);
const uuids = (bytes: Uint8Array) => {
  const text = latin1(bytes);
  return {
    color: /%_\(([0-9a-f-]{36})\) \/UnicodeString \(AI24 ImageRawDataUUID\) ,\r/u.exec(text)?.[1],
    alpha: /%_\(([0-9a-f-]{36})\) \/UnicodeString \(AI24 ImageAlphaRawDataUUID\) ,\r/u.exec(text)?.[1],
  };
};
const concat = (...chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let position = 0;
  for (const chunk of chunks) {
    output.set(chunk, position);
    position += chunk.length;
  }
  return output;
};

describe('native rasters', () => {
  it('writes interleaved CMYK and separate alpha after XI LF', () => {
    const bytes = render(cmyk, { itemPath: 'layer/0' });
    const text = latin1(bytes);
    expect(text).toContain('/DeviceCMYK XN\r[ 3 0 0 2 10 22 ] 2 1 0 Xh\r[ 3 0 0 2 10 22 ] 0 0 2 1 2 1 8 4 1 18 1 0 4 4 0 0\r');
    expect(text).toContain('%%BeginData: 11\rXI\n');
    const start = text.indexOf('XI\n') + 3;
    expect(bytes.slice(start, start + 10)).toStrictEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 255, 0]));
    expect(text.slice(start + 10)).toMatch(/^%%EndData\rXH\r/u);
    expect(text).toMatch(/N\r%_\/ArtDictionary :\r%_3 \/Real \(Raster Art Original Scale\) ,\r/u);
  });

  it('writes gray without a fill and with the samples unchanged', () => {
    const item = { ...cmyk, color: { space: 'gray', samples: Uint8Array.of(17, 98) } } as const;
    const text = latin1(render(item, { itemPath: '0' }));
    expect(text.split('%_/ArtDictionary')[0]).toBe(
      '0 1 0 0 0 Xy\r0 J 0 j 1 w 10 M []0 d\r0 XR\r%AI5_File:\r%AI5_BeginRaster\r() 1 XG\r/DeviceGray XN\r[ 3 0 0 2 10 22 ] 2 1 0 Xh\r[ 3 0 0 2 10 22 ] 0 0 2 1 2 1 8 1 1 16 1 0 4 4 0 0\r%%BeginData: 5\rXI\n\u0011bÿ\u0000%%EndData\rXH\r%AI17_Begin_Content_if_version_gt:24 17\r72 72 Xr\r%AI17_End_Versioned_Content\r%AI5_EndRaster\rN\r',
    );
  });

  it('declares the native CMYK of an RGB spot fill', () => {
    const spot: SpotColor = { name: 'Sky', alternate: { space: 'rgb', components: [0.1, 0.7, 1], nativeCmyk: [0.9, 0.2, 0, 0] } };
    const text = latin1(render({ ...cmyk, color: { space: 'spot', spot } }, { itemPath: '0' }));
    expect(text.split('\r').filter(line => / (Xx|XC)$/u.test(line))).toStrictEqual([
      '0.9 0.2 0 0 0.1 0.7 1 (Sky) 0 1 Xx',
      '1 [0.9 0.2 0 0 /DeviceCMYK (Sky) /Separation] XC',
    ]);
  });

  it('writes the colour bytes alone and an identifier for absent alpha', () => {
    const item = { kind: 'raster', width: 2, height: 1, bounds: { x: 10, y: 20, width: 6, height: 2 }, color: cmyk.color } as const;
    const bytes = render(item, { itemPath: '0' });
    expect(latin1(bytes)).toContain('8 4 0 2 1 0 4 4 0 0\r%%BeginData: 11\rXI\n\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008%%EndData\r');
    expect(uuids(bytes).alpha).toBe(nameBasedUuid('raster-no-alpha', new Uint8Array(), '0'));
  });

  it('moves the matrix origin by the y offset', () => {
    expect(latin1(render(cmyk, { itemPath: 'layer/0', yOffset: -70 }))).toContain('\r[ 3 0 0 2 10 -48 ] 2 1 0 Xh\r');
  });

  it('writes a fractional scale to ten decimal places', () => {
    const text = latin1(
      render(
        { ...cmyk, width: 3, bounds: { x: 0, y: 0, width: 1, height: 1 }, color: { space: 'cmyk', samples: new Uint8Array(12) }, alpha: new Uint8Array(3) },
        { itemPath: 'layer/0' },
      ),
    );
    expect(text).toContain('\r[ 0.3333333333 0 0 1 0 1 ] 3 1 0 Xh\r');
    expect(text).toContain('\r%_0.3333333333 /Real (Raster Art Original Scale) ,\r');
  });

  it.each([
    ['opaque default samples', undefined, new Uint8Array([255]), new Uint8Array([128])],
    ['explicit samples', new Uint8Array([7]), new Uint8Array([7]), new Uint8Array([9])],
  ] as const)('writes a one-channel spot raster with %s', (_name, given, samples, alpha) => {
    // Bounds 4 by 2 over one pixel give distinct horizontal and vertical scales.
    const raster: RasterItem = {
      kind: 'raster',
      width: 1,
      height: 1,
      bounds: { x: 10, y: 20, width: 4, height: 2 },
      color: given === undefined ? { space: 'spot', spot: white } : { space: 'spot', spot: white, samples: given },
      alpha,
    };
    const head = [
      '0 O',
      '0.2 0 0 0 (White) 0 x',
      '0 1 0 0 0 Xy',
      '0 J 0 j 1 w 10 M []0 d',
      '0 XR',
      '%AI5_File:',
      '%AI5_BeginRaster',
      '() 1 XG',
      '1 [0.2 0 0 0 /DeviceCMYK (White) /Separation] XC',
      '[ 4 0 0 2 10 22 ] 1 1 3 Xh',
      '[ 4 0 0 2 10 22 ] 0 0 1 1 1 1 8 1 1 16 1 3 4 4 0 0',
      // The byte count covers XI LF and the colour samples, not the alpha plane.
      '%%BeginData: 4',
      'XI\n',
    ].join('\r');
    const tail = [
      '%%EndData',
      'XH',
      '%AI17_Begin_Content_if_version_gt:24 17',
      '72 72 Xr',
      '%AI17_End_Versioned_Content',
      '%AI5_EndRaster',
      'F',
      '%_/ArtDictionary :',
      '%_4 /Real (Raster Art Original Scale) ,',
      `%_(${nameBasedUuid('raster-color', samples, 'layer/0')}) /UnicodeString (AI24 ImageRawDataUUID) ,`,
      `%_(${nameBasedUuid('raster-alpha', alpha, 'layer/0')}) /UnicodeString (AI24 ImageAlphaRawDataUUID) ,`,
      '%_;',
      '%_',
      '',
    ].join('\r');
    expect(render(raster, { itemPath: 'layer/0' })).toStrictEqual(concat(encoder.encode(head), samples, alpha, encoder.encode(tail)));
  });

  // The form of files saved by Illustrator at compatibility 17: the swatch as the fill, kind 2, and 255 less each ink amount.
  it('writes a process-swatch raster as a tint of its swatch with inverted samples', () => {
    const samples = Uint8Array.of(0, 41, 255);
    const alpha = Uint8Array.of(7, 0, 203);
    const raster = {
      kind: 'raster',
      width: 3,
      height: 1,
      bounds: { x: 10, y: 20, width: 12, height: 2 },
      color: { space: 'process', swatch: { name: 'K (100)', cmyk: [0, 0, 0, 1] }, samples },
      alpha,
    } as const satisfies RasterItem;
    const bytes = render(raster, { itemPath: 'layer/0' });
    const name = String.raw`(K \(100\))`;
    const head = [
      '0 O',
      `0 0 0 1 ${name} 0 0 Xk`,
      '0 1 0 0 0 Xy',
      '0 J 0 j 1 w 10 M []0 d',
      '0 XR',
      '%AI5_File:',
      '%AI5_BeginRaster',
      '() 1 XG',
      `1 [0 0 0 1 /DeviceCMYK ${name} /Process] XC`,
      '[ 4 0 0 2 10 22 ] 3 1 2 Xh',
      '[ 4 0 0 2 10 22 ] 0 0 3 1 3 1 8 1 1 16 1 2 4 4 0 0',
      '%%BeginData: 6',
      'XI\n',
    ].join('\r');
    expect(bytes.subarray(0, head.length + 6)).toStrictEqual(concat(encoder.encode(head), Uint8Array.of(255, 214, 0), alpha));
    expect(latin1(bytes.subarray(head.length + 6))).toMatch(/^%%EndData\rXH\r[^]*\r%AI5_EndRaster\rF\r%_\/ArtDictionary :\r/u);
    // The identifiers are derived from the ink amounts given, not from the inverted bytes stored.
    expect(uuids(bytes)).toStrictEqual({ color: nameBasedUuid('raster-color', samples, 'layer/0'), alpha: nameBasedUuid('raster-alpha', alpha, 'layer/0') });
  });

  it('changes each data UUID with the item path and only with its own plane', () => {
    const first = uuids(render(cmyk, { itemPath: 'layer/0' }));
    const moved = uuids(render(cmyk, { itemPath: 'layer/1' }));
    const newAlpha = uuids(render({ ...cmyk, alpha: new Uint8Array([255, 1]) }, { itemPath: 'layer/0' }));
    const newColor = uuids(render({ ...cmyk, color: { space: 'cmyk', samples: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 9]) } }, { itemPath: 'layer/0' }));
    expect(first.color).toMatch(/^[0-9a-f-]{36}$/u);
    expect(first.alpha).toMatch(/^[0-9a-f-]{36}$/u);
    expect(moved.color).not.toBe(first.color);
    expect(moved.alpha).not.toBe(first.alpha);
    expect(newAlpha.color).toBe(first.color);
    expect(newAlpha.alpha).not.toBe(first.alpha);
    expect(newColor.color).not.toBe(first.color);
    expect(newColor.alpha).toBe(first.alpha);
  });

  // 2^53 − 1 pixels, a count model validation accepts, is past what any runtime can allocate, so the opaque samples of a spot raster without samples are refused.
  it('reports default spot samples the engine cannot allocate as a resource limit', () => {
    const raster: RasterItem = {
      kind: 'raster',
      width: Number.MAX_SAFE_INTEGER,
      height: 1,
      bounds: { x: 0, y: 0, width: 100, height: 1 },
      color: { space: 'spot', spot: white },
      alpha: new Uint8Array(0),
    };
    const refused = () => render(raster, { itemPath: 'layer/0' });
    expect(refused).toThrow(ResourceLimitError);
    expect(refused).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 53 - 1 }));
  });
});

const imagePlane = (samples: Uint8Array, width: number, components: 1 | 4): ImagePlane => {
  const encoder = createImagePlaneEncoder({ width, height: 1, components });
  encoder.push(samples);
  return encoder.finish();
};
// 64 CMYK pixels whose last bytes read as a native line if the declared byte count ends before them.
const injected = encoder.encode('\r%INJECTED line\r');
const colorSamples = Uint8Array.from({ length: 256 }, (_, index) =>
  index < 256 - injected.length ? index % 251 : (injected[index - 256 + injected.length] ?? 0),
);
const alphaSamples = Uint8Array.from({ length: 64 }, (_, index) => 255 - index);

const compatibility = 'illustrator-17';
const planeRaster = (width: number): RasterItem => ({
  kind: 'raster',
  width,
  height: 1,
  bounds: { x: 0, y: 0, width: 64, height: 1 },
  color: { space: 'cmyk', samples: imagePlane(colorSamples, 64, 4) },
  alpha: imagePlane(alphaSamples, 64, 1),
});

describe('native rasters at compatibility 17', () => {
  it('frames a plane by its own size', () => {
    const bytes = render(planeRaster(64), { itemPath: 'layer/0', compatibility, planes: createRasterPlaneStore() });
    const text = latin1(bytes);
    expect(text).toContain('] 64 1 0 Xh\r');
    expect(text).toContain('%%BeginData: 259\rXI\n');
    const start = text.indexOf('XI\n') + 3;
    expect(bytes.slice(start, start + 320)).toStrictEqual(concat(colorSamples, alphaSamples));
    expect(text.slice(start + 320)).toMatch(/^%%EndData\rXH\r/u);
  });

  it('refuses a plane of another size than the raster', () => {
    const raster = planeRaster(1);
    const refused = () => render(raster, { itemPath: 'layer/0', compatibility, planes: createRasterPlaneStore() });
    expect(refused).toThrow(ValidationError);
    expect(refused).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  // The full-tint samples are made for the first width read, so the size lines, scales and byte counts have to come from that read too.
  it('reads the size of a spot raster without samples once', () => {
    let reads = 0;
    const raster: RasterItem = {
      kind: 'raster',
      get width() {
        reads++;
        return reads === 1 ? 64 : 1;
      },
      height: 1,
      bounds: { x: 0, y: 0, width: 64, height: 1 },
      color: { space: 'spot', spot: white },
      alpha: alphaSamples,
    };
    const bytes = render(raster, { itemPath: 'layer/0', compatibility, planes: createRasterPlaneStore() });
    const text = latin1(bytes);
    expect(reads).toBe(1);
    expect(text).toContain('\r[ 1 0 0 1 0 1 ] 64 1 2 Xh\r[ 1 0 0 1 0 1 ] 0 0 64 1 64 1 8 1 1 16 1 2 4 4 0 0\r%%BeginData: 67\rXI\n');
    expect(text).toContain('\r%_1 /Real (Raster Art Original Scale) ,\r');
    const start = text.indexOf('XI\n') + 3;
    expect(bytes.slice(start, start + 128)).toStrictEqual(concat(new Uint8Array(64), alphaSamples));
    expect(text.slice(start + 128)).toMatch(/^%%EndData\rXH\r/u);
  });
});

describe('native rasters framed by one read of their size', () => {
  const refusals = [
    { case: 'a plane wider than the raster', width: 1, samples: () => imagePlane(colorSamples, 64, 4), alpha: new Uint8Array(1) },
    { case: 'a plane narrower than the raster', width: 64, samples: () => imagePlane(new Uint8Array(4), 1, 4), alpha: alphaSamples },
    { case: 'an array longer than the raster', width: 1, samples: () => colorSamples, alpha: new Uint8Array(1) },
    { case: 'an array shorter than the raster', width: 64, samples: () => new Uint8Array(4), alpha: alphaSamples },
  ];
  it.each((['pdf', 'illustrator-17'] as const).flatMap(compatibility => refusals.map(refusal => ({ ...refusal, compatibility }))))(
    'refuses $case at compatibility $compatibility',
    ({ width, samples, alpha, compatibility }) => {
      const raster: RasterItem = {
        kind: 'raster',
        width,
        height: 1,
        bounds: { x: 0, y: 0, width: 64, height: 1 },
        color: { space: 'cmyk', samples: samples() },
        alpha,
      };
      const refused = () => render(raster, { itemPath: 'layer/0', compatibility, planes: createRasterPlaneStore() });
      expect(refused).toThrow(ValidationError);
      expect(refused).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    },
  );

  // A second read of 2 ** 40 would make the horizontal scale 6 / 2 ** 40, which the native number format rounds to 0.
  it.each(['pdf', 'illustrator-17'] as const)('declares the scales for the size its samples fill at compatibility %s', compatibility => {
    let reads = 0;
    const raster: RasterItem = {
      kind: 'raster',
      get width() {
        reads++;
        return reads === 1 ? 2 : 2 ** 40;
      },
      height: 1,
      bounds: { x: 0, y: 0, width: 6, height: 1 },
      color: { space: 'cmyk', samples: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) },
      alpha: Uint8Array.of(255, 128),
    };
    const text = latin1(render(raster, { itemPath: 'layer/0', compatibility, planes: createRasterPlaneStore() }));
    expect(reads).toBe(1);
    expect(text).toContain('\r[ 3 0 0 1 0 1 ] 2 1 0 Xh\r[ 3 0 0 1 0 1 ] 0 0 2 1 2 1 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 11\rXI\n');
    expect(text).toContain('\r%_3 /Real (Raster Art Original Scale) ,\r');
  });
});

// Ink amounts with no sample in common with their complements, so that a missed or doubled inversion matches neither, and an alpha plane that is neither.
const ink = Uint8Array.of(0, 3, 40, 200, 251, 130);
const complementSamples = Uint8Array.of(255, 252, 215, 55, 4, 125);
const alpha = Uint8Array.of(255, 128, 7, 255, 60, 200);
const lineOf = (values: Uint8Array, options?: FlateRunOptions): ImagePlane => {
  const plane = createImagePlaneEncoder({ width: values.length, height: 1, components: 1 }, options);
  plane.push(values);
  return plane.finish();
};
const spotRaster = (samples: RasterSamples, samplesAre?: 'ink' | 'complement', alphaSamples: RasterSamples = alpha): RasterItem => ({
  kind: 'raster',
  width: isUint8Array(alphaSamples) ? alphaSamples.length : alphaSamples.width,
  height: 1,
  bounds: { x: 0, y: 0, width: isUint8Array(alphaSamples) ? alphaSamples.length : alphaSamples.width, height: 1 },
  color: samplesAre === undefined ? { space: 'spot', spot: white, samples } : { space: 'spot', spot: white, samples, samplesAre },
  alpha: alphaSamples,
});
const forms = [
  { itemPath: 'layer/0', compatibility: 'pdf' },
  { itemPath: 'layer/0', compatibility, planes: createRasterPlaneStore() },
] as const satisfies ReadonlyArray<NativeRasterOptions>;
// The Adler-32 (RFC 1950, 2.2 and 9) of the ASCII bytes of "Wikipedia" is 0x11e60398, which zlib's adler32 returns too; its length, 9, follows as 8 bytes.
const wikipedia = encoder.encode('Wikipedia');
const wikipediaDigest = md5(Uint8Array.of(0x11, 0xe6, 0x03, 0x98, 0, 0, 0, 0, 0, 0, 0, 9));
const wikipediaRaster = (samplesAre?: 'ink' | 'complement'): RasterItem =>
  spotRaster(lineOf(wikipedia, { md5: false }), samplesAre, lineOf(wikipedia, { md5: false }));
// Samples on which levels 1 and 6 write different runs.
const varied = Uint8Array.from({ length: 4096 }, (_, index) => (index ^ (index >> 5)) & 31);
const opaque = lineOf(new Uint8Array(4096).fill(255));

describe('raster identifiers', () => {
  it.each(forms)('give ink samples with a digest the digest of the ink amounts, as arrays and as planes, at compatibility $compatibility', form => {
    const expected = { color: nameBasedUuid('raster-color', ink, 'layer/0'), alpha: nameBasedUuid('raster-alpha', alpha, 'layer/0') };
    expect([spotRaster(ink), spotRaster(lineOf(ink), 'ink', lineOf(alpha))].map(item => uuids(render(item, form)))).toStrictEqual([expected, expected]);
  });

  it.each(forms)('give complement samples with a digest their own digest under their own role, at compatibility $compatibility', form => {
    const expected = {
      color: nameBasedUuidOfDigest('raster-color-complement', md5(complementSamples), 'layer/0'),
      alpha: nameBasedUuid('raster-alpha', alpha, 'layer/0'),
    };
    expect(
      [spotRaster(complementSamples, 'complement'), spotRaster(lineOf(complementSamples), 'complement', lineOf(alpha))].map(item => uuids(render(item, form))),
    ).toStrictEqual([expected, expected]);
  });

  // An all-zero ink plate is empty and an all-zero complement plate is solid, so equal bytes of opposite meaning must not share a name.
  it.each(forms)('tell an all-zero ink plate from an all-zero complement plate at one path, at compatibility $compatibility', form => {
    const zeros = new Uint8Array(6);
    expect(uuids(render(spotRaster(zeros, 'complement'), form)).color).not.toBe(uuids(render(spotRaster(zeros, 'ink'), form)).color);
  });

  it.each(forms)('give planes made without a digest the digest of their checksum and length, at compatibility $compatibility', form => {
    expect([uuids(render(wikipediaRaster(), form)), uuids(render(wikipediaRaster('complement'), form)).color]).toStrictEqual([
      {
        color: nameBasedUuidOfDigest('raster-color-adler32', wikipediaDigest, 'layer/0'),
        alpha: nameBasedUuidOfDigest('raster-alpha-adler32', wikipediaDigest, 'layer/0'),
      },
      nameBasedUuidOfDigest('raster-color-complement-adler32', wikipediaDigest, 'layer/0'),
    ]);
  });

  it.each(forms)('tell planes made without a digest apart by one sample, and not by their compression level, at compatibility $compatibility', form => {
    const [fast, standard, changed] = [
      lineOf(varied, { md5: false, level: 1 }),
      lineOf(varied, { md5: false, level: 6 }),
      lineOf(varied.with(4000, (varied[4000] ?? 0) + 1), { md5: false }),
    ];
    expect(contiguousStreamBytes(joinFlateRuns([fast.run]))).not.toStrictEqual(contiguousStreamBytes(joinFlateRuns([standard.run])));
    const identifiers = [fast, standard, changed].map(plane => uuids(render(spotRaster(plane, 'ink', opaque), form)).color);
    expect(identifiers[0]).toBe(identifiers[1]);
    expect(identifiers[2]).not.toBe(identifiers[1]);
  });
});

const date = pdfDate({ year: 2026, month: 12, day: 21, hour: 0, minute: 0, second: 0, offset: 'Z' });
// A document of one raster on a 100 pt square artboard, written whole.
const written = (item: RasterItem, compatibility: 'pdf' | 'illustrator-17'): Uint8Array =>
  writeIllustratorPdf({ artboards: [{ width: 100, height: 100 }], layers: [{ name: 'Image', items: [item] }], lastModified: date }, { compatibility });

// ISO 32000-1:2008, 8.9.4 and the Xh of Illustrator's Adobe_ColorImage_AI6 procset: an image matrix [a b c d e f] of a W × H raster is stored as [a/W b/W c/H d/H e+c f+d], here for 3 × 2 pixels.
describe('native rasters placed by a matrix', () => {
  it.each([
    { name: 'upright', matrix: '[ 10 0 0 6 40 62 ]' },
    { name: 'mirroredInX', matrix: '[ -10 0 0 6 70 62 ]' },
    { name: 'mirroredInY', matrix: '[ 10 0 0 -6 40 50 ]' },
    { name: 'quarterTurnAnticlockwise', matrix: '[ 0 10 -6 0 40 50 ]' },
    { name: 'quarterTurnClockwise', matrix: '[ 0 -10 6 0 52 80 ]' },
    { name: 'turned30', matrix: '[ 8.6602540378 5 -3 5.1961524227 40 60.3923048454 ]' },
    { name: 'skewed', matrix: '[ 10 0 4 6 48 62 ]' },
  ] as const)('writes the Xh and size lines of a raster placed $name', ({ name, matrix }) => {
    expect(latin1(render(cornerRaster(MATRIX_PLACEMENTS[name]), { itemPath: 'layer/0' }))).toContain(
      `\r/DeviceCMYK XN\r${matrix} 3 2 0 Xh\r${matrix} 0 0 3 2 3 2 8 4 1 18 1 0 4 4 0 0\r`,
    );
  });

  it('moves the matrix origin by the y offset', () => {
    expect(latin1(render(cornerRaster(MATRIX_PLACEMENTS.turned30), { itemPath: 'layer/0', yOffset: -70 }))).toContain(
      '\r[ 8.6602540378 5 -3 5.1961524227 40 -9.6076951546 ] 3 2 0 Xh\r',
    );
  });

  // The original scale is the length of the first native column, a pixel's width along its row, whatever its direction.
  it.each([
    { name: 'quarterTurnClockwise', scale: '10' },
    { name: 'mirroredInX', scale: '10' },
  ] as const)('writes the original scale of a raster placed $name as the length of its first column', ({ name, scale }) => {
    expect(latin1(render(cornerRaster(MATRIX_PLACEMENTS[name]), { itemPath: 'layer/0' }))).toContain(`\r%_${scale} /Real (Raster Art Original Scale) ,\r`);
  });

  describe('properties', () => {
    const placement = fc.record({
      pixels: fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 })),
      x: fc.double({ min: -50, max: 150, noNaN: true }),
      y: fc.double({ min: -50, max: 150, noNaN: true }),
      width: fc.double({ min: 0.01, max: 100, noNaN: true }),
      height: fc.double({ min: 0.01, max: 100, noNaN: true }),
    });

    it.each(['pdf', 'illustrator-17'] as const)('writes an upright matrix as the bounds it fills, at compatibility %s', async compatibility => {
      await fc.assert(
        fc.property(placement, ({ pixels: [columns, rows], x, y, width, height }) => {
          const fields = {
            kind: 'raster',
            width: columns,
            height: rows,
            color: { space: 'cmyk', samples: new Uint8Array(columns * rows * 4).fill(90) },
            alpha: new Uint8Array(columns * rows).fill(200),
          } as const;
          expect(written({ ...fields, matrix: [width, 0, 0, height, x, y] }, compatibility)).toStrictEqual(
            written({ ...fields, bounds: { x, y, width, height } }, compatibility),
          );
        }),
      );
    });
  });
});
