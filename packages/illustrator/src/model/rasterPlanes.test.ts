import type { ImagePlane } from '@pdfwright/core';
import type { FlateRun, FlateRunOptions } from '@pdfwright/core/codec';

import { ResourceLimitError, ValidationError, contiguousStreamBytes, createImagePlaneEncoder, imagePlaneFromFlate, uniformImagePlane } from '@pdfwright/core';
import { deflateZlib, inflateZlib, isUint8Array, joinFlateRuns, md5 } from '@pdfwright/core/codec';
import { assert, describe, expect, it } from 'vitest';

import { sampleBytes } from '../testing/sampleBytes.ts';
import { storedBlockData } from '../testing/storedDeflate.ts';

import { complementHasInk, createRasterPlaneStore, invertedPieces, runIdentity, sampleIdentity, samplePieces } from './rasterPlanes.ts';

const samples = Uint8Array.of(0, 41, 203, 255, 7, 9);
const layout = { width: 3, height: 2, components: 1 } as const;
const compressed = (
  options?: FlateRunOptions,
  values = samples,
  size: { readonly width: number; readonly height: number; readonly components: 1 } = layout,
) => {
  const encoder = createImagePlaneEncoder(size, options);
  encoder.push(values);
  return encoder.finish();
};
// The MD5 digest of a checksum as 4 bytes and a length as 8 bytes, most significant first, written out byte by byte.
const checksumDigest = (checksum: ReadonlyArray<number>, length: ReadonlyArray<number>): Uint8Array => md5(Uint8Array.from([...checksum, ...length]));

const cut = (bytes: Uint8Array) => [bytes.slice(0, 65_536), bytes.slice(65_536)];

describe('raster samples', () => {
  it('read the same from an array and from a compressed plane', () => {
    expect([[...samplePieces(samples)], [...samplePieces(compressed())]]).toStrictEqual([[samples], [samples]]);
    const identity = { digest: md5(samples), checksum: false };
    expect([sampleIdentity(samples), sampleIdentity(compressed()), runIdentity(compressed().run)]).toStrictEqual([identity, identity, identity]);
  });

  it('come in order in pieces of at most 64 KiB, as they are or as 255 less each', () => {
    // 90,000 samples of period 251, which divides no piece, so a piece lost, repeated or out of place changes the bytes.
    const size = { width: 300, height: 300, components: 1 } as const;
    const values = Uint8Array.from({ length: 90_000 }, (_, index) => index % 251);
    const complement = values.map(sample => 255 - sample);
    for (const given of [values, compressed(undefined, values, size)]) {
      expect([...samplePieces(given)]).toStrictEqual(cut(values));
      expect([...invertedPieces(given)]).toStrictEqual(cut(complement));
    }
  });

  // The Adler-32 (RFC 1950, 2.2 and 9) of the ASCII bytes of "Wikipedia" is 0x11e60398, which zlib's adler32 returns too.
  it('identify a plane made without a digest by the digest of its checksum and length', () => {
    const wikipedia = new TextEncoder().encode('Wikipedia');
    const line = { width: 9, height: 1, components: 1 } as const;
    const plane = compressed({ md5: false }, wikipedia, line);
    const expected = { digest: checksumDigest([0x11, 0xe6, 0x03, 0x98], [0, 0, 0, 0, 0, 0, 0, 9]), checksum: true };
    expect([sampleIdentity(plane), runIdentity(plane.run)]).toStrictEqual([expected, expected]);
    expect(sampleIdentity(compressed({ md5: false, level: 1 }, wikipedia, line))).toStrictEqual(expected);
    const changed = wikipedia.with(8, 0x62);
    expect(sampleIdentity(compressed({ md5: false }, changed, line)).digest).not.toStrictEqual(expected.digest);
  });
});

describe('complement samples', () => {
  // 255 less each sample is an ink amount, so a sample below 255 puts ink down, wherever it is; a plane all of whose samples are 0 has nonzero [false] and is solid.
  it.each([
    { case: 'all 0', values: [0, 0, 0, 0, 0, 0], ink: true },
    { case: 'all 255', values: [255, 255, 255, 255, 255, 255], ink: false },
    { case: 'all 255 but the last, 254', values: [255, 255, 255, 255, 255, 254], ink: true },
    { case: 'all 255 but the first, 254', values: [254, 255, 255, 255, 255, 255], ink: true },
  ])('put ink down when $case: $ink', ({ values, ink }) => {
    const array = Uint8Array.from(values);
    expect([complementHasInk(array), complementHasInk(compressed(undefined, array))]).toStrictEqual([ink, ink]);
  });

  it('find a sample below 255 past the first inflated piece', () => {
    const size = { width: 300, height: 300, components: 1 } as const;
    const values = new Uint8Array(300 * 300).fill(255);
    expect(complementHasInk(compressed(undefined, values, size))).toBe(false);
    values[values.length - 1] = 254;
    expect(complementHasInk(compressed(undefined, values, size))).toBe(true);
  });

  // The plane shares the zlib data it was made from, so data that no longer inflates shows whether the plane was read.
  it('list a plane all of whose samples are 0 without reading it', () => {
    const data = deflateZlib(new Uint8Array(4096));
    const plane = imagePlaneFromFlate({ width: 64, height: 64, components: 1 }, data);
    data.fill(0xff);
    expect(complementHasInk(plane)).toBe(true);
  });
});

const blocks = (run: FlateRun): ReadonlyArray<Uint8Array> | undefined => storedBlockData(contiguousStreamBytes(joinFlateRuns([run])));

// 2^53 − 1 pixels, a count model validation accepts, is past what any runtime can allocate.
const refusedFullTint = () => createRasterPlaneStore().fullTint(Number.MAX_SAFE_INTEGER, 1, 'pdf');

describe('the planes of one write', () => {
  it('compress one array once for each layout, and take a plane as it is', () => {
    const store = createRasterPlaneStore();
    const plane = store.plane(samples, layout);
    expect(sampleBytes(plane)).toStrictEqual(samples);
    expect(store.plane(samples, layout)).toBe(plane);
    const turned = store.plane(samples, { width: 2, height: 3, components: 1 });
    expect([turned.width, turned.height]).toStrictEqual([2, 3]);
    expect(store.plane(plane, layout)).toBe(plane);
  });

  it('give a full tint of each size once, at compatibility 17 as a plane compressed from one stretch and identified by its samples', () => {
    const store = createRasterPlaneStore();
    const fullTint = (width: number, height: number): ImagePlane => {
      const samples = store.fullTint(width, height, 'illustrator-17');
      assert(!isUint8Array(samples));
      return samples;
    };
    // 1 × 6 and 2 × 3 hold as many pixels, 2 × 4 shares its width with 2 × 3 and 1 × 3 its height.
    const sizes = [
      [2, 3],
      [2, 4],
      [1, 3],
      [1, 6],
    ] as const;
    const planes = sizes.map(([width, height]) => fullTint(width, height));
    expect(planes.map(({ width, height, components }) => [width, height, components])).toStrictEqual(sizes.map(size => [...size, 1]));
    expect(planes.map(plane => sampleBytes(plane))).toStrictEqual([6, 8, 3, 6].map(length => new Uint8Array(length).fill(255)));
    expect(sizes.map(([width, height]) => fullTint(width, height))).toStrictEqual(planes);
    expect(fullTint(2, 3)).toBe(planes[0]);
    expect(sampleIdentity(fullTint(2, 3))).toStrictEqual(sampleIdentity(new Uint8Array(6).fill(255)));
    // The 1 MiB of samples is one stretch of 256 KiB compressed once, whose bytes its four copies share.
    const joined = joinFlateRuns([fullTint(1024, 1024).run]);
    assert(!isUint8Array(joined));
    expect(new Set(joined.spans.slice(1, -1)).size * 4).toBe(joined.spans.length - 2);
    expect(inflateZlib(contiguousStreamBytes(joined), { maxOutputBytes: 2 ** 20 }).data).toStrictEqual(new Uint8Array(2 ** 20).fill(255));
    expect(store.fullTint(2, 3, 'pdf')).toStrictEqual(new Uint8Array(6).fill(255));
  });

  it('give a full tint of each size once, in the default form as an array of 255 for each pixel', () => {
    const store = createRasterPlaneStore();
    // 2 × 4 shares its width with 2 × 3 and 4 × 2 its height with 3 × 2, so a store keyed by width or by height alone returns too few samples.
    const sizes = [
      [2, 3],
      [2, 4],
      [3, 2],
      [4, 2],
    ] as const;
    const tints = sizes.map(([width, height]) => store.fullTint(width, height, 'pdf'));
    expect(tints).toStrictEqual([6, 8, 6, 8].map(length => new Uint8Array(length).fill(255)));
    expect(store.fullTint(2, 3, 'pdf')).toBe(tints[0]);
  });

  it('report a full tint the engine cannot allocate as a resource limit', () => {
    expect(refusedFullTint).toThrow(ResourceLimitError);
    expect(refusedFullTint).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 53 - 1 }));
  });

  // A transposed layout holds as many samples, so only a comparison of each dimension refuses it.
  it.each([
    { case: 'a smaller width', other: { width: 2, height: 2, components: 1 } },
    { case: 'a larger width', other: { width: 4, height: 2, components: 1 } },
    { case: 'a smaller height', other: { width: 3, height: 1, components: 1 } },
    { case: 'a larger height', other: { width: 3, height: 3, components: 1 } },
    { case: 'other components', other: { width: 3, height: 2, components: 4 } },
    { case: 'the transposed size', other: { width: 2, height: 3, components: 1 } },
  ] as const)('refuse a plane given for $case', ({ other }) => {
    const plane = compressed();
    const refused = () => createRasterPlaneStore().plane(plane, other);
    expect(refused).toThrow(ValidationError);
    expect(refused).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  it('refuse a copy of a plane, whose fields could disagree with its run', () => {
    const copy = { ...compressed() };
    const refused = () => createRasterPlaneStore().plane(copy, layout);
    expect(refused).toThrow(ValidationError);
    expect(refused).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  it('invert a plane once into a run of 255 less each sample', () => {
    const store = createRasterPlaneStore();
    const plane = compressed();
    const run = store.inverted(plane);
    expect(inflateZlib(contiguousStreamBytes(joinFlateRuns([run]))).data).toStrictEqual(Uint8Array.of(255, 214, 52, 0, 248, 246));
    expect(store.inverted(plane)).toBe(run);
  });

  it('invert a plane of one repeated pixel from one stretch compressed once', () => {
    const size = { width: 512, height: 512, components: 4 } as const;
    const pixel = [255, 0, 41, 203];
    const joined = joinFlateRuns([createRasterPlaneStore().inverted(uniformImagePlane(size, pixel))]);
    assert(!isUint8Array(joined));
    // The 1 MiB of samples is four copies of 256 KiB, whose bytes are shared.
    expect(new Set(joined.spans.slice(1, -1)).size * 4).toBe(joined.spans.length - 2);
    const complement = Uint8Array.from({ length: 2 ** 20 }, (_, index) => 255 - (pixel[index % 4] ?? 0));
    expect(inflateZlib(contiguousStreamBytes(joined), { maxOutputBytes: 2 ** 20 }).data).toStrictEqual(complement);
  });

  it('compress planes and inverted runs at the level the options give, stored at level 0 and compressed by default', () => {
    const many = new Uint8Array(64 * 64).map((_, index) => index % 5);
    const square = { width: 64, height: 64, components: 1 } as const;
    const stored = createRasterPlaneStore({ level: 0 });
    const storedPlane = stored.plane(many, square);
    expect(blocks(storedPlane.run)?.flatMap(block => [...block])).toStrictEqual([...many]);
    expect(blocks(stored.inverted(storedPlane))?.flatMap(block => [...block])).toStrictEqual([...many].map(sample => 255 - sample));
    const compressedByDefault = createRasterPlaneStore();
    const plane = compressedByDefault.plane(many, square);
    expect([blocks(plane.run), blocks(compressedByDefault.inverted(plane))]).toStrictEqual([undefined, undefined]);
    expect(sampleBytes(plane)).toStrictEqual(many);
  });

  it('make one image for one pair of planes, and another when either differs', () => {
    const store = createRasterPlaneStore();
    const [first, second] = [compressed(), compressed()];
    const image = store.image(first, second, 'default');
    expect(store.image(first, second, 'default')).toBe(image);
    expect([store.image(second, second, 'default'), store.image(first, first, 'default'), store.image(first, second, 'inverted')].includes(image)).toBe(false);
    expect(store.image(first, second, 'inverted')).toBe(store.image(first, second, 'inverted'));
  });

  it('make one image for a plane without an alpha plane, apart from its masked and inverted images', () => {
    const store = createRasterPlaneStore();
    const plane = compressed();
    const image = store.image(plane, undefined, 'default');
    expect(store.image(plane, undefined, 'default')).toBe(image);
    expect(
      [store.image(plane, undefined, 'inverted'), store.image(plane, plane, 'default'), store.image(compressed(), undefined, 'default')].includes(image),
    ).toBe(false);
  });
});
