import type { Gradient, IllustratorDocument } from './illustratorDocument.ts';

import { ValidationError, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { prepareDocument } from './prepareDocument.ts';

const cyan = { kind: 'process', cmyk: [1, 0, 0, 0] } as const;
const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
const ramp = (start: number, last: typeof cyan | typeof black): Gradient => ({
  name: 'G',
  shape: { kind: 'linear', start: [start, 5], end: [8, 5] },
  stops: [
    { offset: 0, color: cyan },
    { offset: 1, color: last },
  ],
});
const shaded = (...gradients: ReadonlyArray<Gradient>): IllustratorDocument => ({
  artboards: [{ width: 23, height: 41 }],
  layers: [
    {
      name: 'Ink',
      items: gradients.map(gradient => ({
        kind: 'path',
        geometry: {
          subpaths: [
            {
              start: [1, 1],
              segments: [
                { kind: 'line', to: [9, 1] },
                { kind: 'line', to: [9, 9] },
              ],
            },
          ],
        },
        fill: { paint: { kind: 'gradient', gradient } },
      })),
    },
  ],
  lastModified: pdfDate({ year: 2026, month: 9, day: 28, hour: 0, minute: 0, second: 0, offset: 'Z' }),
});

describe('prepared Illustrator documents', () => {
  it('validates layer opacity before calculating bounds and colours', () => {
    const document = {
      artboards: [{ width: 23, height: 41 }],
      layers: [{ name: 'Ink', opacity: 1, items: [] }],
      lastModified: pdfDate({ year: 2026, month: 9, day: 28, hour: 0, minute: 0, second: 0, offset: 'Z' }),
    };
    expect(prepareDocument(document)).toStrictEqual({
      bounds: { minX: 0, minY: 0, maxX: 23, maxY: 41 },
      colors: { spots: [], swatches: [], process: [], registration: false },
      gradients: { definitions: [], names: new Map() },
    });
    const prepare = () => prepareDocument({ ...document, layers: [{ name: 'Ink', opacity: 1 + Number.EPSILON, items: [] }] });
    expect(prepare).toThrow(ValidationError);
    expect(prepare).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  it('refuses one gradient name with two stop lists and names it once with one', () => {
    const conflicting = () => prepareDocument(shaded(ramp(2, black), ramp(2, cyan)));
    expect(conflicting).toThrow(ValidationError);
    expect(conflicting).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    expect(prepareDocument(shaded(ramp(2, black), ramp(3, black))).gradients.definitions.map(({ name }) => name)).toStrictEqual(['G']);
  });
});
