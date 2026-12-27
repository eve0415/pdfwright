import type { FlateRun, FlateRunOptions } from '../flate/flateRun.ts';
import type { FixtureBlock } from '../flate/testing/finalBlockFixture.ts';
import type { ImagePlane, ImagePlaneLayout } from './imagePlane.ts';

import * as fc from 'fast-check';
import { deflate as deflatePako, inflate as inflatePako, Z_DEFAULT_STRATEGY, Z_FIXED } from 'pako';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { adler32 } from '../flate/adler32.ts';
import { createFlateRunEncoder, joinFlateRuns } from '../flate/flateRun.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { dynamicBlock, lengths, zlib } from '../flate/testing/dynamicBlockFixture.ts';
import { deflateBlocks } from '../flate/testing/finalBlockFixture.ts';
import { concat, seededInput } from '../flate/testing/testData.ts';
import { md5 } from '../hash/md5.ts';
import { pt } from '../length/length.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { renderPage } from '../render/renderPage.ts';

import { cmyk as cmykColor } from './color.ts';
import { prepareImage } from './image.ts';
import { createImagePlaneEncoder, imagePlaneFromFlate, isImagePlane, prepareImagePlanes, uniformImagePlane } from './imagePlane.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { objectText, pageResource, reload } from './testing/inspectSaved.ts';

const samples = (length: number, seed: number): Uint8Array => Uint8Array.from({ length }, (_, index) => (index * seed) & 255);
const planeOf = (layout: Parameters<typeof createImagePlaneEncoder>[0], data: Uint8Array, piece = data.length, options?: FlateRunOptions) => {
  const encoder = createImagePlaneEncoder(layout, options);
  for (let offset = 0; offset < data.length; offset += piece) {
    encoder.push(data.subarray(offset, offset + piece));
  }
  return encoder.finish();
};
const cmyk = samples(5 * 3 * 4, 7);
const alpha = samples(5 * 3, 11);
const sized = { width: 5, height: 3 } as const;
// Samples on which levels 0, 1 and 6 write three different runs, where text or an arithmetic sequence gives the same bytes at 1 and 6.
const gradientLayout = { width: 64, height: 64, components: 4 } as const;
const gradient = Uint8Array.from({ length: 64 * 64 * 4 }, (_, index) => {
  const component = index % 4;
  if (component === 0) {
    return index & 255;
  }
  if (component === 1) {
    return (index >> 2) & 255;
  }
  return component === 2 ? ((index * 3) >> 4) & 255 : (index ^ (index >> 5)) & 31;
});
const joined = (run: FlateRun): Uint8Array => contiguousStreamBytes(joinFlateRuns([run]));
// Options a JavaScript caller can pass although the type does not admit them.
const invalidOptions = (options: { level?: number; md5?: string }): FlateRunOptions => {
  // @ts-expect-error -- The type admits only the levels 0 to 9 and a boolean.
  const given: FlateRunOptions = options;
  return given;
};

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

  it('tell every set of components with a sample above 0, whatever the length of each push', () => {
    for (let mask = 0; mask < 16; mask++) {
      const expected = [0, 1, 2, 3].map(component => Math.floor(mask / 2 ** component) % 2 === 1);
      const data = Uint8Array.from({ length: 28 }, (_, index) => (index >= 12 && expected[index % 4] === true ? 1 : 0));
      for (let piece = 1; piece <= data.length; piece++) {
        expect(planeOf({ width: 7, height: 1, components: 4 }, data, piece).nonzero).toStrictEqual(expected);
      }
    }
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

  it('compress at the level they are given, as a run of the same samples at that level, and at level 6 by default', () => {
    const levels = [0, 1, 6] as const;
    const streams = levels.map(level => joined(planeOf(gradientLayout, gradient, 1000, { level }).run));
    const expected = levels.map(level => {
      const encoder = createFlateRunEncoder({ level });
      encoder.push(gradient);
      return joined(encoder.finish());
    });
    expect(streams).toStrictEqual(expected);
    expect(new Set(streams.map(stream => md5(stream).join(' '))).size).toBe(3);
    for (const stream of streams) {
      expect(inflateZlib(stream)).toStrictEqual({ data: gradient, warnings: [] });
    }
    expect(joined(planeOf(gradientLayout, gradient).run)).toStrictEqual(streams[2]);
  });

  it('skip the digest when told to, and keep it by default', () => {
    const layout = { ...sized, components: 4 } as const;
    const skipped = planeOf(layout, cmyk, 7, { md5: false });
    const digest = (): Uint8Array => skipped.run.md5();
    expect(digest).toThrow(InvalidArgumentError);
    expect(digest).toThrow(expect.objectContaining({ reason: undefined }));
    expect(skipped.run.digest).toBe('none');
    const kept = planeOf(layout, cmyk, 7);
    expect(kept.run.md5()).toStrictEqual(md5(cmyk));
    expect(kept.run.digest).toBe('md5');
    expect(joined(skipped.run)).toStrictEqual(joined(kept.run));
  });

  it.each([{ level: 10 }, { md5: 'yes' }])('refuse the options %o after a valid layout, and a layout before the options', options => {
    const create = (layout: { width: number; height: number; components: 1 }) => () => createImagePlaneEncoder(layout, invalidOptions(options));
    expect(create({ width: 1, height: 1, components: 1 })).toThrow(InvalidArgumentError);
    expect(create({ width: 1, height: 1, components: 1 })).toThrow(expect.objectContaining({ reason: undefined }));
    expect(create({ width: 0, height: 1, components: 1 })).toThrow(ValidationError);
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

// RFC 1950, 2.2: the header joinFlateRuns writes, and its trailer of a final fixed block holding only its end-of-block code and the Adler-32 most significant byte first.
const joinedHeader = Uint8Array.of(0x78, 0x9c);
const joinedTrailer = (samples: Uint8Array): Uint8Array => {
  const checksum = adler32(samples);
  return Uint8Array.of(0x03, 0x00, checksum >>> 24, (checksum >>> 16) & 255, (checksum >>> 8) & 255, checksum & 255);
};
// The runtime's own inflater, which is independent of this repository's.
const decompress = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes.slice()]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
const lineOf = (samples: Uint8Array): ImagePlaneLayout => ({ width: samples.length, height: 1, components: 1 });
const encodedRun = (samples: Uint8Array, level: 0 | 1 | 6 = 6): FlateRun => {
  const encoder = createFlateRunEncoder({ level });
  encoder.push(samples);
  return encoder.finish();
};
// A run's blocks, as the stream that joins it alone holds them.
const blocksOf = (run: FlateRun): Uint8Array => joined(run).subarray(2, -6);

// Literals below 144 take 8 bits in the fixed codes and those from 144 on take 9, so each literal of the second kind moves a block's end by one bit (RFC 1951, 3.2.6).
const fixedLiterals = (below: number, above: number): Array<number> => [
  ...Array.from({ length: below }, (_, index) => 10 + index),
  ...Array.from({ length: above }, (_, index) => 150 + index),
];
// A dynamic literal/length code of literal 65 in one bit and 66 and the end of block in two, so each 65 moves the block's end by one bit.
const dynamicLiterals = (ones: number): Array<number> => [...Array.from({ length: ones }, () => 65), 66];
const dynamicLengths = lengths(257, { 65: 1, 66: 2, 256: 2 });
const samplesOf = (blocks: ReadonlyArray<FixtureBlock>): Uint8Array =>
  Uint8Array.from(blocks.flatMap(block => (block.kind === 'stored' ? block.bytes : block.literals)));

const steps = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const finalBlockCases: ReadonlyArray<readonly [string, ReadonlyArray<FixtureBlock>]> = [
  ...steps.map(step => [`a fixed block alone with ${String(step)} long literals`, [{ kind: 'fixed', literals: fixedLiterals(3, step) }]] as const),
  ...steps.map(
    step =>
      [
        `a fixed block of ${String(step)} long literals after a fixed block`,
        [
          { kind: 'fixed', literals: fixedLiterals(1, 1) },
          { kind: 'fixed', literals: fixedLiterals(3, step) },
        ],
      ] as const,
  ),
  // The final block holds its header and end-of-block code alone, 10 bits that span two bytes when they start at bit 0 to 6 of a byte.
  ...steps.slice(0, 7).map(
    step =>
      [
        `a fixed block of two bytes after a fixed block of ${String(step)} long literals`,
        [
          { kind: 'fixed', literals: fixedLiterals(1, (step + 6) % 8) },
          { kind: 'fixed', literals: [] },
        ],
      ] as const,
  ),
  ...steps.map(
    step =>
      [`a dynamic block alone with ${String(step)} one-bit literals`, [{ kind: 'dynamic', lengths: dynamicLengths, literals: dynamicLiterals(step) }]] as const,
  ),
  ...steps.map(
    step =>
      [
        `a stored block after a fixed block of ${String(step)} long literals`,
        [
          { kind: 'fixed', literals: fixedLiterals(3, step) },
          { kind: 'stored', bytes: [1, 2, 3] },
        ],
      ] as const,
  ),
  ['a stored block alone', [{ kind: 'stored', bytes: [5, 6, 7] }]],
];

// The blocks as a run holds them: none final, every unused bit 0 and, after a last block that ends inside a byte, an empty stored block that is not final (RFC 1951, 3.2.3 and 3.2.4).
const expectedBlocks = (blocks: ReadonlyArray<FixtureBlock>): Uint8Array => {
  const { end } = deflateBlocks(blocks, true, 1);
  return deflateBlocks(end % 8 === 0 ? blocks : [...blocks, { kind: 'stored', bytes: [] }], false, 0).bytes;
};

// The bit offsets within their byte of the final blocks of one kind in the cases, at their header or their end.
const finalOffsets = (kind: FixtureBlock['kind'], field: 'header' | 'end'): Set<number> =>
  new Set(finalBlockCases.flatMap(([, blocks]) => (blocks.at(-1)?.kind === kind ? [deflateBlocks(blocks, true, 1)[field] % 8] : [])));

// A JavaScript caller can pass a value the type does not admit.
const adoptArray = (): ImagePlane =>
  // @ts-expect-error -- The type takes bytes.
  imagePlaneFromFlate({ width: 1, height: 1, components: 1 }, [0x78, 0x9c]);

describe('image planes from zlib data', () => {
  it('end the final blocks of the cases at every bit offset, with their headers at every bit offset', () => {
    expect([finalOffsets('fixed', 'end'), finalOffsets('dynamic', 'end'), finalOffsets('stored', 'header')]).toStrictEqual([
      new Set(steps),
      new Set(steps),
      new Set(steps),
    ]);
  });

  it.each(finalBlockCases)('share the blocks of %s, clearing the final bit and the unused bits of the bytes they copy', async (_, blocks) => {
    const fixture = deflateBlocks(blocks, true, 1);
    const samples = samplesOf(blocks);
    const data = zlib(fixture.bytes, samples);
    const plane = imagePlaneFromFlate(lineOf(samples), data);
    const left = encodedRun(Uint8Array.of(1, 2, 3, 4));
    const right = encodedRun(Uint8Array.of(9, 8, 7), 1);
    const alone = joinFlateRuns([plane.run]);
    const between = contiguousStreamBytes(joinFlateRuns([left, plane.run, right]));
    const all = concat([Uint8Array.of(1, 2, 3, 4), samples, Uint8Array.of(9, 8, 7)]);
    expect(contiguousStreamBytes(alone)).toStrictEqual(concat([joinedHeader, expectedBlocks(blocks), joinedTrailer(samples)]));
    expect(between).toStrictEqual(concat([joinedHeader, blocksOf(left), expectedBlocks(blocks), blocksOf(right), joinedTrailer(all)]));
    expect([await decompress(contiguousStreamBytes(alone)), await decompress(between)]).toStrictEqual([samples, all]);
    expect([inflatePako(contiguousStreamBytes(alone)), inflatePako(between)]).toStrictEqual([samples, all]);
    // The bytes before the final block's header, and those of the final block that no clearing changes, are views of the caller's buffer.
    const spans = 'spans' in alone ? alone.spans : [alone];
    const first = Math.floor(fixture.header / 8);
    const unchanged = blocks.at(-1)?.kind === 'stored' ? fixture.end / 8 - Math.ceil((fixture.header + 3) / 8) : Math.floor(fixture.end / 8) - first - 1;
    expect(spans.filter(span => span.length === 0)).toStrictEqual([]);
    expect(spans.filter(span => span.buffer === data.buffer).reduce((total, span) => total + span.length, 0)).toBe(first + unchanged);
    expect([plane.run.byteLength, plane.run.adler32, plane.run.digest, plane.run.md5()]).toStrictEqual([samples.length, adler32(samples), 'md5', md5(samples)]);
  });

  it('skip the digest under `md5: false` alone, with the same bytes in the joined stream', () => {
    const samples = Uint8Array.from({ length: 4096 }, (_, index) => (index * 7) % 256);
    const data = deflatePako(samples);
    const plane = imagePlaneFromFlate(lineOf(samples), data, { md5: false });
    expect([plane.run.byteLength, plane.run.adler32, plane.run.digest]).toStrictEqual([samples.length, adler32(samples), 'none']);
    expect(() => plane.run.md5()).toThrow(InvalidArgumentError);
    const digested = imagePlaneFromFlate(lineOf(samples), data, {});
    expect([digested.run.digest, joined(plane.run)]).toStrictEqual(['md5', joined(digested.run)]);
    // @ts-expect-error -- a caller without type checking can pass anything.
    expect(() => imagePlaneFromFlate(lineOf(samples), data, { md5: 'no' })).toThrow(InvalidArgumentError);
  });

  it('pin the bytes of a fixed block alone that ends at bit 7, after which the empty stored block takes one byte more', () => {
    const blocks = [{ kind: 'fixed', literals: fixedLiterals(3, 5) }] as const;
    const fixture = deflateBlocks(blocks, true, 1);
    expect(fixture.end).toBe(79);
    const samples = samplesOf(blocks);
    const plane = imagePlaneFromFlate(lineOf(samples), zlib(fixture.bytes, samples));
    expect(blocksOf(plane.run)).toStrictEqual(Uint8Array.of(0xe2, 0xe2, 0xe6, 0x99, 0x36, 0x7d, 0xc6, 0xcc, 0x59, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff));
  });

  it.each([
    ['an incomplete literal/length tree', zlib(dynamicBlock(lengths(257, { 42: 2, 256: 2 }), [0], [42, 256]), Uint8Array.of(42)), 1],
    ['a wrong checksum', zlib(deflateBlocks([{ kind: 'fixed', literals: [1, 2] }], true, 1).bytes, Uint8Array.of(1, 3)), 2],
    ['a stream one byte short', zlib(deflateBlocks([{ kind: 'fixed', literals: [1, 2] }], true, 1).bytes, Uint8Array.of(1, 2)).subarray(0, -1), 2],
    ['a stream cut inside its last block', zlib(deflateBlocks([{ kind: 'fixed', literals: [1, 2] }], true, 1).bytes, Uint8Array.of(1, 2)).subarray(0, 3), 2],
    [
      'one byte of trailing data',
      concat([zlib(deflateBlocks([{ kind: 'fixed', literals: [1, 2] }], true, 1).bytes, Uint8Array.of(1, 2)), Uint8Array.of(0)]),
      2,
    ],
    // RFC 1950, 2.2: FLG 0x20 sets FDICT, and 0x7820 is a multiple of 31; DICTID follows.
    [
      'a preset dictionary',
      concat([Uint8Array.of(0x78, 0x20, 0, 0, 0, 1), deflateBlocks([{ kind: 'fixed', literals: [1, 2] }], true, 1).bytes, Uint8Array.of(0, 6, 0, 4)]),
      2,
    ],
  ] as const)('refuse %s as invalid image data', (_, data, width) => {
    const adopt = (): ImagePlane => imagePlaneFromFlate({ width, height: 1, components: 1 }, data);
    expect(adopt).toThrow(InvalidArgumentError);
    expect(adopt).toThrow(expect.objectContaining({ reason: 'invalid-image-data' }));
  });

  it("take a stream of the layout's samples, and refuse one sample short of it and one past it", () => {
    const samples = Uint8Array.of(4, 0, 9, 1);
    const data = zlib(deflateBlocks([{ kind: 'fixed', literals: [...samples] }], true, 1).bytes, samples);
    expect(imagePlaneFromFlate({ width: 4, height: 1, components: 1 }, data).run.byteLength).toBe(4);
    for (const width of [3, 5]) {
      const adopt = (): ImagePlane => imagePlaneFromFlate({ width, height: 1, components: 1 }, data);
      expect(adopt).toThrow(InvalidArgumentError);
      expect(adopt).toThrow(expect.objectContaining({ reason: 'image-data-length' }));
    }
  });

  it('refuse a layout before the data, and data that is not bytes', () => {
    // @ts-expect-error -- The type takes 1, 3 or 4 components.
    expect(() => imagePlaneFromFlate({ width: 1, height: 1, components: 2 }, 'data')).toThrow(ValidationError);
    expect(adoptArray).toThrow(InvalidArgumentError);
    expect(adoptArray).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
  });

  // 65,536 bytes, the inflated piece, is a multiple of 4 but not of 3, so for RGB a component counted from each piece's start would be the wrong one.
  it.each([
    [{ width: 160, height: 128, components: 4 }, 70_002, [false, false, true, false]],
    [{ width: 256, height: 128, components: 3 }, 65_537, [false, false, true]],
  ] as const)('tell the components that have a sample above 0 in %j, past the first inflated piece', (layout, index, nonzero) => {
    const samples = new Uint8Array(layout.width * layout.height * layout.components);
    samples[index] = 1;
    expect(imagePlaneFromFlate(layout, deflatePako(samples)).nonzero).toStrictEqual(nonzero);
  });

  it('copy a view of a resizable buffer, which a later change and resize leave out of the plane', () => {
    const data = deflatePako(cmyk);
    const buffer = new ArrayBuffer(data.length, { maxByteLength: data.length * 2 });
    const view = new Uint8Array(buffer);
    view.set(data);
    const plane = imagePlaneFromFlate({ ...sized, components: 4 }, view);
    view.fill(0);
    buffer.resize(1);
    expect(joined(plane.run)).toStrictEqual(joined(imagePlaneFromFlate({ ...sized, components: 4 }, data).run));
  });

  it('share a fixed buffer, whose later changes reach every stream joined from the plane', () => {
    const blocks = [{ kind: 'fixed', literals: fixedLiterals(3, 2) }] as const;
    const samples = samplesOf(blocks);
    const data = zlib(deflateBlocks(blocks, true, 1).bytes, samples);
    const plane = imagePlaneFromFlate(lineOf(samples), data);
    data[3] = (data[3] ?? 0) ^ 0xff;
    expect(joined(plane.run)[3]).toBe(data[3]);
  });

  it('refuse to save the image once the shared buffer is transferred, before the planes are prepared or after', () => {
    const layout = { ...sized, components: 4 } as const;
    const transferredBefore = (): Uint8Array => {
      const data = deflatePako(cmyk);
      const plane = imagePlaneFromFlate(layout, data);
      data.buffer.transfer();
      return draw([prepareImagePlanes({ color: plane })]);
    };
    const transferredAfter = (): Uint8Array => {
      const data = deflatePako(cmyk);
      const source = prepareImagePlanes({ color: imagePlaneFromFlate(layout, data) });
      data.buffer.transfer();
      return draw([source]);
    };
    for (const save of [transferredBefore, transferredAfter]) {
      expect(save).toThrow(InvalidArgumentError);
      expect(save).toThrow(expect.objectContaining({ reason: 'detached-input' }));
    }
  });

  it('attach beside an encoded soft mask, as an image whose rows read back as the samples', () => {
    const color = imagePlaneFromFlate({ ...sized, components: 4 }, deflatePako(cmyk, { level: 9 }));
    const softMask = planeOf({ ...sized, components: 1 }, alpha);
    const document = loadDocument(draw([prepareImagePlanes({ color, softMask })]));
    const rows = Array.from({ length: 20 }, (_, index) => pdfReference(index + 1, 0)).flatMap(reference => {
      const value = document.get(reference);
      return value.kind === 'stream' && value.dictionary.get(pdfName('Width').bytes) !== undefined ? [concat([...document.imageRows(reference)])] : [];
    });
    expect(rows).toStrictEqual([alpha, cmyk]);
  });

  describe('properties', () => {
    // Each segment is a run made by the encoder at level 0, 1 or 6, or taken from zlib data of stored, fixed or dynamic blocks, which holds at least one sample.
    const segment = fc.oneof(
      fc.record({ samples: seededInput(3000), how: fc.constantFrom({ kind: 'encode', level: 0 }, { kind: 'encode', level: 1 }, { kind: 'encode', level: 6 }) }),
      fc.record({
        samples: seededInput(3000, 7).filter(bytes => bytes.length > 0),
        how: fc.oneof(
          fc.constant({ kind: 'adopt', level: 0, strategy: Z_DEFAULT_STRATEGY }),
          fc.record({ kind: fc.constant('adopt'), level: fc.integer({ min: 1, max: 9 }), strategy: fc.constantFrom(Z_FIXED, Z_DEFAULT_STRATEGY) }),
        ),
      }),
    );

    it('join runs taken from zlib data and encoded runs, in any order, into a stream the runtime inflates to their samples', async () => {
      await fc.assert(
        fc.property(fc.array(segment, { maxLength: 5 }), async segments => {
          const runs = segments.map(({ samples, how }) =>
            how.kind === 'encode'
              ? encodedRun(samples, how.level)
              : imagePlaneFromFlate(lineOf(samples), deflatePako(samples, { level: how.level, strategy: how.strategy })).run,
          );
          const all = concat(segments.map(({ samples }) => samples));
          expect(await decompress(contiguousStreamBytes(joinFlateRuns(runs)))).toStrictEqual(all);
        }),
      );
    });
  });
});

// Ink amounts with no sample in common with their complements, so that a missed or doubled inversion matches neither.
const ink = Uint8Array.of(0, 3, 40, 200, 251, 130);
const complement = ink.map(sample => 255 - sample);
const line = { width: 6, height: 1 } as const;

// The dictionary of each image the page draws, in drawing order, and the page rendered at 72 ppi, where a 6 by 1 pt image fills 6 by 1 pixels and is not reduced.
const written = (
  sources: ReadonlyArray<{
    readonly color: ImagePlane;
    readonly colorDecode?: 'default' | 'inverted';
    readonly space: 'Varnish' | 'DeviceCMYK' | 'DeviceGray';
  }>,
) => {
  const document = createDocument();
  const varnish = document.separation({ name: 'Varnish', alternate: cmykColor(0.1, 0.6, 0.2, 0) });
  const images = sources.map(({ color, colorDecode, space }) =>
    document.image({
      source: prepareImagePlanes(colorDecode === undefined ? { color } : { color, colorDecode }),
      colorSpace: space === 'Varnish' ? varnish : space,
    }),
  );
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(6), pt(1)) }).draw(content => {
    for (const image of images) {
      content.image(image, [6, 0, 0, 1, 0, 0]);
    }
  });
  const saved = document.save();
  const loaded = reload(saved);
  return {
    dictionaries: images.map((_, index) => objectText(pageResource(loaded, 0, 'XObject', `Im${String(index + 1)}`))),
    rgba: renderPage(loadDocument(saved.toBytes()), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba,
  };
};

// The image dictionaries as written, with the Length of each plane's run.
const entries = (space: string, length: number, decode: string) =>
  `<</Type/XObject/Subtype/Image/Width 6/Height 1/BitsPerComponent 8/Filter/FlateDecode/ColorSpace${space}${decode}/Length ${String(length)}>>`;

describe('the colour decode of image planes', () => {
  it('writes Decode [1 0] for each component when inverted, and keeps the default decode otherwise', () => {
    const one = planeOf({ ...line, components: 1 }, complement);
    const four = planeOf({ width: 6, height: 1, components: 4 }, samples(24, 7));
    const inverted = written([
      { color: one, colorDecode: 'inverted', space: 'Varnish' },
      { color: four, colorDecode: 'inverted', space: 'DeviceCMYK' },
      { color: one, colorDecode: 'inverted', space: 'DeviceGray' },
    ]).dictionaries;
    const varnish = '[/Separation /Varnish /DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.1 0.6 0.2 0]/N 1>>]';
    expect(inverted).toStrictEqual([
      entries(varnish, 20, '/Decode[1 0]'),
      entries('/DeviceCMYK', 38, '/Decode[1 0 1 0 1 0 1 0]'),
      entries('/DeviceGray', 20, '/Decode[1 0]'),
    ]);
    for (const colorDecode of [undefined, 'default'] as const) {
      expect(
        written([
          { color: one, ...(colorDecode === undefined ? null : { colorDecode }), space: 'Varnish' },
          { color: four, ...(colorDecode === undefined ? null : { colorDecode }), space: 'DeviceCMYK' },
          { color: one, ...(colorDecode === undefined ? null : { colorDecode }), space: 'DeviceGray' },
        ]).dictionaries,
      ).toStrictEqual([entries(varnish, 20, '/Decode[0 1]'), entries('/DeviceCMYK', 38, ''), entries('/DeviceGray', 20, '')]);
    }
  });

  // ISO 32000-1:2008, 8.9.5.2: under Decode [1 0] a sample c is the tint (255 - c) / 255, the tint of the ink amount 255 - c under the default. Rendered at 1:1, so that no reduction averages the samples before the decode applies.
  it('renders complement samples under the inverted decode as the ink amounts under the default, and differently under the default', () => {
    const inkPixels = written([{ color: planeOf({ ...line, components: 1 }, ink), space: 'Varnish' }]).rgba;
    const complementPlane = planeOf({ ...line, components: 1 }, complement);
    expect(written([{ color: complementPlane, colorDecode: 'inverted', space: 'Varnish' }]).rgba).toStrictEqual(inkPixels);
    expect(written([{ color: complementPlane, space: 'Varnish' }]).rgba).not.toStrictEqual(inkPixels);
  });

  it.each([['invert'], [true], [null]])('refuses the colour decode %j', value => {
    const color = planeOf({ ...line, components: 1 }, ink);
    // @ts-expect-error -- The type takes 'default' or 'inverted', and a JavaScript caller can pass anything.
    expect(() => prepareImagePlanes({ color, colorDecode: value })).toThrow(InvalidArgumentError);
    // @ts-expect-error -- As above.
    expect(() => prepareImagePlanes({ color, colorDecode: value })).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
  });
});

describe('uniformImagePlane', () => {
  // Below, at and above the 256 KiB compressed at once, with and without a shorter last piece.
  it.each([
    [1, 262_143, 1, [7]],
    [512, 512, 1, [0]],
    [262_145, 1, 1, [255]],
    [87_381, 2, 3, [1, 0, 3]],
    [300, 1000, 4, [0, 20, 0, 255]],
  ] as const)('holds the samples and digest an encoder gives %i × %i pixels of %i components', (width, height, components, pixel) => {
    const layout = { width, height, components };
    const bytes = Uint8Array.from({ length: width * height * components }, (_, index) => pixel[index % components] ?? 0);
    const encoded = planeOf(layout, bytes);
    for (const level of [0, 1, 6] as const) {
      const plane = uniformImagePlane(layout, pixel, { level });
      expect(isImagePlane(plane)).toBe(true);
      expect({ ...plane, run: undefined }).toStrictEqual({ ...encoded, run: undefined, pixel });
      expect([plane.run.byteLength, plane.run.adler32, plane.run.md5()]).toEqual([encoded.run.byteLength, encoded.run.adler32, encoded.run.md5()]);
      expect(inflateZlib(contiguousStreamBytes(joinFlateRuns([plane.run, encoded.run]))).data).toEqual(concat([bytes, bytes]));
    }
  });

  it('keeps the pixel its run holds when the array given has -0 and changes later', () => {
    const given = [-0, 7, 0, 255];
    const { pixel } = uniformImagePlane({ width: 2, height: 1, components: 4 }, given);
    given.fill(9);
    expect(pixel).toStrictEqual([0, 7, 0, 255]);
  });

  // 131,072 chunks, more than one call takes as arguments.
  it('joins the run of a plane of 16 GiB', () => {
    const { run } = uniformImagePlane({ width: 65_536, height: 65_536, components: 4 }, [1, 2, 3, 4], { level: 1, md5: false });
    expect(joinFlateRuns([run]).byteLength).toBeGreaterThan(0);
  });

  it('makes no digest with md5: false, and compresses a plane of 4 GiB at once', () => {
    const { run } = uniformImagePlane({ width: 65_536, height: 65_536, components: 1 }, [9], { level: 1, md5: false });
    expect([run.digest, run.byteLength]).toEqual(['none', 2 ** 32]);
    expect(joinFlateRuns([run]).byteLength).toBeLessThan(2 ** 26);
  });

  it.each([
    ['too few samples', [1, 2, 3]],
    ['too many samples', [1, 2, 3, 4, 5]],
    ['a sample above 255', [0, 0, 0, 256]],
    ['a sample below 0', [0, 0, 0, -1]],
    ['a fraction', [0, 0, 0, 0.5]],
    ['NaN', [0, 0, 0, Number.NaN]],
  ])('refuses a pixel with %s', (_, pixel) => {
    expect(() => uniformImagePlane({ width: 2, height: 2, components: 4 }, pixel)).toThrow(ValidationError);
  });

  it.each([{ level: 10 }, { md5: 'yes' }])('refuses the options %o, and a layout before them', options => {
    const create = (width: number) => () => uniformImagePlane({ width, height: 2, components: 1 }, [1], invalidOptions(options));
    expect(create(2)).toThrow(InvalidArgumentError);
    expect(create(0)).toThrow(ValidationError);
  });
});
