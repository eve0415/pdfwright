import type { FillRule, Item, Paint, PathItem, Subpath } from '../model/illustratorDocument.ts';
import type { SkippedNativeContent } from '../read/skippedNativeContent.ts';

import { readNative } from '../read/readNative.ts';

import { savedNative, savedPath } from './nativeBuilder.ts';
import { thrown } from './nativeEdits.ts';
import { date } from './nativeFixtures.ts';

export type Points = ReadonlyArray<readonly [number, number]>;
export const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
// The stroke style the reader gives a stroke painted under 0 J 0 j 10 M []0 d, which is also the model's default.
export const solidStyle = { cap: 'butt', join: 'miter', miterLimit: 10, dash: { array: [], phase: 0 } } as const;
export const magenta = { kind: 'process', cmyk: [0, 1, 0, 0] } as const;
// Each outline has its own coordinates, so a needle naming one of its points finds only that outline.
export const outline = (x: number): Points => [
  [x, 10],
  [x + 20, 10],
  [x + 20, 30],
  [x, 10],
];
export const first: Points = outline(1);
export const second: Points = outline(2);
export const third: Points = outline(3);
export const fourth: Points = outline(4);
export const subpathOf = (points: Points): Subpath => {
  const [start = [0, 0], ...rest] = points;
  return { start, segments: rest.map(to => ({ kind: 'line', to, anchor: 'corner' })), closed: true };
};
export const openSubpathOf = (points: Points): Subpath => ({ ...subpathOf(points), closed: false });
export const filled = (points: ReadonlyArray<Points>, paint: Paint, fillRule: FillRule = 'nonzero'): PathItem => ({
  kind: 'path',
  locked: false,
  geometry: { subpaths: points.map(subpathOf), fillRule },
  fill: { paint, overprint: false },
});
// Every value a fill uses, set as files saved by Illustrator set it before the paths of a layer.
export const blackFill: ReadonlyArray<string> = ['0 O', '0 0 0 1 k', '0 1 0 0 0 Xy', '0 XR'];
export const defaultStyle = '0 J 0 j 1 w 10 M []0 d';
export const read = (...bodies: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<ReadonlyArray<Item>> =>
  readNative(savedNative(bodies, date), date).document.layers.map(layer => layer.items);

export const clipped = (inside: string, after: ReadonlyArray<string>): Array<string> => [
  ...blackFill,
  '0 Ae',
  'q',
  inside,
  ...savedPath(first, ['f']),
  ...savedPath(second, ['h', 'W', 'n']),
  'Q',
  '9 () XW',
  ...after,
  ...savedPath(third, ['f']),
];
// A path filled and stroked with the given paint lines, after every other value they use, and the item it reads as.
export const fillAndStroke = (fill: string, stroke: string): Array<string> => [...blackFill, '0 R', defaultStyle, fill, stroke, ...savedPath(first, ['b'])];
export const painted = (fill: Paint, stroke: Paint): PathItem => ({
  ...filled([first], fill),
  stroke: { paint: stroke, width: 1, overprint: false, ...solidStyle },
});
export const stroked = (style: ReadonlyArray<string>, operator = 's'): Array<string> => [
  '0 R',
  '0 0 0 1 K',
  ...blackFill,
  defaultStyle,
  ...style,
  ...savedPath(first, [operator]),
];

export const readBody = (
  body: ReadonlyArray<string>,
): { readonly bytes: Uint8Array; readonly items: ReadonlyArray<Item<Uint8Array>>; readonly skipped: ReadonlyArray<SkippedNativeContent> } => {
  const bytes = savedNative([body], date);
  const read = readNative(bytes, date);
  return { bytes, items: read.document.layers[0]?.items ?? [], skipped: read.skipped };
};
export const refusal = (bytes: Uint8Array): Error | undefined => thrown(() => readNative(bytes, date, 'refuse'));

// A layer body that holds an object the given number of times between two paths that are read.
export const repeated = (object: ReadonlyArray<string>, count: number): Array<string> => [
  ...blackFill,
  ...savedPath(second, ['f']),
  ...Array.from({ length: count }, () => object).flat(),
  ...savedPath(first, ['f']),
];
