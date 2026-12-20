import type { IllustratorDocument, Item, PathGeometry, Stroke } from './illustratorDocument.ts';

import { UnsupportedFeatureError, createDocument, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { drawPage } from '../page/drawPage.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { prepareDocument } from './prepareDocument.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
const outline = {
  start: [10, 10],
  segments: [
    { kind: 'line', to: [20, 10] },
    { kind: 'line', to: [20, 20] },
    { kind: 'line', to: [10, 20] },
  ],
} as const;
// The outline without a closed field, or with the one given.
const square = (closed?: boolean): PathGeometry => ({ subpaths: [closed === undefined ? outline : { ...outline, closed }] });
const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
const board = (items: ReadonlyArray<Item>): IllustratorDocument => ({
  artboards: [{ width: 100, height: 70 }],
  layers: [{ name: 'Art', items }],
  lastModified: date,
});
const stroked = (style: Partial<Stroke>, closed?: boolean): Item => ({ kind: 'path', geometry: square(closed), stroke: { paint: black, width: 1, ...style } });
describe('fields the writer reads but does not write', () => {
  it('writes the same bytes for the closing and stroke style fields at their defaults as without them', () => {
    const defaults = writeIllustratorPdf(board([stroked({ cap: 'butt', join: 'miter', miterLimit: 10, dash: { array: [], phase: 0 } }, true)]));
    expect(defaults).toStrictEqual(writeIllustratorPdf(board([stroked({})])));
  });

  // Each value is one step from the default, and each place is reached through a group, a clipping group's clip or a compound path's second member.
  it.each([
    { case: 'an open subpath', item: stroked({}, false), reason: 'illustrator-open-path' },
    {
      case: 'an open clip in a group',
      item: { kind: 'group', items: [{ kind: 'clipGroup', clip: square(false), items: [stroked({})] }] },
      reason: 'illustrator-open-path',
    },
    {
      case: 'an open second member of a compound path',
      item: { kind: 'path', geometry: { subpaths: [...square().subpaths, ...square(false).subpaths] }, fill: { paint: black } },
      reason: 'illustrator-open-path',
    },
  ] as const satisfies Array<{ case: string; item: Item; reason: string }>)('refuses $case with $reason', ({ item, reason }) => {
    const write = (): void => {
      writeIllustratorPdf(board([item]));
    };
    expect(write).toThrow(UnsupportedFeatureError);
    expect(write).toThrow(expect.objectContaining({ reason }));
  });

  // A second artboard that validates on its own, so only the count is refused.
  const twoBoards: IllustratorDocument = {
    ...board([stroked({})]),
    artboards: [
      { width: 100, height: 70 },
      { x: 150, y: -20, width: 60, height: 40, name: 'Second' },
    ],
  };

  // Admitting one feature leaves the other refused, so a document with both is refused for the one not admitted.
  it.each([
    { admitted: 'illustrator-open-path', reason: 'illustrator-artboards' },
    { admitted: 'illustrator-artboards', reason: 'illustrator-open-path' },
  ] as const)('refuses $reason when only $admitted is admitted', ({ admitted, reason }) => {
    const both = { ...twoBoards, layers: board([stroked({}, false)]).layers };
    const prepare = (): void => {
      prepareDocument(both, undefined, [admitted]);
    };
    expect(prepare).toThrow(UnsupportedFeatureError);
    expect(prepare).toThrow(expect.objectContaining({ reason }));
    expect(() => prepareDocument(both, undefined, ['illustrator-open-path', 'illustrator-artboards'])).not.toThrow();
  });

  it.each([
    { entry: 'writeIllustratorPdf', write: (document: IllustratorDocument) => writeIllustratorPdf(document) },
    { entry: 'writeNative', write: (document: IllustratorDocument) => writeNative(document) },
    { entry: 'drawPage', write: (document: IllustratorDocument) => drawPage(createDocument(), document) },
  ])('refuses two artboards through $entry, and writes the first of them alone', ({ write }) => {
    expect(() => write(twoBoards)).toThrow(UnsupportedFeatureError);
    expect(() => write(twoBoards)).toThrow(expect.objectContaining({ reason: 'illustrator-artboards' }));
    expect(() => write({ ...twoBoards, artboards: twoBoards.artboards.slice(0, 1) })).not.toThrow();
  });

  // A document prepared from one artboard does not let the native writer or the page drawer write a document of two.
  it.each([
    { entry: 'writeNative', write: () => writeNative(twoBoards, {}, prepareDocument({ ...twoBoards, artboards: twoBoards.artboards.slice(0, 1) })) },
    { entry: 'drawPage', write: () => drawPage(createDocument(), twoBoards, prepareDocument({ ...twoBoards, artboards: twoBoards.artboards.slice(0, 1) })) },
  ])('refuses two artboards through $entry given a document prepared from the first', ({ write }) => {
    expect(write).toThrow(expect.objectContaining({ reason: 'illustrator-artboards' }));
  });

  // ISO 32000-1:2008, 8.4.3.6: an empty array is a solid line whatever its phase.
  it('writes an empty dash array with a phase as a solid line', () => {
    expect(writeIllustratorPdf(board([stroked({ dash: { array: [], phase: 3 } })]))).toStrictEqual(writeIllustratorPdf(board([stroked({})])));
  });
});
