import type { IllustratorDocument, Item, Layer, Point, RasterItem, RasterSamples, Segment } from '../model/illustratorDocument.ts';

import { createImagePlaneEncoder, pdfDate } from '@pdfwright/core';
import { isUint8Array } from '@pdfwright/core/codec';
import { describe, expect, it } from 'vitest';

import { prepareDocument } from '../model/prepareDocument.ts';

import { createNativeWriter } from './nativeWriter.ts';
import { writeLayer } from './writeLayer.ts';
import { writeNative, writeNativeRuns } from './writeNative.ts';
import { writeRaster } from './writeRaster.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap and ArrayBuffer bytes still held after two collections; the node project starts its workers with --expose-gc, and a typed array of a few bytes lives on the heap rather than in an ArrayBuffer of its own.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  gc();
  gc();
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || !('arrayBuffers' in usage)) {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  const { heapUsed, arrayBuffers } = usage;
  if (typeof heapUsed !== 'number' || typeof arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return heapUsed + arrayBuffers;
};

const LINES = 216_000;

// A coordinate with ten fractional digits, as the native path lines write them.
const coordinate = (index: number, scale: number): string => (index * scale).toFixed(10);

const PATHS = 6000;
const SEGMENTS = 12;

// 6,000 closed paths of 12 cubic segments, each point its own object and the last segment ending on the start object: 216,000 point objects.
const generatedItems = (): Array<Item> => {
  const items: Array<Item> = [];
  for (let index = 0; index < PATHS; index++) {
    const x = 20 + (index % 80) * 7.123456789;
    const y = 20 + Math.floor(index / 80) * 3.987654321;
    const start: Point = [x, y];
    const segments: Array<Segment> = [];
    for (let segment = 1; segment <= SEGMENTS; segment++) {
      segments.push({
        kind: 'curve',
        control1: [x + segment * 0.1111111, y - 0.3333333],
        control2: [x - 0.7777777, y + segment * 0.2222222],
        to: segment === SEGMENTS ? start : [x + segment * 0.2468013 + index * 1e-7, y - segment * 0.1357924],
      });
    }
    items.push({
      kind: 'path',
      geometry: { subpaths: [{ start, segments }] },
      fill: { paint: { kind: 'process', cmyk: [0.1, 0.2, 0.3, 0.4] } },
      stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0.5 },
    });
  }
  return items;
};

describe('native writer memory', () => {
  it('holds at most four times the text of 216,000 path lines it has written', () => {
    const before = heldBytes();
    const writer = createNativeWriter();
    // Each line is built inside the loop, so no line outlives its call and only the writer holds the text.
    for (let index = 0; index < LINES; index++) {
      writer.line(`${coordinate(index, 0.0123456789)} ${coordinate(index, 0.987654321)} ${index % 2 === 0 ? 'L' : 'l'}`);
      if (index % 1000 === 0) {
        writer.line(coordinate(index, 0.0001), '0.25', '0.5', '0.75', 'k');
      }
    }
    const held = heldBytes() - before;
    const text = writer.offset;
    expect(text).toBeGreaterThan(7_000_000);
    expect(held).toBeLessThanOrEqual(4 * text);
  });

  it('holds at most four times the layer text while writing 216,000 path points through writeNativeRuns', () => {
    const items = generatedItems();
    let sampling = false;
    let baseline = 0;
    let largest = 0;
    const layer: Layer = {
      name: 'Art',
      // Every pass over the layer reads its items: the preparation, the layer text and the header's bounds.
      get items(): ReadonlyArray<Item> {
        if (sampling) {
          largest = Math.max(largest, heldBytes() - baseline);
        }
        return items;
      },
    };
    const document: IllustratorDocument = {
      artboards: [{ width: 600, height: 400 }],
      layers: [layer],
      lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 0, minute: 0, second: 0, offset: 'Z' }),
    };
    const text = ((): number => {
      const writer = createNativeWriter();
      writeLayer(writer, layer, { index: 0, xmlIdentifier: '', compatibility: 'illustrator-17' });
      return writer.offset;
    })();
    baseline = heldBytes();
    sampling = true;
    const runs = writeNativeRuns(document, { compatibility: 'illustrator-17' }, prepareDocument(document));
    sampling = false;
    expect(runs.runs.length).toBeGreaterThan(0);
    expect(text).toBeGreaterThan(6_000_000);
    expect(largest).toBeLessThanOrEqual(4 * text);
  });

  it('holds no second array of the layers’ bytes while it writes the form of PDFs saved with editing capabilities', () => {
    const side = 2000;
    const samples = new Uint8Array(side * side * 4);
    let sampling = false;
    let baseline = 0;
    const held: Array<number> = [];
    const document: IllustratorDocument = {
      artboards: [{ width: 600, height: 400 }],
      layers: [
        {
          name: 'Art',
          items: [{ kind: 'raster', width: side, height: side, bounds: { x: 0, y: 0, width: 100, height: 100 }, color: { space: 'cmyk', samples } }],
        },
      ],
      lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 0, minute: 0, second: 0, offset: 'Z' }),
      // The header reads the title after the layers are written and before the one array of the copy is made.
      get title(): string {
        if (sampling) {
          held.push(heldBytes() - baseline);
        }
        return 'Raster';
      },
    };
    const prepared = prepareDocument(document);
    baseline = heldBytes();
    sampling = true;
    const { bytes } = writeNative(document, {}, prepared);
    sampling = false;
    expect(bytes.length).toBeGreaterThan(samples.length);
    expect(held).not.toStrictEqual([]);
    expect(Math.max(...held)).toBeLessThan(samples.length / 2);
  });

  const swatch = { name: 'Plate', cmyk: [0, 1, 0, 0] } as const;
  const ink = (samples: RasterSamples): RasterItem['color'] => ({ space: 'process', swatch, samples, samplesAre: 'ink' });
  // The native copy stores a process swatch's ink amounts inverted, and CMYK samples as they are given.
  it.each([
    { case: 'a compressed plane', side: 2000, components: 4, compressed: true, color: (samples: RasterSamples) => ({ space: 'cmyk', samples }) as const },
    { case: 'a compressed plane it stores inverted', side: 4000, components: 1, compressed: true, color: ink },
    { case: 'an array it stores inverted', side: 4000, components: 1, compressed: false, color: ink },
  ] as const)('holds no second array of the samples while it joins $case', ({ side, components, compressed, color }) => {
    const array = new Uint8Array(side * side * components);
    const plane = createImagePlaneEncoder({ width: side, height: side, components });
    plane.push(array);
    const samples = compressed ? plane.finish() : array;
    const raster = createNativeWriter();
    writeRaster(
      raster,
      { kind: 'raster', width: side, height: side, bounds: { x: 0, y: 0, width: 100, height: 100 }, color: color(samples) },
      { itemPath: '' },
    );
    let baseline = 0;
    let largest = 0;
    const writer = createNativeWriter();
    for (const chunk of raster.chunks) {
      if (isUint8Array(chunk)) {
        writer.raw(chunk);
        continue;
      }
      writer.plane({
        ...chunk,
        *pieces() {
          let read = 0;
          for (const piece of chunk.pieces()) {
            read += piece.length;
            // Every sixteenth piece of 64 KiB, and the last.
            if (read % 2 ** 20 === 0 || read === chunk.byteLength) {
              largest = Math.max(largest, heldBytes() - baseline);
            }
            yield piece;
          }
        },
      });
    }
    baseline = heldBytes();
    const bytes = writer.finish();
    expect(bytes.length).toBeGreaterThan(array.length);
    expect(largest).toBeGreaterThan(array.length);
    expect(largest).toBeLessThan(bytes.length + array.length / 4);
  });
});
