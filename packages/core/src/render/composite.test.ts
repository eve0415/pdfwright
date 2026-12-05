import type { KnockoutPart } from './composite.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { compositeBand, compositeKnockout, compositeSpan } from './composite.ts';

it('composites an sRGB span over straight alpha and leaves pixels outside the span untouched', () => {
  const rgba = Uint8ClampedArray.of(0, 0, 0, 0, 80, 180, 220, 96, 1, 2, 3, 255, 255, 255, 255, 255, 9, 9, 9, 255);
  compositeSpan(rgba, 1, Uint8Array.of(191, 0, 255), [200, 100, 20, 128]);
  expect([...rgba]).toStrictEqual([0, 0, 0, 0, 154, 131, 97, 156, 1, 2, 3, 255, 227, 177, 137, 255, 9, 9, 9, 255]);
});

it('preserves straight source colour on a transparent backdrop and rounds effective alpha', () => {
  const rgba = Uint8ClampedArray.of(25, 50, 100, 0, 0, 0, 0, 0);
  compositeSpan(rgba, 0, Uint8Array.of(191, 1), [30, 90, 210, 96]);
  expect([...rgba]).toStrictEqual([30, 90, 210, 72, 0, 0, 0, 0]);
});

it('retains one coverage level at full source alpha', () => {
  const rgba = new Uint8ClampedArray(8);
  compositeSpan(rgba, 0, Uint8Array.of(1, 0), [30, 90, 210, 255]);
  expect([...rgba]).toStrictEqual([30, 90, 210, 1, 0, 0, 0, 0]);
});

// A part of one row: its coverage from column `left` on.
const part = (left: number, coverage: ReadonlyArray<number>, colour: readonly [number, number, number, number]): KnockoutPart => ({
  band: { left, top: 0, right: left + coverage.length, bottom: 1 },
  coverage: Uint8Array.from(coverage),
  colour,
});

describe('compositeKnockout', () => {
  // ISO 32000-1:2008, 11.7.4.4: red filled at alpha 153 and blue stroked at alpha 77 over opaque white, as one knockout of the two.
  // Fill alone over white: red 255, green and blue 255 × (65,025 − 153 × 255) / 65,025 = 102. Stroke alone: red and green 255 × (65,025 − 77 × 255) / 65,025 = 178, blue 255.
  // Pixel 0 holds the fill alone, pixel 1 both fully, where the stroke replaces the fill instead of compositing over it (which would give 136, 54, 178), pixel 2 the fill and half the stroke, (127 × fill + 128 × stroke) / 255, so red (127 × 255 + 128 × 178) / 255 = 216.35, green (127 × 102 + 128 × 178) / 255 = 140.15, blue (127 × 102 + 128 × 255) / 255 = 178.8, and pixel 3 the stroke alone. Pixel 4 is covered by neither.
  it('replaces the fill with the stroke where the stroke covers it, weighted by a partial stroke coverage, over an opaque backdrop', () => {
    const rgba = new Uint8ClampedArray(5 * 4).fill(255);
    compositeKnockout(rgba, 5, part(0, [255, 255, 255], [255, 0, 0, 153]), part(1, [255, 128, 255, 0], [0, 0, 255, 77]));
    expect([...rgba]).toStrictEqual([255, 102, 102, 255, 178, 178, 255, 255, 216, 140, 179, 255, 178, 178, 255, 255, 255, 255, 255, 255]);
  });

  // Over transparent black, the stroke at alpha 128 where it covers an opaque red fill leaves blue at alpha 128, not red showing through.
  it('replaces the fill with the stroke over a transparent backdrop', () => {
    const rgba = new Uint8ClampedArray(2 * 4);
    compositeKnockout(rgba, 2, part(0, [255, 255], [255, 0, 0, 255]), part(1, [255], [0, 0, 255, 128]));
    expect([...rgba]).toStrictEqual([255, 0, 0, 255, 0, 0, 255, 128]);
  });

  // A stroke at alpha 0 still has its shape, so it knocks the fill out where it covers it and leaves the backdrop there.
  it('leaves the backdrop where a stroke at alpha 0 covers the fill', () => {
    const rgba = Uint8ClampedArray.of(10, 20, 30, 255, 10, 20, 30, 255);
    compositeKnockout(rgba, 2, part(0, [255, 255], [255, 0, 0, 255]), part(1, [255], [0, 0, 255, 0]));
    expect([...rgba]).toStrictEqual([255, 0, 0, 255, 10, 20, 30, 255]);
  });

  it('refuses bands outside the buffer', () => {
    const rgba = new Uint8ClampedArray(2 * 4);
    expect(() => {
      compositeKnockout(rgba, 2, part(0, [255], [0, 0, 0, 255]), part(2, [255], [0, 0, 0, 255]));
    }).toThrow(RangeError);
    expect(() => {
      compositeKnockout(rgba, 2, part(-1, [255], [0, 0, 0, 255]), part(0, [255], [0, 0, 0, 255]));
    }).toThrow(RangeError);
  });

  describe('properties', () => {
    const byte = fc.integer({ min: 0, max: 255 });
    const pixel = fc.tuple(byte, byte, byte, byte);

    it('composites a pixel only the fill or only the stroke covers as compositeSpan does', () => {
      fc.assert(
        fc.property(pixel, pixel, pixel, byte, byte, (backdrop, fillColour, strokeColour, fillCoverage, strokeCoverage) => {
          const knockout = Uint8ClampedArray.from([...backdrop, ...backdrop]);
          compositeKnockout(knockout, 2, part(0, [fillCoverage, 0], fillColour), part(0, [0, strokeCoverage], strokeColour));
          const spans = Uint8ClampedArray.from([...backdrop, ...backdrop]);
          compositeSpan(spans, 0, Uint8Array.of(fillCoverage), fillColour);
          compositeSpan(spans, 1, Uint8Array.of(strokeCoverage), strokeColour);
          expect([...knockout]).toStrictEqual([...spans]);
        }),
      );
    });
  });
});

// A 4 by 3 buffer whose pixels are all distinct, so that a row written at the wrong offset or with the wrong coverage shows.
const backdrop = (): Uint8ClampedArray => Uint8ClampedArray.from({ length: 4 * 3 * 4 }, (_, index) => (index % 4 === 3 ? 96 + index : index * 5));

describe('compositeBand', () => {
  // A 3 by 2 band from column 1, row 1 of the buffer.
  const band = { left: 1, top: 1, right: 4, bottom: 3 };
  const coverage = Uint8Array.of(191, 0, 255, 64, 128, 1);
  const colour = [200, 100, 20, 128] as const;

  it('composites each row of the band as compositeSpan composites it, and leaves every pixel outside the band untouched', () => {
    const rgba = backdrop();
    compositeBand(rgba, 4, band, coverage, colour);
    const expected = backdrop();
    compositeSpan(expected, 5, coverage.slice(0, 3), colour);
    compositeSpan(expected, 9, coverage.slice(3, 6), colour);
    expect([...rgba]).toStrictEqual([...expected]);
    expect([...rgba]).not.toStrictEqual([...backdrop()]);
  });

  it('takes a band that reaches the right and bottom edges of the buffer, and refuses one a pixel past either', () => {
    const rgba = backdrop();
    expect(() => {
      compositeBand(rgba, 4, band, coverage, colour);
    }).not.toThrow();
    expect(() => {
      compositeBand(rgba, 4, { left: 2, top: 1, right: 5, bottom: 3 }, coverage, colour);
    }).toThrow(RangeError);
    expect(() => {
      compositeBand(rgba, 4, { left: 1, top: 2, right: 4, bottom: 4 }, coverage, colour);
    }).toThrow(RangeError);
  });

  it("refuses a coverage whose length is not the band's area, or a band that starts before the buffer", () => {
    const rgba = backdrop();
    expect(() => {
      compositeBand(rgba, 4, band, coverage.slice(0, 5), colour);
    }).toThrow(RangeError);
    expect(() => {
      compositeBand(rgba, 4, { left: -1, top: 1, right: 2, bottom: 3 }, coverage, colour);
    }).toThrow(RangeError);
    expect([...rgba]).toStrictEqual([...backdrop()]);
  });
});
