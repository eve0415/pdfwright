import type { LoadedDocument } from './loadDocument.ts';
import type { BoxName, EffectiveBox, ObjectResolver, PlacementBoxes } from './loadedPage.ts';
import type { PageEntry } from './pageTree.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { shownValue } from '../error/shownValue.ts';
import { ValidationError } from '../error/validationError.ts';

import { internalsOf } from './documentInternals.ts';
import { effectivePlacementBoxes } from './loadedPage.ts';

/** A page boundary and how it maps to the origin: the box clipped to the MediaBox, the page's Rotate and UserUnit, the size of the result in PDF points, and the matrix that maps the box to the origin. */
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
  /** Maps the unrotated page space to the rotated box with its lower left corner at the origin, scaled by the UserUnit. */
  readonly matrix: ReadonlyArray<number>;
}

/** The geometry of the page boundary `box` from the boxes, Rotate and UserUnit read for it; throws ValidationError with reason `page-box-empty` for a box with no area inside the MediaBox, and ParseError for a Rotate that is not a multiple of 90 or a UserUnit that does not give finite positive dimensions. */
export const pageGeometry = (boxes: PlacementBoxes, box: BoxName): PageGeometry => {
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
    throw new ParseError('page Rotate is not a multiple of 90', 0);
  }
  const { userUnit } = boxes;
  const width = (x1 - x0) * userUnit;
  const height = (y1 - y0) * userUnit;
  if (userUnit <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new ParseError('page UserUnit does not give finite positive dimensions', 0);
  }
  // ISO 32000-1:2008, 8.10.1 and Table 95: Matrix maps the form's BBox from form space to user space.
  const matrices = {
    0: [1, 0, 0, 1, -x0, -y0],
    90: [0, -1, 1, 0, -y0, x1],
    180: [-1, 0, 0, -1, x1, y1],
    270: [0, 1, -1, 0, y1, -x0],
  };
  const quarterTurn = rotate === 90 || rotate === 270;
  return {
    bbox,
    rotate,
    userUnit,
    width: quarterTurn ? height : width,
    height: quarterTurn ? width : height,
    matrix: matrices[rotate].map(value => (value === 0 ? 0 : value * userUnit)),
  };
};

// A box that shares nothing with the one read from the source: its rectangle and the reference to the node it is inherited from are new.
export const ownBox = (box: EffectiveBox): EffectiveBox => {
  const rect: EffectiveBox['rect'] = [box.rect[0], box.rect[1], box.rect[2], box.rect[3]];
  const from = box.inheritedFrom;
  return from === undefined
    ? { rect, explicit: box.explicit }
    : { rect, explicit: box.explicit, inheritedFrom: { kind: 'reference', objectNumber: from.objectNumber, generation: from.generation } };
};

/** The boxes, Rotate and UserUnit a placement by `box` reads, with nothing shared with the source's page tree. */
export const readPlacementBoxes =
  (box: BoxName) =>
  (resolver: ObjectResolver, entry: PageEntry): PlacementBoxes => {
    const read = effectivePlacementBoxes(resolver, entry, box);
    return { box: ownBox(read.box), mediaBox: ownBox(read.mediaBox), rotate: read.rotate, userUnit: read.userUnit };
  };

/**
 * The geometry placing page `pageIndex` of `document` by `box` computes, reading only what it reads: the box and the boxes it defaults to (ISO 32000-1:2008, 7.7.3.3, Table 30), the MediaBox, Rotate and UserUnit, so a malformed box the placement does not use is never read.
 * Runs inside the operation of the caller, which pays for the reads.
 * Throws InvalidArgumentError for a document this library did not load or a page index out of range, ParseError for an unreadable box, Rotate or UserUnit, and what pageGeometry throws.
 */
export const readPageGeometry = (document: LoadedDocument, pageIndex: number, box: BoxName): PageGeometry => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new InvalidArgumentError('the document was not read by loadDocument');
  }
  // A value that is not an integer is checked before it indexes the pages, which would convert it to a key.
  const entry = Number.isSafeInteger(pageIndex) ? internals.pages[pageIndex] : undefined;
  if (entry === undefined) {
    throw new InvalidArgumentError(`page index ${shownValue(pageIndex)} is outside 0 to ${String(internals.pages.length - 1)}`);
  }
  return pageGeometry(readPlacementBoxes(box)(internals.objects, entry), box);
};
