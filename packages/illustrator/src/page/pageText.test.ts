import type { GradientPaint, Group, IllustratorDocument, Item, PageText } from '../model/illustratorDocument.ts';

import { loadDocument, pdfDate } from '@pdfwright/core';
import { extractText, listFonts } from '@pdfwright/core/inspect';
import { renderPage } from '@pdfwright/core/render';
import { describe, expect, it } from 'vitest';

import { labelTrueType } from '../testing/labelFonts.ts';
import { readIllustratorPdf } from '../testing/readIllustratorPdf.ts';
import { outlineText } from '../text/outlineText.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

const FONT = labelTrueType();
const FILL = { paint: { kind: 'process', cmyk: [0.2, 0.9, 0.4, 0.1] } } as const;
const GRADIENT = {
  kind: 'gradient',
  gradient: {
    shape: { kind: 'linear', start: [0, 0], end: [100, 0] },
    stops: [
      { offset: 0, midpoint: 0.5, color: FILL.paint },
      { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
    ],
  },
} as const satisfies GradientPaint;
const LINE = { text: 'xol', font: FONT, fontSize: 64, matrix: [1, 0, 0, 1, 20, 30] } as const satisfies PageText;

const outlinesOf = ({ text, font, fontSize, matrix }: PageText): Group => {
  const group = outlineText(font, text, { fontSize, matrix, fill: FILL });
  if (group === undefined) {
    throw new Error('the line has no outline');
  }
  return group;
};
const labelOf = (line: PageText): Group => ({ ...outlinesOf(line), pageText: line });

const write = (items: ReadonlyArray<Item>, boards = 1): Uint8Array<ArrayBuffer> =>
  writeIllustratorPdf(
    {
      artboards: Array.from({ length: boards }, (_, index): IllustratorDocument['artboards'][number] => ({ width: 200, height: 120, x: index * 210 })),
      layers: [{ name: '名入れ', items }],
      lastModified: pdfDate({ year: 2026, month: 12, day: 31, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    },
    { compatibility: 'illustrator-17', fractionDigits: 10 },
  );
const glyphsOn = (bytes: Uint8Array, page = 0) => extractText(loadDocument(bytes), page).glyphs.map(({ text, origin }) => [text, ...origin]);
const pixels = (bytes: Uint8Array): Uint8ClampedArray => renderPage(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 150 } }).rgba;

describe('live text in place of a group', () => {
  // x is 512 and o is 448 of 1,024 units wide, so at 64 points they take 32 and 28.
  it.each([
    { case: 'upright', line: LINE, places: [20, 30, 52, 30, 80, 30] },
    { case: 'spaced', line: { ...LINE, characterSpacing: 5 }, places: [20, 30, 57, 30, 90, 30] },
    { case: 'mirrored', line: { ...LINE, matrix: [-1, 0, 0, 1, 180, 30] }, places: [180, 30, 148, 30, 120, 30] },
  ] as const)('shows the characters $case on the page', ({ line, places }) => {
    const [ax, ay, bx, by, cx, cy] = places;
    expect(glyphsOn(write([labelOf(line)]))).toStrictEqual([
      ['x', ax, ay],
      ['o', bx, by],
      ['l', cx, cy],
    ]);
  });

  it('draws the pixels of the outlines, which the native copy keeps', () => {
    const live = write([labelOf(LINE)]);
    const outlined = write([outlinesOf(LINE)]);
    expect(pixels(live)).toStrictEqual(pixels(outlined));
    expect(glyphsOn(outlined)).toStrictEqual([]);
    expect(readIllustratorPdf(live).document).toStrictEqual(readIllustratorPdf(outlined).document);
  });

  it('embeds a font once for all pages, each with its own line', () => {
    const second = { ...LINE, text: 'ol', matrix: [1, 0, 0, 1, 230, 30] } as const;
    const bytes = write([labelOf(LINE), labelOf(second)], 2);
    expect([0, 1].map(page => glyphsOn(bytes, page).map(([text]) => text))).toStrictEqual([
      ['x', 'o', 'l'],
      ['o', 'l'],
    ]);
    expect(listFonts(loadDocument(bytes)).fonts).toHaveLength(1);
  });

  it('takes the same fill said in another way', () => {
    const [head, ...others] = outlinesOf(LINE).items;
    if (head?.kind !== 'path') {
      throw new Error('the line has no outline');
    }
    const said = { ...head, fill: { overprint: false, paint: { cmyk: FILL.paint.cmyk, kind: 'process' } } } as const satisfies Item;
    expect(glyphsOn(write([{ ...labelOf(LINE), items: [said, ...others] }]))).toHaveLength(3);
  });

  it('counts one level for the text, and none for the outlines it stands for', () => {
    const nested = Array.from({ length: 8 }).reduce<Item>(item => ({ kind: 'group', items: [item] }), labelOf(LINE));
    expect(glyphsOn(write([nested]))).toHaveLength(3);
  });

  const { items } = outlinesOf(LINE);
  const [first, ...rest] = items;
  it.each([
    { case: 'a group with opacity', group: { opacity: 0.5 } },
    { case: 'an isolated group', group: { isolated: true } },
    { case: 'a blend mode', group: { blendMode: 'Multiply' } },
    { case: 'two fills', group: { items: [{ ...first, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }, ...rest] } },
    { case: 'a stroke', group: { items: [{ ...first, stroke: { paint: FILL.paint, width: 1 } }, ...rest] } },
    { case: 'a group among the items', group: { items: [{ kind: 'group', items }] } },
    { case: 'no characters', group: { pageText: { ...LINE, text: '' } } },
    { case: 'a font size of 0', group: { pageText: { ...LINE, fontSize: 0 } } },
    { case: 'a gradient', group: { items: [{ ...first, fill: { paint: GRADIENT } }] } },
    { case: 'overprint on one alone', group: { items: [{ ...first, fill: { ...FILL, overprint: true } }, ...rest] } },
    { case: 'no font', group: { pageText: { ...LINE, font: undefined } } },
    { case: 'a font size the page writes as 0', group: { pageText: { ...LINE, fontSize: 1e-11, matrix: [1e12, 0, 0, 1e12, 0, 0] } } },
    { case: 'a matrix the page writes without area', group: { pageText: { ...LINE, matrix: [1e-11, 0, 0, 1e-11, 0, 0] } } },
    { case: 'an endless spacing', group: { pageText: { ...LINE, characterSpacing: Number.POSITIVE_INFINITY } } },
  ])('refuses $case', ({ group }) => {
    const item: unknown = { ...labelOf(LINE), ...group };
    // @ts-expect-error -- some of these are not groups the types allow, as a caller without type checking can pass them.
    expect(() => write([item])).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });
});
