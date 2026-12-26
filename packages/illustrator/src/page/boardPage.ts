import type { Coordinate, IllustratorDocument } from '../model/illustratorDocument.ts';
import type { PageFrame } from './pageItems.ts';
import type { Length } from '@pdfwright/core';

import { add, subtract } from '@pdfwright/core';

import { coordinateLength, coordinateNumber, writtenNumber } from '../geometry/coordinateNumber.ts';
import { bleedSides } from '../model/bleedSides.ts';

/** Where the page of one artboard lies on the canvas. */
export interface BoardPage {
  /** The artboard's corner and size in model coordinates. */
  readonly x: Length;
  readonly y: Length;
  readonly width: Length;
  readonly height: Length;
  /** The size of the MediaBox, the artboard with the bleed around it. */
  readonly mediaWidth: Length;
  readonly mediaHeight: Length;
  /** What the page's content is moved by. */
  readonly move: readonly [Coordinate, Coordinate];
  /** The MediaBox in model coordinates. */
  readonly frame: PageFrame;
}

/** Places the page of each artboard of a document `prepareDocument` has validated, in the order of the artboards, for reals written at `fractionDigits`. */
export const boardPages = (model: IllustratorDocument, fractionDigits: number): ReadonlyArray<BoardPage> => {
  const { left, right, top, bottom } = bleedSides(model);
  const written = (value: Coordinate): number => writtenNumber(value, fractionDigits);
  return model.artboards.map((artboard, index): BoardPage => {
    const x = coordinateLength(artboard.x ?? 0);
    const y = coordinateLength(artboard.y ?? 0);
    const width = coordinateLength(artboard.width);
    const height = coordinateLength(artboard.height);
    const mediaWidth = add(add(coordinateLength(left), width), coordinateLength(right));
    const mediaHeight = add(add(coordinateLength(bottom), height), coordinateLength(top));
    // The first artboard lies at 0 0, so its page is moved by the bleed alone, written as given.
    const move = index === 0 ? ([left, bottom] as const) : ([subtract(coordinateLength(left), x), subtract(coordinateLength(bottom), y)] as const);
    const [minX, minY] = [coordinateNumber(x) - coordinateNumber(left), coordinateNumber(y) - coordinateNumber(bottom)];
    const [moveX, moveY] = [written(move[0]), written(move[1])];
    const frame = {
      given: { minX, minY, maxX: minX + coordinateNumber(mediaWidth), maxY: minY + coordinateNumber(mediaHeight) },
      written: { minX: -moveX, minY: -moveY, maxX: written(mediaWidth) - moveX, maxY: written(mediaHeight) - moveY },
      fractionDigits,
    };
    return { x, y, width, height, mediaWidth, mediaHeight, move, frame };
  });
};
