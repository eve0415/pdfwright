import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The ArrayBuffer bytes still held after collections that each run in a later task; the node project starts its workers with --expose-gc.
const heldBuffers = async (): Promise<number> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  for (let pass = 0; pass < 3; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
  const usage = node.memoryUsage();
  if (!('arrayBuffers' in usage) || typeof usage.arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no arrayBuffers');
  }
  return usage.arrayBuffers;
};

const SOURCES = 100;
const MEBIBYTE = 1024 * 1024;
const WHITE = { x: 0.9505, y: 1, z: 1.089 };
const gammaOf = (index: number): number => 1 + index / 1000;

// A page that draws SOURCES images of one RGB sample, each in the ColorSpace that `spaceOf` gives for its index, with `objects` added to the file.
const imagesIn = (spaceOf: (index: number) => string, objects: ReadonlyArray<TestObject> = []): LoadedDocument => {
  const numbers = Array.from({ length: SOURCES }, (_, index) => index);
  return loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          {
            number: 3,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<<${numbers.map(index => `/I${String(index)} ${String(5 + index)} 0 R`).join('')}>>>>/Contents 4 0 R>>`,
          },
          { number: 4, body: streamBody('', numbers.map(index => `/I${String(index)} Do`).join(' ')) },
          ...numbers.map(index => ({
            number: 5 + index,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace${spaceOf(index)}`, '\u0010\u0080\u00C0'),
          })),
          ...objects,
        ],
      },
    ]).bytes,
  );
};

const calibratedImages = (): LoadedDocument => imagesIn(index => `[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${String(gammaOf(index))} 1 1]>>]`);

const PADDING = 200_000;

// The sRGB profile followed by PADDING zero bytes that its header counts (ICC.1:2010, 7.2.2).
const paddedProfile = (): Uint8Array => {
  const bytes = new Uint8Array(srgbBytes.length + PADDING);
  bytes.set(srgbBytes);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  return bytes;
};

// A row cache takes 512 KiB, so one for each source would take 50 MiB.
describe('the memory colour transforms hold', () => {
  it('holds no row cache for the images of a converted document that is not saved yet', async () => {
    const document = calibratedImages();
    const before = await heldBuffers();
    const report = convertToCmyk(document, {
      sourceRgbProfile: srgbBytes,
      outputProfile: fograBytes,
      outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    });
    const held = (await heldBuffers()) - before;
    expect(report.images.converted).toBe(SOURCES);
    expect(held).toBeLessThan(8 * MEBIBYTE);
    // The images are produced from their sources when the document is saved.
    expect(document.save().toBytes().length).toBeGreaterThan(SOURCES);
  });

  it('holds one copy of the profile that the images of a converted document share', async () => {
    const number = 5 + SOURCES;
    const document = imagesIn(() => `[/ICCBased ${String(number)} 0 R]`, [{ number, body: streamBody('/N 3', latin1Text(paddedProfile())) }]);
    const before = await heldBuffers();
    const report = convertToCmyk(document, {
      sourceRgbProfile: srgbBytes,
      outputProfile: fograBytes,
      outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    });
    const held = (await heldBuffers()) - before;
    expect(report.images.converted).toBe(SOURCES);
    // A copy for each image would take 20 MB.
    expect(held).toBeLessThan(8 * MEBIBYTE);
    expect(document.save().toBytes().length).toBeGreaterThan(SOURCES);
  });

  it('makes the row cache of a transform when it converts its first 8-bit row', async () => {
    const destination = parseIccProfile(fograBytes);
    const before = await heldBuffers();
    const transforms = Array.from({ length: SOURCES }, (_, index) =>
      createColorTransform({ kind: 'calRGB', whitePoint: WHITE, gamma: [gammaOf(index), 1, 1], matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] }, destination, {
        intent: 'relativeColorimetric',
        blackPointCompensation: false,
      }),
    );
    for (const { convert } of transforms) {
      convert(Float64Array.of(0.1, 0.5, 0.7), new Float64Array(4));
    }
    const unused = (await heldBuffers()) - before;
    for (const { convertRow8 } of transforms) {
      convertRow8(Uint8Array.of(16, 128, 192), new Uint8Array(4), 1);
    }
    const used = (await heldBuffers()) - before;
    expect(unused).toBeLessThan(8 * MEBIBYTE);
    expect(used).toBeGreaterThan(SOURCES * 512 * 1024);
  });
});
