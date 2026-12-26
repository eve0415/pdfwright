/** The side of the square Illustrator canvas, in points. */
export const CANVAS_SIZE = 16_383;

/** The canvas's middle on either axis, about which the first artboard lies. */
export const CANVAS_CENTRE: number = CANVAS_SIZE / 2;

/** How far from the canvas's low end the native coordinate 0 lies on an axis along which the first artboard is `size` points: the artboard centred, rounded down to a whole point. */
export const rulerOffset = (size: number): number => Math.floor(CANVAS_CENTRE - size / 2);

/** The `RulerOrigin` of a first artboard of `width` by `height` points, its upper-left corner on the canvas, whose y increases downward. Under a top-left native origin it is not rounded. */
export const rulerOrigin = (width: number, height: number, topLeft: boolean): readonly [x: number, y: number] =>
  topLeft ? [CANVAS_CENTRE - width / 2, CANVAS_CENTRE + height / 2] : [rulerOffset(width), rulerOffset(height)];
