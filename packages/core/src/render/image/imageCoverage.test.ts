import type { Matrix } from '../../content/matrix.ts';
import type { Rgba } from '../../testing/imagePage.ts';

import { describe, expect, it } from 'vitest';

import { CLEAR, imageObject, renderImagePage, rgbaRows } from '../../testing/imagePage.ts';

import { coveredColumns } from './imageCoverage.ts';

// The columns coveredColumns gives rows 0 to 3.
const firstRows = (toDevice: Matrix) => [0, 1, 2, 3].map(row => coveredColumns(toDevice, row));

// ISO 32000-1:2008, 10.6.4: "only those pixels whose centres lie within the region shall be painted", with no averaging over the pixel's area.
describe('coveredColumns', () => {
  it('takes a centre on a left side in and one on a right side out', () => {
    // A square 10.5 wide from x 0 and one 9.5 wide from x 10.5, each 4 tall: column 10's centre, 10.5, lies on the first square's right side and the second's left side.
    // A closed rule would give it to both, an open rule to neither.
    expect([coveredColumns([10.5, 0, 0, 4, 0, 0], 1), coveredColumns([9.5, 0, 0, 4, 10.5, 0], 1)]).toStrictEqual([
      { first: 0, end: 10 },
      { first: 10, end: 20 },
    ]);
  });

  it('decides a centre on a side in device space whatever the orientation of the square', () => {
    // The same two squares mirrored, the first running from x 10.5 back to 0 and the second from x 20 back to 10.5, cover the same columns.
    expect([coveredColumns([-10.5, 0, 0, 4, 10.5, 0], 1), coveredColumns([-9.5, 0, 0, 4, 20, 0], 1)]).toStrictEqual([
      { first: 0, end: 10 },
      { first: 10, end: 20 },
    ]);
  });

  it('takes a row whose centre lies on the top side in and one on the bottom side out, device y growing downwards', () => {
    // The square runs from device y 0.5 to 2.5: row 0's centre lies on its top side, row 2's on its bottom side, and row 3's below it. The square flipped, from 2.5 up to 0.5, covers the same rows.
    const covered = [{ first: 1, end: 4 }, { first: 1, end: 4 }, undefined, undefined];
    expect([firstRows([3, 0, 0, 2, 1, 0.5]), firstRows([3, 0, 0, -2, 1, 2.5])]).toStrictEqual([covered, covered]);
  });

  it('gives no columns to a row whose centre line meets the square only at a corner', () => {
    // A square turned an eighth of a turn with its top corner at (2.5, 0.5): row 0's centre line touches only that corner.
    expect([coveredColumns([1, 1, -1, 1, 2.5, 0.5], 0), coveredColumns([1, 1, -1, 1, 2.5, 0.5], 1)]).toStrictEqual([undefined, { first: 1, end: 3 }]);
  });
});

// DeviceRGB images of one sample each: A, object 100, is 20 40 160, B, object 101, 200 120 40, C, object 102, 60 190 90, and D, object 103, 230 220 30.
const PAIR = [
  imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(20, 40, 160)),
  imageObject(101, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(200, 120, 40)),
  imageObject(102, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(60, 190, 90)),
  imageObject(103, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(230, 220, 30)),
];
const RESOURCES = '/XObject<</A 100 0 R/B 101 0 R/C 102 0 R/D 103 0 R>>/ExtGState<</Half<</ca 0.5>>>>';

// At ca 0.5, alpha round(127.5) = 128, an image painted once over the transparent background leaves its colour at alpha 128; painted twice, or at a partial coverage, a pixel's alpha differs.
const PAINTED: ReadonlyMap<string, Rgba> = new Map([
  ['A', [20, 40, 160, 128]],
  ['B', [200, 120, 40, 128]],
  ['C', [60, 190, 90, 128]],
  ['D', [230, 220, 30, 128]],
]);

const letters = (...rows: ReadonlyArray<string>): Array<number> => rgbaRows(...rows.map(row => Array.from(row, letter => PAINTED.get(letter) ?? CLEAR)));

describe('images that abut', () => {
  it('leave no seam where they meet at a fractional position on a pixel centre', () => {
    // A is 10.5 wide from x 0, B 9.5 wide from x 10.5, on a page 20 by 4: column 10's centre lies on the boundary, and B, to its right, paints it.
    // Over white paper both opaque, column 10 is B's colour as every other column of B is, with no lighter seam.
    const translucent = renderImagePage({
      width: 20,
      height: 4,
      content: '/Half gs q 10.5 0 0 4 0 0 cm /A Do Q q 9.5 0 0 4 10.5 0 cm /B Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    const row = 'AAAAAAAAAABBBBBBBBBB';
    expect([...translucent.rgba]).toStrictEqual(letters(row, row, row, row));
    const opaque = renderImagePage({
      width: 20,
      height: 4,
      content: 'q 10.5 0 0 4 0 0 cm /A Do Q q 9.5 0 0 4 10.5 0 cm /A Do Q',
      resources: RESOURCES,
      objects: PAIR,
      render: { background: 'paper' },
    });
    expect([...opaque.rgba]).toStrictEqual(rgbaRows(...Array.from({ length: 4 }, () => Array.from({ length: 20 }, (): Rgba => [20, 40, 160, 255]))));
  });

  it('leave no seam between four strips 5.15 tall stacked', () => {
    // The strips run from y 0, 5.15, 10.3 and 15.45 to 20.6 on a page 2 by 21: every row's centre, from y 0.5 to 20.5, lies inside exactly one strip, so every pixel is painted once.
    const page = renderImagePage({
      width: 2,
      height: 21,
      content: '/Half gs q 2 0 0 5.15 0 0 cm /A Do Q q 2 0 0 5.15 0 5.15 cm /A Do Q q 2 0 0 5.15 0 10.3 cm /A Do Q q 2 0 0 5.15 0 15.45 cm /A Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    expect([...page.rgba]).toStrictEqual(letters(...Array.from({ length: 21 }, () => 'AA')));
  });

  it('leave no seam in a grid of three by three images at fractional positions', () => {
    // Each image is 3.3 by 2.7, the grid running from x 0.4 to 10.3 and from y 0.6 to 8.7 on a page 11 by 9.
    // Columns 0 to 9 have their centres from x 0.5 to 9.5 inside, and column 10's, 10.5, lies outside; device rows 0 to 7 have theirs from y 8.5 down to 1.5 inside, and row 8's, 0.5, lies outside.
    const cells = [0.4, 3.7, 7].flatMap(x => [0.6, 3.3, 6].map(y => `q 3.3 0 0 2.7 ${String(x)} ${String(y)} cm /A Do Q`));
    const page = renderImagePage({ width: 11, height: 9, content: `/Half gs ${cells.join(' ')}`, resources: RESOURCES, objects: PAIR });
    expect([...page.rgba]).toStrictEqual(letters(...Array.from({ length: 8 }, () => 'AAAAAAAAAA.'), '...........'));
  });

  it('leave no seam when turned by a rotation that is not a quarter turn', () => {
    // 2 1 -1 2 sends the unit square's sides along (2, 1) and (-1, 2); B is A moved by (2, 1), so they share the side from (6.5, 2.5) to (5.5, 4.5) on a page 10 by 7.
    // In device space, y = 7 - page y, A's corners are (4.5, 5.5), (6.5, 4.5), (5.5, 2.5) and (3.5, 3.5) and B's (6.5, 4.5), (8.5, 3.5), (7.5, 1.5) and (5.5, 2.5), each of area 5.
    // Row 2 (centre y 2.5) crosses B from x 5.5 to 8 and touches A only at its top corner (5.5, 2.5), which B takes: columns 5 to 7 are B's.
    // Row 3 (y 3.5) crosses A from x 3.5 to 6.25 and B from 6.25 to 8.5: columns 3 to 5 are A's and 6 and 7 B's.
    // Row 4 (y 4.5) crosses A from x 4 to 6.5, columns 4 and 5, and meets B only at its bottom corner (6.5, 4.5), which lies on A's right side and so in neither.
    // 10 pixels, the area of the two.
    const page = renderImagePage({
      width: 10,
      height: 7,
      content: '/Half gs q 2 1 -1 2 4.5 1.5 cm /A Do Q q 2 1 -1 2 6.5 2.5 cm /B Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    expect([...page.rgba]).toStrictEqual(letters('..........', '..........', '.....BBB..', '...AAABB..', '....AA....', '..........', '..........'));
  });

  it('leave no seam in a grid of two by two images turned by a rotation that is not a quarter turn, meeting at a pixel centre', () => {
    // Each image is 2 1 -1 2 cm, A from (4.5, 0.5), B moved by (2, 1), C by (-1, 2) and D by (1, 3), on a page 10 by 8: together a parallelogram of area 20, every centre inside it painted by one image.
    // The four meet at the page point (5.5, 3.5), device (5.5, 4.5), the centre of row 4, column 5: A's top corner and D's bottom corner, which the row's centre line touches without crossing, C's right corner, which lies on C's right sides, and B's left corner, so B paints it.
    const page = renderImagePage({
      width: 10,
      height: 8,
      content: '/Half gs q 2 1 -1 2 4.5 0.5 cm /A Do Q q 2 1 -1 2 6.5 1.5 cm /B Do Q q 2 1 -1 2 3.5 2.5 cm /C Do Q q 2 1 -1 2 5.5 3.5 cm /D Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    expect([...page.rgba]).toStrictEqual(
      letters('..........', '..........', '....DDD...', '..CCCDD...', '...CCBBB..', '...AAABB..', '....AA....', '..........'),
    );
  });
});
