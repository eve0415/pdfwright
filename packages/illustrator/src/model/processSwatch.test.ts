import { describe, expect, it } from 'vitest';

import { swatchPlate } from './processSwatch.ts';

describe('the plate of a process swatch', () => {
  it.each([
    { cmyk: [1, 0, 0, 0], plate: 'Cyan' },
    { cmyk: [0, 1, 0, 0], plate: 'Magenta' },
    { cmyk: [0, 0, 1, 0], plate: 'Yellow' },
    { cmyk: [0, 0, 0, 1], plate: 'Black' },
    { cmyk: [0, 0, 0, 0], plate: undefined },
    { cmyk: [0, 0, 0, 0.999], plate: undefined },
    { cmyk: [0.001, 0, 0, 1], plate: undefined },
    { cmyk: [0, 1, 1, 0], plate: undefined },
  ] as const)('is $plate for $cmyk', ({ cmyk, plate }) => {
    expect(swatchPlate(cmyk)).toBe(plate);
  });
});
