import type { FlateRun } from '@pdfwright/core';

import { ValidationError, contiguousStreamBytes, createImagePlaneEncoder, inflateZlib, joinFlateRuns, md5 } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { storedBlockData } from '../testing/storedDeflate.ts';

import { createRasterPlaneStore, sampleBytes, sampleDigest } from './rasterPlanes.ts';

const samples = Uint8Array.of(0, 41, 203, 255, 7, 9);
const layout = { width: 3, height: 2, components: 1 } as const;
const compressed = () => {
  const encoder = createImagePlaneEncoder(layout);
  encoder.push(samples);
  return encoder.finish();
};

describe('raster samples', () => {
  it('read the same from an array and from a compressed plane', () => {
    expect([sampleBytes(samples), sampleBytes(compressed())]).toStrictEqual([samples, samples]);
    expect([sampleDigest(samples), sampleDigest(compressed())]).toStrictEqual([md5(samples), md5(samples)]);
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
    const image = store.image(first, second);
    expect(store.image(first, second)).toBe(image);
    expect([store.image(second, second), store.image(first, first)].includes(image)).toBe(false);
  });
});
