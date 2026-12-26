import type { CoverageMask, KnockoutPart, Raster } from './composite.ts';
import type { Bounds } from './path.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  compositeArea,
  compositeBand,
  compositeColours,
  compositeKnockout,
  compositeLayer,
  compositeNonIsolated,
  compositeOntoPaper,
  luminosityByte,
  underlayBackdrop,
} from './composite.ts';

// The page's own buffer, `width` pixels wide.
const onPage = (rgba: Uint8ClampedArray, width: number): Raster => ({ rgba, box: { left: 0, top: 0, right: width, bottom: rgba.length / 4 / width } });

// Composites one row of coverage into a one-row buffer from column `left` on.
const compositeRow = (rgba: Uint8ClampedArray, left: number, coverage: Uint8Array, colour: readonly [number, number, number, number]): void => {
  compositeBand(onPage(rgba, rgba.length / 4), { left, top: 0, right: left + coverage.length, bottom: 1 }, coverage, colour);
};

it('composites an sRGB span over straight alpha and leaves pixels outside the span untouched', () => {
  const rgba = Uint8ClampedArray.of(0, 0, 0, 0, 80, 180, 220, 96, 1, 2, 3, 255, 255, 255, 255, 255, 9, 9, 9, 255);
  compositeRow(rgba, 1, Uint8Array.of(191, 0, 255), [200, 100, 20, 128]);
  expect([...rgba]).toStrictEqual([0, 0, 0, 0, 154, 131, 97, 156, 1, 2, 3, 255, 227, 177, 137, 255, 9, 9, 9, 255]);
});

it('preserves straight source colour on a transparent backdrop and rounds effective alpha', () => {
  const rgba = Uint8ClampedArray.of(25, 50, 100, 0, 0, 0, 0, 0);
  compositeRow(rgba, 0, Uint8Array.of(191, 1), [30, 90, 210, 96]);
  expect([...rgba]).toStrictEqual([30, 90, 210, 72, 0, 0, 0, 0]);
});

it('retains one coverage level at full source alpha', () => {
  const rgba = new Uint8ClampedArray(8);
  compositeRow(rgba, 0, Uint8Array.of(1, 0), [30, 90, 210, 255]);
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
    compositeKnockout(onPage(rgba, 5), part(0, [255, 255, 255], [255, 0, 0, 153]), part(1, [255, 128, 255, 0], [0, 0, 255, 77]));
    expect([...rgba]).toStrictEqual([255, 102, 102, 255, 178, 178, 255, 255, 216, 140, 179, 255, 178, 178, 255, 255, 255, 255, 255, 255]);
  });

  // Over transparent black, the stroke at alpha 128 where it covers an opaque red fill leaves blue at alpha 128, not red showing through.
  it('replaces the fill with the stroke over a transparent backdrop', () => {
    const rgba = new Uint8ClampedArray(2 * 4);
    compositeKnockout(onPage(rgba, 2), part(0, [255, 255], [255, 0, 0, 255]), part(1, [255], [0, 0, 255, 128]));
    expect([...rgba]).toStrictEqual([255, 0, 0, 255, 0, 0, 255, 128]);
  });

  // A stroke at alpha 0 still has its shape, so it knocks the fill out where it covers it and leaves the backdrop there.
  it('leaves the backdrop where a stroke at alpha 0 covers the fill', () => {
    const rgba = Uint8ClampedArray.of(10, 20, 30, 255, 10, 20, 30, 255);
    compositeKnockout(onPage(rgba, 2), part(0, [255, 255], [255, 0, 0, 255]), part(1, [255], [0, 0, 255, 0]));
    expect([...rgba]).toStrictEqual([255, 0, 0, 255, 10, 20, 30, 255]);
  });

  it('writes only inside the buffer of parts that pass its sides', () => {
    const rgba = new Uint8ClampedArray(2 * 2 * 4);
    compositeKnockout(onPage(rgba, 2), part(-1, [255, 255], [255, 0, 0, 255]), part(1, [255, 255], [0, 0, 255, 255]));
    expect([...rgba]).toStrictEqual([255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  describe('properties', () => {
    const byte = fc.integer({ min: 0, max: 255 });
    const pixel = fc.tuple(byte, byte, byte, byte);

    it('composites a pixel only the fill or only the stroke covers as compositeBand does', async () => {
      await fc.assert(
        fc.property(pixel, pixel, pixel, byte, byte, (backdrop, fillColour, strokeColour, fillCoverage, strokeCoverage) => {
          const knockout = Uint8ClampedArray.from([...backdrop, ...backdrop]);
          compositeKnockout(onPage(knockout, 2), part(0, [fillCoverage, 0], fillColour), part(0, [0, strokeCoverage], strokeColour));
          const spans = Uint8ClampedArray.from([...backdrop, ...backdrop]);
          compositeRow(spans, 0, Uint8Array.of(fillCoverage), fillColour);
          compositeRow(spans, 1, Uint8Array.of(strokeCoverage), strokeColour);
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

  it('composites each row of the band as it composites that row alone, and leaves every pixel outside the band untouched', () => {
    const rgba = backdrop();
    compositeBand(onPage(rgba, 4), band, coverage, colour);
    const expected = backdrop();
    compositeRow(expected, 5, coverage.slice(0, 3), colour);
    compositeRow(expected, 9, coverage.slice(3, 6), colour);
    expect([...rgba]).toStrictEqual([...expected]);
    expect([...rgba]).not.toStrictEqual([...backdrop()]);
  });

  // Each row starts at its own pixel of the 4 by 3 buffer: a column past a side must not wrap into the row beside it.
  it.each([
    {
      side: 'right',
      bounds: { left: 2, top: 1, right: 5, bottom: 3 },
      rows: [
        [6, 0, 2],
        [10, 3, 5],
      ],
    },
    { side: 'bottom', bounds: { left: 1, top: 2, right: 4, bottom: 4 }, rows: [[9, 0, 3]] },
    {
      side: 'left',
      bounds: { left: -1, top: 1, right: 2, bottom: 3 },
      rows: [
        [4, 1, 3],
        [8, 4, 6],
      ],
    },
  ])('writes a band that passes the $side side of the buffer only inside it', ({ bounds, rows }) => {
    const rgba = backdrop();
    compositeBand(onPage(rgba, 4), bounds, coverage, colour);
    const expected = backdrop();
    for (const [pixel = 0, from, to] of rows) {
      compositeRow(expected, pixel, coverage.slice(from, to), colour);
    }
    expect([...rgba]).toStrictEqual([...expected]);
  });

  it.each([
    { left: 0.5, top: 0, right: 2, bottom: 2 },
    { left: 0, top: 0.5, right: 2, bottom: 2 },
    { left: 0, top: 0, right: 1.5, bottom: 2 },
    { left: 0, top: 0, right: 2, bottom: 1.5 },
  ])('refuses fractional bounds %j even when the band has an integer area', bounds => {
    const rgba = backdrop();
    const three = Uint8Array.of(16, 57, 255);
    expect(() => {
      compositeBand(onPage(rgba, 4), bounds, three, colour);
    }).toThrow(RangeError);
    expect(() => {
      compositeColours(onPage(rgba, 4), bounds, three, new Uint8Array(12), 255);
    }).toThrow(RangeError);
    expect(rgba).toStrictEqual(backdrop());
  });

  it("refuses a coverage whose length is not the band's area", () => {
    const rgba = backdrop();
    expect(() => {
      compositeBand(onPage(rgba, 4), band, coverage.slice(0, 5), colour);
    }).toThrow(RangeError);
    expect([...rgba]).toStrictEqual([...backdrop()]);
  });
});

// A buffer over `box` whose pixels are `pixels`, in order.
const raster = (box: Bounds, pixels: ReadonlyArray<ReadonlyArray<number>>): Raster => ({ rgba: Uint8ClampedArray.from(pixels.flat()), box });
// A buffer over `box` with every pixel `pixel`.
const filled = (box: Bounds, pixel: ReadonlyArray<number>): Raster =>
  raster(
    box,
    Array.from({ length: (box.right - box.left) * (box.bottom - box.top) }, () => pixel),
  );
// The pixels of a buffer that lie inside `box`, as a buffer over `box`.
const crop = (from: Raster, box: Bounds): Raster => {
  const pixels: Array<ReadonlyArray<number>> = [];
  for (let y = box.top; y < box.bottom; y++) {
    for (let x = box.left; x < box.right; x++) {
      const at = ((y - from.box.top) * (from.box.right - from.box.left) + x - from.box.left) * 4;
      pixels.push(Array.from(from.rgba.subarray(at, at + 4)));
    }
  }
  return raster(box, pixels);
};
const mask = (box: Bounds, bytes: ReadonlyArray<number>, outside: number): CoverageMask => ({ bytes: Uint8Array.from(bytes), box, outside });
const row = (left: number, right: number, top = 0): Bounds => ({ left, top, right, bottom: top + 1 });

// A red fill at alpha 0.6 (153) and a blue stroke at alpha 0.3 (77), each over one row from column 0.
const parts = (fillCoverage: ReadonlyArray<number>, strokeCoverage: ReadonlyArray<number>): [KnockoutPart, KnockoutPart] => [
  part(0, fillCoverage, [255, 0, 0, 153]),
  part(0, strokeCoverage, [0, 0, 255, 77]),
];
// The byte of the product of byte-valued alphas, as a paint inside directly drawn groups composites at.
const folded = (alphas: ReadonlyArray<number>): number => Math.round(alphas.reduce((product, alpha) => product * (alpha / 255), 1) * 255);
// The largest difference between two buffers, byte by byte.
const largestDifference = (actual: Raster, expected: Raster): number =>
  Math.max(...[...actual.rgba].map((value, index) => Math.abs(value - (expected.rgba[index] ?? 0))));

describe('compositeArea', () => {
  const box = { left: 0, top: 0, right: 4, bottom: 3 };
  const band = { left: -2, top: 1, right: 3, bottom: 5 };

  it("cuts the band to the box, and to the mask's box only where the mask is 0 outside it", () => {
    expect(compositeArea(box, band, undefined)).toStrictEqual({ left: 0, top: 1, right: 3, bottom: 3 });
    expect(compositeArea(box, band, mask({ left: 1, top: 0, right: 2, bottom: 2 }, [255, 255], 0))).toStrictEqual({ left: 1, top: 1, right: 2, bottom: 2 });
    expect(compositeArea(box, band, mask({ left: 1, top: 0, right: 2, bottom: 2 }, [255, 255], 1))).toStrictEqual({ left: 0, top: 1, right: 3, bottom: 3 });
  });

  it("skips a band wholly outside the mask's box only when the mask is 0 outside it", () => {
    const outsideMask = { left: 3, top: 2, right: 4, bottom: 3 };
    expect(compositeArea(box, row(0, 2), mask(outsideMask, [255], 0))).toMatchObject({ left: 2, right: 2 });
    expect(compositeArea(box, row(0, 2), mask(outsideMask, [255], 153))).toStrictEqual(row(0, 2));
  });

  it('gives ordered empty bounds when the band misses the box', () => {
    const area = compositeArea(box, { left: 5, top: 4, right: 7, bottom: 6 }, undefined);
    expect(area.right - area.left).toBe(0);
    expect(area.bottom - area.top).toBe(0);
  });
});

describe('compositeBand through a mask and into a box', () => {
  // Colour 200 100 20 at full colour alpha over transparent black leaves the masked coverage as the alpha: ⌊(c × m + 127) / 255⌋.
  // 1 × 127 = 127 gives 0 and 1 × 128 = 128 gives 1; 13 × 49 = 637 = 2 × 255 + 127 gives 2 and 13 × 206 = 2678 = 10 × 255 + 128 gives 11; 255 leaves the coverage as it is and 0 draws nothing.
  it('multiplies each coverage byte by the mask, rounding half up on both sides of each boundary', () => {
    const target = filled(row(0, 6), [0, 0, 0, 0]);
    compositeBand(target, row(0, 6), Uint8Array.of(1, 1, 13, 13, 90, 90), [200, 100, 20, 255], mask(row(0, 6), [127, 128, 49, 206, 255, 0], 0));
    expect([...target.rgba]).toStrictEqual([0, 0, 0, 0, 200, 100, 20, 1, 200, 100, 20, 2, 200, 100, 20, 11, 200, 100, 20, 90, 0, 0, 0, 0]);
  });

  // Colour 250 30 120 at alpha 0.3 (77) over opaque 40 180 220, the mask 153 and 230 over columns 1 and 2 of row 0 only.
  // Pixel (1, 0): coverage 200 × mask 153 gives ⌊30,727 / 255⌋ = 120, so a source alpha of 77 × 120 / 65,025 and red (77 × 120 × 250 + (65,025 − 9240) × 40) / 65,025 = 70.0.
  const coverage = Uint8Array.of(255, 200, 255, 64, 128, 255, 30, 255);
  const box = { left: 0, top: 0, right: 4, bottom: 2 };

  it("composites beyond the mask's box at the outside value", () => {
    const target = filled(box, [40, 180, 220, 255]);
    compositeBand(target, box, coverage, [250, 30, 120, 77], mask(row(1, 3), [153, 230], 153));
    expect([...target.rgba]).toStrictEqual([
      78, 153, 202, 255, 70, 159, 206, 255, 97, 139, 193, 255, 49, 173, 216, 255, 59, 166, 211, 255, 78, 153, 202, 255, 44, 177, 218, 255, 78, 153, 202, 255,
    ]);
  });

  it("leaves every pixel beyond the mask's box as it is when the outside value is 0", () => {
    const target = filled(box, [40, 180, 220, 255]);
    compositeBand(target, box, coverage, [250, 30, 120, 77], mask(row(1, 3), [153, 230], 0));
    expect([...target.rgba]).toStrictEqual([
      40, 180, 220, 255, 70, 159, 206, 255, 97, 139, 193, 255, 40, 180, 220, 255, 40, 180, 220, 255, 40, 180, 220, 255, 40, 180, 220, 255, 40, 180, 220, 255,
    ]);
  });

  it('writes into a buffer whose box is not at the origin, and only inside that box', () => {
    // The band runs from column 1 to 5 over a buffer from column 2 to 6, so its first byte falls outside the buffer and the buffer's last column stays as it was.
    // Column 3 takes coverage 160 over 5 250 60 at alpha 128: alpha 160 / 255 + (128 / 255)(95 / 255) = 0.8145, so 208, and red (160 + 0.187 × 5) / 0.8145 = 197.6.
    const target = raster(row(2, 6, 1), [
      [90, 10, 30, 255],
      [5, 250, 60, 128],
      [200, 200, 0, 255],
      [1, 2, 3, 4],
    ]);
    compositeBand(target, row(1, 5, 1), Uint8Array.of(255, 255, 160, 255), [255, 0, 90, 255]);
    expect([...target.rgba]).toStrictEqual([255, 0, 90, 255, 198, 57, 83, 208, 255, 0, 90, 255, 1, 2, 3, 4]);
  });

  it('refuses a buffer, coverage or mask that does not match its bounds, a band that is not ordered integers, and an outside value that is not a byte', () => {
    const target = filled(row(0, 2), [0, 0, 0, 0]);
    const colour = [0, 0, 0, 255] as const;
    const two = Uint8Array.of(255, 255);
    expect(() => {
      compositeBand({ rgba: new Uint8ClampedArray(7), box: row(0, 2) }, row(0, 2), two, colour);
    }).toThrow(RangeError);
    expect(() => {
      compositeBand(target, row(0, 2), Uint8Array.of(255), colour);
    }).toThrow(RangeError);
    expect(() => {
      compositeBand(target, { left: 0.5, top: 0, right: 2.5, bottom: 1 }, two, colour);
    }).toThrow(RangeError);
    expect(() => {
      compositeBand(target, { left: 2, top: 0, right: 0, bottom: 1 }, two, colour);
    }).toThrow(RangeError);
    expect(() => {
      compositeBand(target, row(0, 2), two, colour, mask(row(0, 2), [255], 0));
    }).toThrow(RangeError);
    for (const outside of [-1, 256, 0.5]) {
      expect(() => {
        compositeBand(target, row(0, 2), two, colour, mask(row(0, 2), [255, 255], outside));
      }).toThrow(RangeError);
    }
    expect(() => {
      compositeBand(target, row(0, 2), two, colour, mask(row(0, 2), [255, 255], 255));
    }).not.toThrow();
    expect([...target.rgba]).toStrictEqual([0, 0, 0, 255, 0, 0, 0, 255]);
  });
});

describe('compositeColours through a mask and into a box', () => {
  // Paint alpha 77 through a mask of 153 outside a box from column 3 holding 153, 51 and 255; the band from column 1 starts left of the buffer from column 2, so the band's first pixel, 9 9 9, is cut off.
  // Pixel 3 has its own alpha 180 under mask 153 at coverage 160: ⌊(160 × 153 + 127) / 255⌋ = 96, source alpha 77 × 96 × 180 / 255 out of 65,025, over 5 250 60 at alpha 128.
  it("multiplies each coverage byte by the mask before the pixel's own alpha, over the part of the band inside the buffer", () => {
    const target = raster(row(2, 6, 1), [
      [90, 10, 30, 255],
      [5, 250, 60, 128],
      [200, 200, 0, 255],
      [0, 0, 0, 0],
    ]);
    const colours = Uint8Array.of(9, 9, 9, 255, 250, 120, 20, 255, 30, 60, 240, 180, 255, 0, 90, 102);
    compositeColours(target, row(1, 5, 1), Uint8Array.of(255, 200, 160, 255), colours, 77, mask(row(3, 6, 1), [153, 51, 255], 153));
    expect([...target.rgba]).toStrictEqual([113, 26, 29, 255, 9, 222, 87, 138, 201, 195, 2, 255, 0, 0, 0, 0]);
  });

  it('refuses colours that are not four bytes for each pixel of the band', () => {
    const target = filled(row(0, 2), [0, 0, 0, 0]);
    expect(() => {
      compositeColours(target, row(0, 2), Uint8Array.of(255, 255), new Uint8Array(7), 255);
    }).toThrow(RangeError);
    expect(() => {
      compositeColours(target, row(0, 2), Uint8Array.of(255, 255), new Uint8Array(8), 255);
    }).not.toThrow();
  });
});

describe('compositeLayer', () => {
  const targetBox = { left: 0, top: 0, right: 3, bottom: 2 };
  const sourceBox = { left: 1, top: 0, right: 3, bottom: 2 };
  const target = (): Raster =>
    raster(targetBox, [
      [11, 22, 33, 255],
      [200, 100, 50, 255],
      [0, 128, 255, 255],
      [60, 70, 80, 255],
      [255, 255, 255, 255],
      [90, 0, 45, 128],
    ]);
  const source = raster(sourceBox, [
    [250, 30, 120, 255],
    [10, 200, 90, 179],
    [255, 0, 0, 0],
    [40, 80, 160, 64],
  ]);

  // Source pixel (2, 0), 10 200 90 at its own alpha 179 under mask 153, at layer alpha 77: source alpha 77 × 153 × 179 / 255 out of 65,025, over 0 128 255.
  // Pixel (1, 0) is outside the mask's box, at the outside value 128; pixel (1, 1) has alpha 0 and leaves the target as it is.
  it("composites each source pixel at the layer's alpha times the mask times the pixel's own alpha", () => {
    const into = target();
    compositeLayer(into, source, sourceBox, 77, mask({ left: 2, top: 0, right: 3, bottom: 2 }, [153, 230], 128));
    expect([...into.rgba]).toStrictEqual([11, 22, 33, 255, 208, 89, 61, 255, 1, 137, 234, 255, 60, 70, 80, 255, 255, 255, 255, 255, 84, 10, 60, 137]);
  });

  // Pixel (2, 1), 40 80 160 at its own alpha 64 over 90 0 45 at alpha 128: alpha 0.251 + 0.502 × 0.749 = 0.627, so 160, and red (0.251 × 40 + 0.376 × 90) / 0.627 = 70.0.
  it('composites only the area', () => {
    const into = target();
    compositeLayer(into, source, row(2, 3, 1), 255);
    expect([...into.rgba]).toStrictEqual([11, 22, 33, 255, 200, 100, 50, 255, 0, 128, 255, 255, 60, 70, 80, 255, 255, 255, 255, 255, 70, 32, 91, 160]);
  });

  it('takes an area that fills both boxes, and refuses one a pixel past either', () => {
    expect(() => {
      compositeLayer(target(), source, sourceBox, 255);
    }).not.toThrow();
    expect(() => {
      compositeLayer(target(), source, { left: 0, top: 0, right: 3, bottom: 2 }, 255);
    }).toThrow(RangeError);
    expect(() => {
      compositeLayer(target(), filled({ left: 1, top: 0, right: 4, bottom: 2 }, [0, 0, 0, 255]), { left: 1, top: 0, right: 4, bottom: 2 }, 255);
    }).toThrow(RangeError);
    expect(() => {
      compositeLayer(target(), source, { left: 1, top: 0, right: 3, bottom: 3 }, 255);
    }).toThrow(RangeError);
  });
});

describe('compositeKnockout through a mask', () => {
  // Red filled at alpha 0.6 (153) and blue stroked at alpha 0.3 (77) as one object, under a mask of 153, 153, 200, 102, 153 and 0.
  // Pixel 1, both full: αO = 77 / 255 and O = blue, so with μ = 0.6 the result over 240 230 200 is 0.6 × 0.302 blue + (1 − 0.6 × 0.302) × backdrop: 197 188 210.
  // Masking the two coverages separately and knocking out would give 199 155 181 there, since the fill shows through where the stroke's masked coverage leaves part of it.
  const masks = mask(row(0, 6), [153, 153, 200, 102, 153, 0], 0);

  it('masks the fill and stroke as one object over an opaque backdrop', () => {
    const target = filled(row(0, 6), [240, 230, 200, 255]);
    compositeKnockout(target, ...parts([255, 255, 255, 0, 0, 255], [0, 255, 128, 255, 0, 255]), masks);
    expect([...target.rgba]).toStrictEqual([
      245, 147, 128, 255, 197, 188, 210, 255, 215, 149, 160, 255, 211, 202, 207, 255, 240, 230, 200, 255, 240, 230, 200, 255,
    ]);
  });

  it('masks the fill and stroke as one object over a transparent backdrop', () => {
    const target = filled(row(0, 6), [0, 0, 0, 0]);
    compositeKnockout(target, ...parts([255, 255, 255, 0, 0, 255], [0, 255, 128, 255, 0, 255]), masks);
    expect([...target.rgba]).toStrictEqual([255, 0, 0, 92, 0, 0, 255, 46, 169, 0, 86, 90, 0, 0, 255, 31, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  // A stroke at alpha 0 covering a fill over a backdrop of alpha 0 with colour 50 60 70: the knockout writes a transparent black pixel there, and so must a mask of 255.
  it('writes what it writes with no mask where a stroke at alpha 0 covers the fill over a transparent backdrop', () => {
    const knockout = Uint8ClampedArray.of(50, 60, 70, 0);
    compositeKnockout(onPage(knockout, 1), part(0, [255], [255, 0, 0, 255]), part(0, [255], [0, 0, 255, 0]));
    const target = raster(row(0, 1), [[50, 60, 70, 0]]);
    compositeKnockout(target, part(0, [255], [255, 0, 0, 255]), part(0, [255], [0, 0, 255, 0]), mask(row(0, 1), [255], 0));
    expect([...knockout]).toStrictEqual([0, 0, 0, 0]);
    expect([...target.rgba]).toStrictEqual([...knockout]);
  });

  // An opaque red fill over two transparent pixels of colour 50 60 70: under a mask value of 0 the pixel is left as it is, colour included, where compositing nothing over it would write transparent black; under 128 the fill composites at 128.
  it('leaves a pixel whose mask value is 0 as it is', () => {
    const target = raster(row(0, 2), [
      [50, 60, 70, 0],
      [50, 60, 70, 0],
    ]);
    compositeKnockout(target, part(0, [255, 255], [255, 0, 0, 255]), part(0, [0, 0], [0, 0, 255, 255]), mask(row(0, 2), [0, 128], 0));
    expect([...target.rgba]).toStrictEqual([50, 60, 70, 0, 255, 0, 0, 128]);
  });

  it('refuses a part whose coverage does not match its band', () => {
    const target = filled(row(0, 2), [0, 0, 0, 0]);
    expect(() => {
      compositeKnockout(target, part(0, [255, 255], [0, 0, 0, 255]), { band: row(0, 2), coverage: Uint8Array.of(255), colour: [0, 0, 0, 255] });
    }).toThrow(RangeError);
  });
});

describe('luminosityByte', () => {
  // 0.30 × 181 + 0.59 × 254 + 0.11 × 3 = 204.49 and 0.30 × 183 + 0.59 × 253 + 0.11 × 3 = 204.5.
  it('weights red, green and blue 0.30, 0.59 and 0.11 and rounds half up', () => {
    expect([luminosityByte(181, 254, 3), luminosityByte(183, 253, 3)]).toStrictEqual([204, 205]);
    expect([
      luminosityByte(255, 0, 0),
      luminosityByte(0, 255, 0),
      luminosityByte(0, 0, 255),
      luminosityByte(255, 255, 255),
      luminosityByte(0, 0, 0),
    ]).toStrictEqual([77, 150, 28, 255, 0]);
  });

  it('gives the quotient of the weighted sum in hundredths, rounded half up, for any three bytes', async () => {
    const byte = fc.integer({ min: 0, max: 255 });
    await fc.assert(
      fc.property(byte, byte, byte, (red, green, blue) => {
        expect(luminosityByte(red, green, blue)).toBe(Math.floor((30 * red + 59 * green + 11 * blue + 50) / 100));
      }),
    );
  });
});

describe('masked and buffered compositing properties', () => {
  const byte = fc.integer({ min: 0, max: 255 });
  const pixel = fc.tuple(byte, byte, byte, byte);
  // A band of up to 4 by 3 pixels inside a 5 by 4 page.
  const bandIn = fc
    .tuple(fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 3 }))
    .map(([left, top, width, height]) => ({ left, top, right: Math.min(5, left + width), bottom: Math.min(4, top + height) }));
  const page = { left: 0, top: 0, right: 5, bottom: 4 };
  const pageOf = (pixels: ReadonlyArray<ReadonlyArray<number>>): Raster => raster(page, pixels);
  const pagePixels = fc.array(pixel, { minLength: 20, maxLength: 20 });
  const bytesFor = (band: Bounds, scale: number): fc.Arbitrary<Uint8Array> =>
    fc
      .array(byte, {
        minLength: (band.right - band.left) * (band.bottom - band.top) * scale,
        maxLength: (band.right - band.left) * (band.bottom - band.top) * scale,
      })
      .map(values => Uint8Array.from(values));
  const banded = bandIn.chain(band => fc.tuple(fc.constant(band), bytesFor(band, 1), bytesFor(band, 4)));
  // A mask of 255 over a box that may cover only part of the page, 255 outside it too.
  const opaqueMask = bandIn.map(box =>
    mask(
      box,
      Array.from({ length: (box.right - box.left) * (box.bottom - box.top) }, () => 255),
      255,
    ),
  );

  it('composites a band and per-pixel colours under a mask of 255 as with no mask', async () => {
    await fc.assert(
      fc.property(pagePixels, banded, pixel, opaqueMask, (pixels, [band, coverage, colours], colour, masked) => {
        const expectedBand = pageOf(pixels);
        compositeBand(onPage(expectedBand.rgba, 5), band, coverage, colour);
        const expectedColours = pageOf(pixels);
        compositeColours(onPage(expectedColours.rgba, 5), band, coverage, colours, colour[3]);
        for (const under of [undefined, masked]) {
          const plain = pageOf(pixels);
          compositeBand(plain, band, coverage, colour, under);
          expect([...plain.rgba]).toStrictEqual([...expectedBand.rgba]);
          const coloured = pageOf(pixels);
          compositeColours(coloured, band, coverage, colours, colour[3], under);
          expect([...coloured.rgba]).toStrictEqual([...expectedColours.rgba]);
        }
      }),
    );
  });

  it('composites a knockout into a buffer over any box as into the whole page there, with no mask and under a mask of 255', async () => {
    await fc.assert(
      fc.property(
        pagePixels,
        bandIn,
        banded,
        banded,
        pixel,
        pixel,
        opaqueMask,
        (pixels, box, [fillBand, fillCoverage], [strokeBand, strokeCoverage], fillColour, strokeColour, masked) => {
          const fill = { band: fillBand, coverage: fillCoverage, colour: fillColour };
          const stroke = { band: strokeBand, coverage: strokeCoverage, colour: strokeColour };
          const expected = pageOf(pixels);
          compositeKnockout(onPage(expected.rgba, 5), fill, stroke);
          for (const under of [undefined, masked]) {
            const actual = crop(pageOf(pixels), box);
            compositeKnockout(actual, fill, stroke, under);
            expect([...actual.rgba]).toStrictEqual([...crop(expected, box).rgba]);
          }
        },
      ),
    );
  });

  // One solid object painted into a transparent buffer over `box`, then each buffer composited outward at its alpha, innermost last in `alphas`, against the object composited straight onto the page at the folded alpha with its coverage cut to the box.
  const buffered = (
    pixels: ReadonlyArray<ReadonlyArray<number>>,
    box: Bounds,
    band: Bounds,
    coverage: Uint8Array,
    colour: readonly [number, number, number, number],
    alphas: ReadonlyArray<number>,
  ): Raster => {
    const area = compositeArea(box, band, undefined);
    let inner = filled(box, [0, 0, 0, 0]);
    compositeBand(inner, band, coverage, colour);
    for (const alpha of alphas.slice(1).toReversed()) {
      const outer = filled(box, [0, 0, 0, 0]);
      compositeLayer(outer, inner, area, alpha);
      inner = outer;
    }
    const target = pageOf(pixels);
    compositeLayer(target, inner, area, alphas[0] ?? 255);
    return target;
  };
  const direct = (
    pixels: ReadonlyArray<ReadonlyArray<number>>,
    box: Bounds,
    band: Bounds,
    coverage: Uint8Array,
    colour: readonly [number, number, number],
    folded: number,
  ): Raster => {
    const clipped = coverage.map((value, index) => {
      const x = band.left + (index % (band.right - band.left));
      const y = band.top + Math.floor(index / (band.right - band.left));
      return x >= box.left && x < box.right && y >= box.top && y < box.bottom ? value : 0;
    });
    const target = pageOf(pixels);
    compositeBand(onPage(target.rgba, 5), band, clipped, [...colour, folded]);
    return target;
  };

  it('composites one object whose own alpha is 1 through one buffered group as it composites straight at the folded alpha, byte for byte', async () => {
    await fc.assert(
      fc.property(pagePixels, bandIn, banded, pixel, byte, (pixels, box, [band, coverage], [red, green, blue], alpha) => {
        expect([...buffered(pixels, box, band, coverage, [red, green, blue, 255], [alpha]).rgba]).toStrictEqual([
          ...direct(pixels, box, band, coverage, [red, green, blue], alpha).rgba,
        ]);
      }),
    );
  });

  // The direct composite's alpha is the byte of the product and the buffered one's the product of bytes, at most 237 apart out of 65,025 over every own or inner alpha, outer alpha and coverage, so over an opaque backdrop a channel moves by at most 255 × 237 / 65,025 < 1 before rounding.
  // Over a backdrop that is not opaque, or at an alpha between two bytes, the bound does not hold: a difference of one level in the composited alpha can move a colour by more than 1.
  const opaquePixels = fc.array(fc.tuple(byte, byte, byte, fc.constant(255)), { minLength: 20, maxLength: 20 });

  it('keeps each channel within 1 of the straight composite over an opaque backdrop, at alphas that are whole bytes, for an own alpha below 1 at one level', async () => {
    await fc.assert(
      fc.property(
        opaquePixels,
        bandIn,
        banded,
        pixel,
        fc.integer({ min: 0, max: 254 }),
        byte,
        (pixels, box, [band, coverage], [red, green, blue], own, alpha) => {
          expect(
            largestDifference(
              buffered(pixels, box, band, coverage, [red, green, blue, own], [alpha]),
              direct(pixels, box, band, coverage, [red, green, blue], folded([own, alpha])),
            ),
          ).toBeLessThanOrEqual(1);
        },
      ),
    );
  });

  it('keeps each channel within 1 of the straight composite over an opaque backdrop, at alphas that are whole bytes, for an own alpha of 1 at two levels', async () => {
    await fc.assert(
      fc.property(opaquePixels, bandIn, banded, pixel, byte, byte, (pixels, box, [band, coverage], [red, green, blue], outer, inner) => {
        expect(
          largestDifference(
            buffered(pixels, box, band, coverage, [red, green, blue, 255], [outer, inner]),
            direct(pixels, box, band, coverage, [red, green, blue], folded([outer, inner])),
          ),
        ).toBeLessThanOrEqual(1);
      }),
    );
  });
});

describe('blended kernels', () => {
  const box = row(0, 3);
  // The pixels of a buffer over `box` holding `pixels`, after `paint` composites into it.
  const after = (pixels: ReadonlyArray<ReadonlyArray<number>>, paint: (into: Raster) => void): Array<number> => {
    const into = raster(box, pixels);
    paint(into);
    return [...into.rgba];
  };

  // cb (204, 102, 51) opaque, cb at alpha 128, and a transparent pixel; cs (102, 51, 153).
  const target = (): Raster =>
    raster(box, [
      [204, 102, 51, 255],
      [204, 102, 51, 128],
      [0, 0, 0, 0],
    ]);
  const source = [102, 51, 153, 255] as const;

  // ISO 32000-1:2008, 11.3.6 with Multiply: pixel 0 is cb × cs, (82, 20, 31), and its group alpha 0.5 united with 1 is 1; pixel 1, at coverage 128 over alpha 128, is 0.502 + 0.502 × 0.498 = 0.752 of alpha, 192, its colour weighting cs by the backdrop's missing alpha, and its group alpha 0.5 united with 128 / 255 is 0.5 + 0.5 × 128 / 255 (11.3.7.3), where the larger of the two would be 128 / 255 and their sum above 1; pixel 2 is masked out and keeps its pixel and its group alpha 0.25.
  it('blends through the mask and unites the source alpha into the group alpha', () => {
    const into = target();
    const groupAlpha = Float32Array.of(0.5, 0.5, 0.25);
    compositeBand(into, box, Uint8Array.of(255, 128, 255), source, mask(box, [255, 255, 0], 0), { mode: 'Multiply', groupAlpha });
    expect([[...into.rgba], [...groupAlpha]]).toStrictEqual([
      [82, 20, 31, 255, 129, 58, 78, 192, 0, 0, 0, 0],
      [1, Math.fround(0.5 + 64 / 255), 0.25],
    ]);
  });

  it('refuses a group alpha that is not one number for each pixel of the box', () => {
    expect(() => {
      compositeBand(target(), box, Uint8Array.of(255, 255, 255), source, undefined, { mode: 'Multiply', groupAlpha: new Float32Array(2) });
    }).toThrow(RangeError);
  });

  // ISO 32000-1:2008, 11.4.8: the group over columns 1 and 2 takes in its backdrop: its transparent pixel 1 becomes the backdrop's (50, 60, 70) at group alpha 0, and pixel 2, (200, 100, 0) at alpha 128 over (80, 90, 100) at 64, becomes (176, 98, 20) at 160, at group alpha 128 / 255.
  it('composites a group buffer onto its backdrop and keeps its alpha before as its group alpha', () => {
    const group = raster(row(1, 3), [
      [10, 20, 30, 0],
      [200, 100, 0, 128],
    ]);
    const groupAlpha = new Float32Array(2);
    underlayBackdrop(
      group,
      raster(box, [
        [11, 22, 33, 255],
        [50, 60, 70, 255],
        [80, 90, 100, 64],
      ]),
      groupAlpha,
    );
    expect([[...group.rgba], [...groupAlpha]]).toStrictEqual([
      [50, 60, 70, 255, 176, 98, 20, 160],
      [0, Math.fround(128 / 255)],
    ]);
  });

  // ISO 32000-1:2008, 11.7.4.4 and 11.3.5.2 under Difference: the red fill at 153 and the blue stroke at 77 are each blended with cb (204, 102, 51) before the stroke's coverage weights them, |cb − red| = (51, 102, 51) and |cb − blue| = (204, 102, 204). Pixel 0 holds the fill alone, (112, 102, 51); pixel 1 the fill and the stroke at coverage 128, (158, 102, 74), where blending the average of red and blue would give (130, 102, 105); pixel 2 the stroke alone, (204, 102, 97). Row 1 is the same over cb at alpha 128, where each blend is weighted by the backdrop's alpha.
  it('blends each part of a fill and stroke with the backdrop before the stroke coverage weights them', () => {
    const into = raster(
      { left: 0, top: 0, right: 3, bottom: 2 },
      Array.from({ length: 6 }, (_, index) => [204, 102, 51, index < 3 ? 255 : 128]),
    );
    const fill: KnockoutPart = { band: { left: 0, top: 0, right: 2, bottom: 2 }, coverage: Uint8Array.of(255, 255, 255, 255), colour: [255, 0, 0, 153] };
    const stroke: KnockoutPart = { band: { left: 1, top: 0, right: 3, bottom: 2 }, coverage: Uint8Array.of(128, 255, 128, 255), colour: [0, 0, 255, 77] };
    compositeKnockout(into, fill, stroke, undefined, { mode: 'Difference', groupAlpha: undefined });
    expect([...into.rgba]).toStrictEqual([112, 102, 51, 255, 158, 102, 74, 255, 204, 102, 97, 255, 165, 64, 32, 204, 162, 70, 78, 185, 157, 78, 134, 166]);
  });

  // ISO 32000-1:2008, 11.3.7.3: a fill at alpha 102, 0.4, over a group alpha of 0.6 unites to 0.6 + 0.4 − 0.6 × 0.4 = 0.76, where the larger of the two would be 0.6 and their sum 1; the pixel the object does not reach keeps its group alpha.
  it("unites a fill and stroke's alpha into the group alpha", () => {
    const groupAlpha = Float32Array.of(0.6, 0.6, 0.6);
    const fill: KnockoutPart = { band: row(0, 2), coverage: Uint8Array.of(255, 255), colour: [255, 0, 0, 102] };
    const stroke: KnockoutPart = { band: row(0, 2), coverage: Uint8Array.of(0, 0), colour: [0, 0, 255, 255] };
    compositeKnockout(target(), fill, stroke, undefined, { mode: 'Multiply', groupAlpha });
    expect([...groupAlpha]).toStrictEqual([Math.fround(0.76), Math.fround(0.76), Math.fround(0.6)]);
  });

  describe('compositeNonIsolated', () => {
    // The backdrop of the group below, and the group's buffer after it took the backdrop in: pixel 1 screened with cs at full alpha, (132, 99, 181) at group alpha 1, and pixel 2 as underlayBackdrop left it, at group alpha 128 / 255.
    const backdrop = (): Raster =>
      raster(box, [
        [11, 22, 33, 255],
        [50, 60, 70, 255],
        [80, 90, 100, 64],
      ]);
    const group = raster(row(1, 3), [
      [132, 99, 181, 255],
      [176, 98, 20, 160],
    ]);
    const groupAlpha = Float32Array.of(1, 128 / 255);
    const groupMask = mask(row(1, 3), [255, 200], 0);

    // Under Normal at alpha 128 through the mask: q = 128 × m / 65,025, and the result is q × the group's pixel + (1 − q) × the backdrop's on premultiplied colour, (91, 80, 126) at 255 and (139, 95, 50) at 102; pixel 0, outside the area, is left as it is.
    // Under Multiply the backdrop is first removed, C = Cn + (Cn − C0)(α0 / αgn − α0), so pixel 1 multiplies (50, 60, 70) by Screen(cb, cs) itself at 0.502: (38, 42, 60).
    it.each([
      ['Normal', [11, 22, 33, 255, 91, 80, 126, 255, 139, 95, 50, 102]],
      ['Multiply', [11, 22, 33, 255, 38, 42, 60, 255, 122, 87, 51, 102]],
    ] as const)('composites the group with its backdrop removed under %s', (mode, expected) => {
      const into = backdrop();
      compositeNonIsolated(into, group, groupAlpha, row(1, 3), 128, groupMask, { mode, groupAlpha: undefined });
      expect([...into.rgba]).toStrictEqual(expected);
    });

    // ISO 32000-1:2008, 11.3.7.3: pixel 2's 0.5 united with 128 / 255 is 0.5 + 0.5 × 128 / 255, where the larger of the two would be 128 / 255.
    it("unites the target's group alpha with the group's alpha at q", () => {
      const targetAlpha = Float32Array.of(0.25, 0.5, 0.5);
      compositeNonIsolated(backdrop(), group, groupAlpha, row(1, 3), 255, undefined, { mode: 'Normal', groupAlpha: targetAlpha });
      expect([...targetAlpha]).toStrictEqual([0.25, 1, Math.fround(0.5 + 64 / 255)]);
    });

    it('leaves a pixel whose group alpha is 0 as it is', () => {
      const into = backdrop();
      compositeNonIsolated(into, group, Float32Array.of(0, 0), row(1, 3), 255, undefined, { mode: 'Multiply', groupAlpha: undefined });
      expect([...into.rgba]).toStrictEqual([...backdrop().rgba]);
    });
  });

  describe('properties', () => {
    const byte = fc.integer({ min: 0, max: 255 });
    const pixels = fc.array(fc.tuple(byte, byte, byte, byte), { minLength: 3, maxLength: 3 });
    const coverage = fc.array(byte, { minLength: 3, maxLength: 3 });
    const masks = fc.option(fc.record({ bytes: coverage, outside: byte }), { nil: undefined });
    const modes = fc.constantFrom(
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
    );
    const normal = { mode: 'Normal', groupAlpha: undefined } as const;

    it('composites under Normal into a buffer with no group alpha as with no blending', async () => {
      await fc.assert(
        fc.property(pixels, pixels, coverage, masks, byte, (backdropPixels, colours, covered, drawn, alpha) => {
          const [red = 0, green = 0, blue = 0] = colours[0] ?? [];
          const colour = [red, green, blue, alpha] as const;
          const flat = Uint8Array.from(colours.flat());
          const cover = Uint8Array.from(covered);
          const layer = raster(box, colours);
          const through = drawn === undefined ? undefined : mask(row(1, 2), drawn.bytes.slice(0, 1), drawn.outside);
          expect([
            after(backdropPixels, into => {
              compositeBand(into, box, cover, colour, through, normal);
            }),
            after(backdropPixels, into => {
              compositeColours(into, box, cover, flat, alpha, through, normal);
            }),
            after(backdropPixels, into => {
              compositeLayer(into, layer, box, alpha, through, normal);
            }),
          ]).toStrictEqual([
            after(backdropPixels, into => {
              compositeBand(into, box, cover, colour, through);
            }),
            after(backdropPixels, into => {
              compositeColours(into, box, cover, flat, alpha, through);
            }),
            after(backdropPixels, into => {
              compositeLayer(into, layer, box, alpha, through);
            }),
          ]);
        }),
      );
    });

    it('composites a fill and stroke under Normal into a buffer with no group alpha as with no blending', async () => {
      await fc.assert(
        fc.property(pixels, pixels, coverage, coverage, masks, (backdropPixels, colours, fillCoverage, strokeCoverage, drawn) => {
          const [fillColour = [0, 0, 0, 0], strokeColour = [0, 0, 0, 0]] = colours;
          const fill: KnockoutPart = {
            band: box,
            coverage: Uint8Array.from(fillCoverage),
            colour: [fillColour[0], fillColour[1], fillColour[2], fillColour[3]],
          };
          const stroke: KnockoutPart = {
            band: box,
            coverage: Uint8Array.from(strokeCoverage),
            colour: [strokeColour[0], strokeColour[1], strokeColour[2], strokeColour[3]],
          };
          const through = drawn === undefined ? undefined : mask(row(1, 2), drawn.bytes.slice(0, 1), drawn.outside);
          expect(
            after(backdropPixels, into => {
              compositeKnockout(into, fill, stroke, through, normal);
            }),
          ).toStrictEqual(
            after(backdropPixels, into => {
              compositeKnockout(into, fill, stroke, through);
            }),
          );
        }),
      );
    });

    // ISO 32000-1:2008, 11.3.6: where the backdrop's alpha is 0, (1 − αb) Cs + αb B(Cb, Cs) is Cs, so every mode composites as Normal.
    it('composites over a transparent backdrop under any mode as Normal', async () => {
      await fc.assert(
        fc.property(pixels, pixels, coverage, modes, byte, (backdropPixels, colours, covered, mode, alpha) => {
          const transparent = backdropPixels.map(([red, green, blue]) => [red, green, blue, 0]);
          const flat = Uint8Array.from(colours.flat());
          const expected = raster(box, transparent);
          compositeColours(expected, box, Uint8Array.from(covered), flat, alpha);
          const actual = raster(box, transparent);
          compositeColours(actual, box, Uint8Array.from(covered), flat, alpha, undefined, { mode, groupAlpha: undefined });
          expect([...actual.rgba]).toStrictEqual([...expected.rgba]);
        }),
      );
    });

    // 11.4.8: at q = 1 under Normal the group's result composited onto its backdrop is the buffer that holds both, so taking the backdrop in and compositing the group back gives the buffer wherever the group painted.
    it('gives back the buffer that holds the backdrop when the group is composited at alpha 255 under Normal', async () => {
      await fc.assert(
        fc.property(pixels, pixels, (backdropPixels, groupPixels) => {
          const group = raster(box, groupPixels);
          const groupAlpha = new Float32Array(3);
          underlayBackdrop(group, raster(box, backdropPixels), groupAlpha);
          const into = raster(box, backdropPixels);
          compositeNonIsolated(into, group, groupAlpha, box, 255, undefined, { mode: 'Normal', groupAlpha: undefined });
          const expected = groupPixels.flatMap((pixel, index) =>
            pixel[3] === 0 ? (backdropPixels[index] ?? []) : [...group.rgba.subarray(index * 4, index * 4 + 4)],
          );
          expect([...into.rgba]).toStrictEqual(expected);
        }),
      );
    });
  });
});

describe('compositeOntoPaper', () => {
  // ISO 32000-1:2008, 11.4.7: (C × a + 255 × (255 − a)) / 255 at alpha 255. (51, 153, 102) at 214 gives 83.8, 169.4 and 126.6; at 0 the paper; at 255 the colour as it is.
  it('composites each pixel onto opaque white and leaves an opaque pixel as it is', () => {
    const rgba = Uint8ClampedArray.of(51, 153, 102, 214, 9, 9, 9, 0, 12, 34, 56, 255);
    compositeOntoPaper(rgba);
    expect([...rgba]).toStrictEqual([84, 169, 127, 255, 255, 255, 255, 255, 12, 34, 56, 255]);
  });
});
