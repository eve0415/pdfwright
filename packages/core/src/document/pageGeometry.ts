import type { BoxName, PlacementBoxes } from './loadedPage.ts';

import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';

/** A page boundary as a page is shown: the box clipped to the MediaBox, the page's Rotate and UserUnit, the size of the rotated box in PDF points, and the matrix that maps the page onto it (ISO 32000-1:2008, 7.7.3.3, Table 30 and 14.11.2). */
export interface PageGeometry {
  /** The box intersected with the MediaBox, as left, bottom, right and top in the page's unrotated coordinates. */
  readonly bbox: readonly [number, number, number, number];
  /** The clockwise page rotation, normalised to one revolution. */
  readonly rotate: 0 | 90 | 180 | 270;
  readonly userUnit: number;
  /** The width of the rotated box in default user space units multiplied by the UserUnit. */
  readonly width: number;
  /** The height of the rotated box in default user space units multiplied by the UserUnit. */
  readonly height: number;
  /** Maps the page's unrotated default user space to the rotated box with its lower left corner at the origin, scaled by the UserUnit, so the box occupies `[0, 0, width, height]`; `placePage` writes it as the form's Matrix (ISO 32000-1:2008, 8.10.1 and Table 95). */
  readonly matrix: readonly [a: number, b: number, c: number, d: number, e: number, f: number];
}

/** The geometry of a page boundary with the matrix that maps the box to the origin. */
export type PagePlacement = PageGeometry;

/** The geometry of the page boundary `box` from the boxes, Rotate and UserUnit read for it; throws ValidationError with reason `page-box-empty` for a box with no area inside the MediaBox, and ParseError for a Rotate that is not a multiple of 90 or a UserUnit that gives no finite positive dimensions or no finite matrix. */
export const pageGeometry = (boxes: PlacementBoxes, box: BoxName): PagePlacement => {
  const [left, bottom, right, top] = boxes.box.rect;
  const [ml, mb, mr, mt] = boxes.mediaBox.rect;
  // ISO 32000-1:2008, 14.11.2: page boundaries are effectively reduced to their intersection with MediaBox.
  const bbox = [Math.max(left, ml), Math.max(bottom, mb), Math.min(right, mr), Math.min(top, mt)] as const;
  const [x0, y0, x1, y1] = bbox;
  if (x0 >= x1 || y0 >= y1) {
    throw new ValidationError(`the page's ${box} has no area inside MediaBox`, 'page-box-empty');
  }
  // ISO 32000-1:2008, Table 30: Rotate is clockwise in multiples of 90, and UserUnit is a positive number of PDF points.
  const rotate = ((boxes.rotate % 360) + 360) % 360;
  if (rotate !== 0 && rotate !== 90 && rotate !== 180 && rotate !== 270) {
    throw new ParseError('page Rotate is not a multiple of 90', 0, 'page-rotate');
  }
  const { userUnit } = boxes;
  const width = (x1 - x0) * userUnit;
  const height = (y1 - y0) * userUnit;
  // ISO 32000-1:2008, 8.10.1 and Table 95: Matrix maps the form's BBox from form space to user space.
  const matrices = {
    0: [1, 0, 0, 1, -x0, -y0],
    90: [0, -1, 1, 0, -y0, x1],
    180: [-1, 0, 0, -1, x1, y1],
    270: [0, 1, -1, 0, y1, -x0],
  } as const;
  const scaled = (value: number): number => (value === 0 ? 0 : value * userUnit);
  const [a, b, c, d, e, f] = matrices[rotate];
  const matrix = [scaled(a), scaled(b), scaled(c), scaled(d), scaled(e), scaled(f)] as const;
  // A box whose size is finite can still lie so far from the origin that the translation overflows.
  if (userUnit <= 0 || !Number.isFinite(width) || !Number.isFinite(height) || !matrix.every(Number.isFinite)) {
    throw new ParseError('page UserUnit does not give finite positive dimensions and a finite matrix', 0);
  }
  const quarterTurn = rotate === 90 || rotate === 270;
  return {
    bbox,
    rotate,
    userUnit,
    width: quarterTurn ? height : width,
    height: quarterTurn ? width : height,
    matrix: Object.freeze(matrix),
  };
};
