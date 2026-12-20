import type { FlateRun, FlateRunOptions } from '@pdfwright/core';

import { ValidationError, contiguousStreamBytes, createImagePlaneEncoder, inflateZlib, joinFlateRuns, md5 } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { storedBlockData } from '../testing/storedDeflate.ts';

import { complementHasInk, createRasterPlaneStore, sampleBytes, sampleDigest } from './rasterPlanes.ts';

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

describe('raster samples', () => {
  it('read the same from an array and from a compressed plane', () => {
    expect([sampleBytes(samples), sampleBytes(compressed())]).toStrictEqual([samples, samples]);
    expect([sampleDigest(samples), sampleDigest(compressed())]).toStrictEqual([md5(samples), md5(samples)]);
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
});

const blocks = (run: FlateRun): ReadonlyArray<Uint8Array> | undefined => storedBlockData(contiguousStreamBytes(joinFlateRuns([run])));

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
    expect(refused).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
  });

  it('refuse a copy of a plane, whose fields could disagree with its run', () => {
    const copy = { ...compressed() };
    const refused = () => createRasterPlaneStore().plane(copy, layout);
    expect(refused).toThrow(ValidationError);
    expect(refused).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
  });

  it('invert a plane once into a run of 255 less each sample', () => {
    const store = createRasterPlaneStore();
    const plane = compressed();
    const run = store.inverted(plane);
    expect(inflateZlib(contiguousStreamBytes(joinFlateRuns([run]))).data).toStrictEqual(Uint8Array.of(255, 214, 52, 0, 248, 246));
    expect(store.inverted(plane)).toBe(run);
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
});
