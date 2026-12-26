import type { Artboard, IllustratorDocument, Item, Layer, PathGeometry } from '../model/illustratorDocument.ts';

import { ValidationError, createDocument, pdfDate } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { IllustratorValidationError } from '../error/illustratorValidationError.ts';
import { prepareDocument } from '../model/prepareDocument.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { drawPage } from './drawPage.ts';
import { refuseDeepItems } from './pageNesting.ts';

// A 10 by 10 square with its lower-left corner at x 0.
const square = (x: number): PathGeometry => ({
  subpaths: [
    {
      start: [x, 0],
      segments: [
        { kind: 'line', to: [x + 10, 0] },
        { kind: 'line', to: [x + 10, 10] },
        { kind: 'line', to: [x, 10] },
      ],
    },
  ],
});
const path = (x = 0): Item => ({ kind: 'path', geometry: square(x), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } });
const raster = (x = 0): Item => ({
  kind: 'raster',
  width: 1,
  height: 1,
  bounds: { x, y: 0, width: 10, height: 10 },
  color: { space: 'cmyk', samples: new Uint8Array(4) },
});
const clip = (x: number, ...items: ReadonlyArray<Item>): Item => ({ kind: 'clipGroup', clip: square(x), items });
const group = (...items: ReadonlyArray<Item>): Item => ({ kind: 'group', items });
const times = (count: number, around: (item: Item) => Item, item: Item): Item => Array.from({ length: count }).reduce<Item>(nested => around(nested), item);
const inGroups = (count: number, item: Item): Item => times(count, group, item);
const inClips = (count: number, item: Item): Item => times(count, inner => clip(0, inner), item);

const BOARD: Artboard = { width: 100, height: 70 };
const documentOf = (layers: ReadonlyArray<Omit<Layer, 'name'>>, artboards: ReadonlyArray<Artboard> = [BOARD]): IllustratorDocument => ({
  artboards,
  layers: layers.map((layer, index) => ({ name: `Layer ${String(index)}`, ...layer })),
  lastModified: pdfDate({ year: 2026, month: 12, day: 27, hour: 0, minute: 0, second: 0, offset: 'Z' }),
});

// The place the refusal names, 'written' for a document the writer writes, or the error's name.
const outcomeOf = (document: IllustratorDocument): string => {
  try {
    writeIllustratorPdf(document);
    return 'written';
  } catch (error: unknown) {
    return error instanceof IllustratorValidationError && error.illustratorReason === 'illustrator-page-nesting'
      ? (error.message.split(' ')[0] ?? '')
      : String(error);
  }
};

const nestedPlace = (levels: number): string => `layers[0]${'.items[0]'.repeat(levels + 1)}`;

describe('artwork nested past what a page can hold', () => {
  it.each([
    { case: 'a path in groups', nested: (count: number) => ({ items: [inGroups(count, path())] }), most: 8 },
    { case: 'a path in clipping groups', nested: (count: number) => ({ items: [inClips(count, path())] }), most: 26 },
    { case: 'a raster in clipping groups', nested: (count: number) => ({ items: [inClips(count, raster())] }), most: 25 },
    { case: 'an empty clipping group in clipping groups', nested: (count: number) => ({ items: [inClips(count, clip(0))] }), most: 26 },
    { case: 'a path in groups of a layer below opacity 1', nested: (count: number) => ({ opacity: 0.5, items: [inGroups(count, path())] }), most: 7 },
  ])('writes $case $most deep and refuses it one deeper', ({ nested, most }) => {
    expect([outcomeOf(documentOf([nested(most)])), outcomeOf(documentOf([nested(most + 1)]))]).toStrictEqual(['written', nestedPlace(most + 1)]);
  });

  it('names the place of the first item too deep', () => {
    const deep = group(path(), inGroups(7, clip(0, clip(0, path()), clip(0, path(), clip(0, path())))));
    const layers = [{ items: [path()] }, { visible: false, items: [inGroups(9, path())] }, { items: [path(), path(), deep] }];
    expect(outcomeOf(documentOf(layers))).toBe(`layers[2].items[2].items[1]${'.items[0]'.repeat(7)}.items[1].items[1].items[0]`);
  });

  it('writes a hidden layer nested deeper, and an item that paints on none of several pages', () => {
    const second: Artboard = { x: 200, y: 0, width: 100, height: 70 };
    const offPages = [inGroups(9, path(150)), inClips(27, path(50)), clip(150, inClips(27, path()))];
    expect([
      outcomeOf(documentOf([{ visible: false, items: [inGroups(9, path())] }, { items: [path()] }])),
      outcomeOf(documentOf([{ items: [path(), ...offPages.slice(0, 1), ...offPages.slice(2)] }], [BOARD, second])),
      outcomeOf(documentOf([{ items: [path(), ...offPages.slice(0, 1)] }])),
      outcomeOf(documentOf([{ items: [path(), inGroups(9, group(path(150), path(250)))] }], [BOARD, second])),
    ]).toStrictEqual(['written', 'written', `layers[0].items[1]${'.items[0]'.repeat(9)}`, `layers[0].items[1]${'.items[0]'.repeat(9)}.items[1]`]);
  });
});

// Whether the page builder itself refuses the document, which knows nothing of the levels counted here.
const drawn = (document: IllustratorDocument): boolean => {
  try {
    drawPage(createDocument(), document, prepareDocument(document));
    return true;
  } catch (error: unknown) {
    if (error instanceof ValidationError) {
      return false;
    }
    throw error;
  }
};
const accepted = (document: IllustratorDocument): boolean => {
  try {
    refuseDeepItems(document, 5);
    return true;
  } catch (error: unknown) {
    if (error instanceof IllustratorValidationError) {
      return false;
    }
    throw error;
  }
};

describe('properties', () => {
  // Mostly the first page, so that nested clips often meet, and else across its edge, between the pages and on the second.
  const place = fc.oneof({ weight: 30, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.constantFrom(95, 150, 200) });
  const leaf = fc
    .tuple(
      fc.constantFrom(path, raster, (x: number) => clip(x)),
      place,
    )
    .map(([make, x]) => make(x));
  // From outermost to innermost, a group or a clipping group with now and then a second item beside the nest.
  const container = fc.record({ around: fc.oneof(fc.constant(undefined), place), beside: fc.option(leaf, { nil: undefined, freq: 8 }) });
  const nest = fc.tuple(fc.array(container, { minLength: 4, maxLength: 28, size: 'max' }), leaf).map(([containers, innermost]) =>
    containers.reduceRight<Item>((inner, { around, beside }) => {
      const items = beside === undefined ? [inner] : [beside, inner];
      return around === undefined ? group(...items) : clip(around, ...items);
    }, innermost),
  );
  const layer = fc.record({ visible: fc.boolean(), opacity: fc.constantFrom(1, 0.5), items: fc.array(nest, { minLength: 1, maxLength: 2 }) });
  const boards = fc.constantFrom<ReadonlyArray<Artboard>>([BOARD], [BOARD, { x: 200, y: 0, width: 100, height: 70 }]);

  it('refuses a document exactly when the page builder cannot draw it', async () => {
    await fc.assert(
      fc.property(fc.array(layer, { minLength: 1, maxLength: 2 }), boards, (layers, artboards) => {
        const document = documentOf(layers, artboards);
        expect(accepted(document)).toBe(drawn(document));
      }),
    );
  });
});
