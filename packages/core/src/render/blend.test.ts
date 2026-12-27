import type { BlendMode } from '../content/blendModes.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { blendColour, blendModeOf } from './blend.ts';

type Colour = readonly [red: number, green: number, blue: number];

// B(cb, cs) of `mode`, each component from 0 to 1.
const blended = (mode: BlendMode, backdrop: Colour, source: Colour): Array<number> => {
  const out = new Float64Array(3);
  blendColour(mode, backdrop[0], backdrop[1], backdrop[2], source[0], source[1], source[2], out);
  return [...out];
};

// B(cb, cs) as bytes, each component times 255 rounded half up.
const bytes = (mode: BlendMode, backdrop: Colour, source: Colour): Array<number> => blended(mode, backdrop, source).map(value => Math.floor(value * 255 + 0.5));

describe('blendModeOf', () => {
  it('reads each standard blend mode as itself and any other name as Normal', () => {
    const standard = [
      'Normal',
      'Multiply',
      'Screen',
      'Overlay',
      'Darken',
      'Lighten',
      'ColorDodge',
      'ColorBurn',
      'HardLight',
      'SoftLight',
      'Difference',
      'Exclusion',
      'Hue',
      'Saturation',
      'Color',
      'Luminosity',
    ] as const;
    expect(standard.map(name => blendModeOf(name))).toStrictEqual(standard);
    expect(['Compatible', 'multiply', 'toString', ''].map(name => blendModeOf(name))).toStrictEqual(['Normal', 'Normal', 'Normal', 'Normal']);
  });
});

describe('blendColour', () => {
  // ISO 32000-2:2020, 11.3.5.2: ColorDodge of a backdrop of 0 is 0 even at a source of 1, where ISO 32000-1:2008 gives 1; any other backdrop under a source of 1 dodges to 1, and below it to min(1, cb / (1 − cs)), 0.4 / 0.5 = 0.8 here.
  it('dodges a backdrop of 0 to 0 and any other backdrop under a source of 1 to 1', () => {
    expect(bytes('ColorDodge', [0, 0.2, 0.4], [1, 1, 0.5])).toStrictEqual([0, 255, 204]);
  });

  // ISO 32000-2:2020, 11.3.5.2: ColorBurn of a backdrop of 1 is 1 even at a source of 0, where ISO 32000-1:2008 gives 0; any other backdrop under a source of 0 burns to 0, and above it to 1 − min(1, (1 − cb) / cs), 1 − 0.4 / 0.5 = 0.2 here.
  it('burns a backdrop of 1 to 1 and any other backdrop under a source of 0 to 0', () => {
    expect(bytes('ColorBurn', [1, 0.8, 0.6], [0, 0, 0.5])).toStrictEqual([255, 0, 51]);
  });

  // ISO 32000-1:2008, 11.3.5.2: SoftLight under cs ≤ 0.5 is cb − (1 − 2cs) cb (1 − cb), and above it cb + (2cs − 1)(D(cb) − cb), D(x) = ((16x − 12)x + 4)x up to 0.25 and √x above. Red: D(0.2) = ((3.2 − 12) × 0.2 + 4) × 0.2 = 0.448, so 0.2 + 0.6 × (0.448 − 0.2) = 0.3488, 88.94; green: 0.6 − 0.4 × 0.6 × 0.4 = 0.504, 128.52; blue: 0.9 + 0.4 × (√0.9 − 0.9) = 0.9195, 234.47.
  it('soft-lights each component on the side of 0.5 its source lies, with D on either side of 0.25', () => {
    expect(bytes('SoftLight', [0.2, 0.6, 0.9], [0.8, 0.3, 0.7])).toStrictEqual([89, 129, 234]);
  });

  // ISO 32000-1:2008, 11.3.5.3: Luminosity sets cb to Lum(cs). (0, 1, 1) at luminosity 0.2 is (−0.5, 0.5, 0.5), which ClipColor pulls toward 0.2 by 0.2 / 0.7 to (0, 0.2857, 0.2857); (1, 0, 0) at 0.8 is (1.5, 0.5, 0.5), pulled toward 0.8 by 0.2 / 0.7 to (1, 0.7143, 0.7143).
  it('brings a colour set to a luminosity back inside 0 to 1 from below and from above', () => {
    expect([bytes('Luminosity', [0, 1, 1], [0.2, 0.2, 0.2]), bytes('Luminosity', [1, 0, 0], [0.8, 0.8, 0.8])]).toStrictEqual([
      [0, 73, 73],
      [255, 182, 182],
    ]);
  });

  // Hue keeps cb's saturation 0.6 and luminosity 0.498 with cs's hue: SetSat(cs, 0.6) = (0, 0.6, 0.3), moved to luminosity 0.498 = (0.111, 0.711, 0.411). Saturation keeps cb's hue and luminosity with cs's saturation 0.4: (0.4, 0.133, 0), moved to (0.699, 0.433, 0.299). Color keeps cs's hue and saturation at cb's luminosity: cs shifted by 0.498 − 0.458 = 0.04.
  it('takes hue, saturation and luminosity from the colours Table 137 names', () => {
    const backdrop = [0.8, 0.4, 0.2] as const;
    const source = [0.2, 0.6, 0.4] as const;
    expect([bytes('Hue', backdrop, source), bytes('Saturation', backdrop, source), bytes('Color', backdrop, source)]).toStrictEqual([
      [28, 181, 105],
      [178, 110, 76],
      [61, 163, 112],
    ]);
  });

  // A grey has no saturation, so SetSat gives every component 0 (11.3.5.3), and Saturation of a grey source is cb's luminosity, 0.3 + 0.295 = 0.595, as a grey.
  it('gives a grey source saturation 0', () => {
    expect(bytes('Saturation', [1, 0.5, 0], [0.6, 0.6, 0.6])).toStrictEqual([152, 152, 152]);
  });

  describe('properties', () => {
    const unit = fc.double({ min: 0, max: 1, noNaN: true });
    const colour = fc.tuple(unit, unit, unit);

    it('gives the source colour under Normal', async () => {
      await fc.assert(
        fc.property(colour, colour, (backdrop, source) => {
          expect(blended('Normal', backdrop, source)).toStrictEqual([...source]);
        }),
      );
    });

    // Table 136: these blend functions are symmetric in cb and cs.
    it.each(['Multiply', 'Screen', 'Darken', 'Lighten', 'Difference', 'Exclusion'] as const)(
      'gives %s the same colour with backdrop and source swapped',
      async mode => {
        await fc.assert(
          fc.property(colour, colour, (backdrop, source) => {
            expect(blended(mode, backdrop, source)).toStrictEqual(blended(mode, source, backdrop));
          }),
        );
      },
    );

    // Table 136: Overlay(cb, cs) = HardLight(cs, cb); Table 137: Color(cb, cs) = SetLum(cs, Lum(cb)) = Luminosity(cs, cb).
    it.each([
      ['Overlay', 'HardLight'],
      ['Color', 'Luminosity'],
    ] as const)('gives %s what %s gives with backdrop and source swapped', async (mode, swapped) => {
      await fc.assert(
        fc.property(colour, colour, (backdrop, source) => {
          expect(blended(mode, backdrop, source)).toStrictEqual(blended(swapped, source, backdrop));
        }),
      );
    });
  });
});
