import type { RenderedPage } from './renderPage.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// An 8 by 8 page at one pixel a point, its content in one stream or in several.
const render = (content: string | ReadonlyArray<string>): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, entries: '/CropBox[0 0 8 8]' }] })), 0, { size: PPI_72 });

type Vertex = readonly [x: number, y: number];

// Vertices on the half-pixel grid of the page and a little beyond it, so that edges also cross the page box.
const vertex: fc.Arbitrary<Vertex> = fc.tuple(fc.integer({ min: -2, max: 18 }), fc.integer({ min: -2, max: 18 })).map(([x, y]): Vertex => [x / 2, y / 2]);
const polygon = fc.array(vertex, { minLength: 3, maxLength: 6 });
const polygons = fc.array(polygon, { minLength: 1, maxLength: 3 });
const rule = fc.constantFrom('f', 'f*');

// Each subpath as m, l and h operators.
const pathOperators = (subpaths: ReadonlyArray<ReadonlyArray<Vertex>>): Array<string> =>
  subpaths.flatMap(points => [...points.map(([x, y], index) => `${String(x)} ${String(y)} ${index === 0 ? 'm' : 'l'}`), 'h']);

// One paint: a fill colour or a stroke width and colour, a path and its painting operator, each item one operator.
const paint = fc.oneof(
  fc
    .tuple(polygons, rule, fc.integer({ min: 0, max: 5 }))
    .map(([subpaths, operator, tint]) => [`${String(tint / 5)} 0 0.6 rg`, ...pathOperators(subpaths), operator]),
  fc
    .tuple(polygons, fc.integer({ min: 1, max: 6 }), fc.integer({ min: 0, max: 5 }))
    .map(([subpaths, width, tint]) => [`${String(width / 2)} w`, `0 ${String(tint / 5)} 0.4 RG`, ...pathOperators(subpaths), 'S']),
);
const paints = fc.array(paint, { minLength: 1, maxLength: 4 });

describe('properties', () => {
  it('renders a page twice to identical bytes and warnings', async () => {
    await fc.assert(
      fc.property(paints, items => {
        const document = loadDocument(textPdfBytes({ pages: [{ content: items.flat().join(' '), entries: '/CropBox[0 0 8 8]' }] }));
        const first = renderPage(document, 0, { size: PPI_72 });
        const second = renderPage(document, 0, { size: PPI_72 });
        expect([[...second.rgba], second.warnings]).toStrictEqual([[...first.rgba], first.warnings]);
      }),
    );
  });

  // ISO 32000-1:2008, 8.5.3.3: the nonzero rule tests whether the winding number is 0 and the even-odd rule its parity, and reversing a subpath negates the winding number it adds everywhere.
  it('fills a path and the same path with every subpath reversed to identical pixels', async () => {
    await fc.assert(
      fc.property(polygons, rule, (subpaths, operator) => {
        const forward = render(`${pathOperators(subpaths).join(' ')} ${operator}`);
        const reversed = render(`${pathOperators(subpaths.map(points => points.toReversed())).join(' ')} ${operator}`);
        expect([...reversed.rgba]).toStrictEqual([...forward.rgba]);
      }),
    );
  });

  // ISO 32000-1:2008, 7.8.2 and Table 30: a page's content streams are read as if concatenated, and the division between them may fall at any boundary between tokens, inside an operation's operands too.
  it('draws content split across two content streams between any two tokens to identical pixels', async () => {
    await fc.assert(
      fc.property(
        paints.chain(items => {
          const tokens = items.flat().join(' ').split(' ');
          return fc.tuple(fc.constant(tokens), fc.integer({ min: 0, max: tokens.length }));
        }),
        ([tokens, at]) => {
          const whole = render(tokens.join(' '));
          const split = render([tokens.slice(0, at).join(' '), tokens.slice(at).join(' ')]);
          expect([[...split.rgba], split.warnings]).toStrictEqual([[...whole.rgba], whole.warnings]);
        },
      ),
    );
  });

  // ISO 32000-1:2008, 8.4.2: q and Q save and restore the graphics state, and each paint sets every parameter it uses, so wrapping each paint in q and Q changes nothing drawn.
  it('draws each paint wrapped in q and Q to identical pixels', async () => {
    await fc.assert(
      fc.property(paints, items => {
        const plain = render(items.flat().join(' '));
        const wrapped = render(items.map(operators => `q ${operators.join(' ')} Q`).join(' '));
        expect([[...wrapped.rgba], wrapped.warnings]).toStrictEqual([[...plain.rgba], plain.warnings]);
      }),
    );
  });

  // Operators that change the graphics state and paint nothing: the CTM, the fill and stroke colours, the line width and the clip (ISO 32000-1:2008, 8.4.2, 8.5.4).
  const stateChange = fc.oneof(
    fc
      .tuple(fc.constantFrom(1, 2), fc.integer({ min: -2, max: 2 }), fc.integer({ min: -2, max: 2 }))
      .map(([scale, x, y]) => `${String(scale)} 0 0 ${String(scale)} ${String(x)} ${String(y)} cm`),
    fc.integer({ min: 1, max: 5 }).map(tint => `${String(tint / 5)} 0 0 rg ${String(tint / 5)} 0 0 RG`),
    fc.integer({ min: 2, max: 6 }).map(width => `${String(width)} w`),
    fc
      .tuple(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 0, max: 6 }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }))
      .map(([x, y, width, height]) => `${String(x)} ${String(y)} ${String(width)} ${String(height)} re W n`),
  );
  // Paints that use the current state rather than set it.
  const statePaint = fc.tuple(polygons, fc.constantFrom('f', 'f*', 'S')).map(([subpaths, operator]) => [...pathOperators(subpaths), operator].join(' '));

  // ISO 32000-1:2008, 8.4.2: Q restores the state q saved, so state changed between them reaches nothing painted after Q.
  it('draws content after q and Q as if the state changes between them were absent', async () => {
    await fc.assert(
      fc.property(fc.array(stateChange, { minLength: 1, maxLength: 4 }), fc.array(statePaint, { minLength: 1, maxLength: 3 }), (changes, after) => {
        const plain = render(after.join(' '));
        const isolated = render(`q ${changes.join(' ')} Q ${after.join(' ')}`);
        expect([[...isolated.rgba], isolated.warnings]).toStrictEqual([[...plain.rgba], plain.warnings]);
      }),
    );
  });
});
