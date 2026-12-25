import { ValidationError, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { prepareDocument } from './prepareDocument.ts';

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
});
