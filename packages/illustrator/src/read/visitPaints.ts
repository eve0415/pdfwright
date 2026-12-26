import type { GradientPaint, Item, Paint, RasterItem, Stroke } from '../model/illustratorDocument.ts';

/** What `visitPaints` calls for each place an item holds a colour. */
export interface PaintVisitor {
  /** The paint of a path's fill, or of its stroke, which is then given with it. */
  readonly path: (paint: Paint | GradientPaint, stroke: Stroke | undefined) => void;
  readonly raster: (color: RasterItem<Uint8Array>['color']) => void;
}

/** Visits the paints of the items in order, a path's fill before its stroke, those inside groups and clipping groups among them. A gradient's stops are left to the visitor, since many paths can share them. */
export const visitPaints = (items: ReadonlyArray<Item<Uint8Array>>, visitor: PaintVisitor): void => {
  for (const item of items) {
    if (item.kind === 'path') {
      if (item.fill !== undefined) {
        visitor.path(item.fill.paint, undefined);
      }
      if (item.stroke !== undefined) {
        visitor.path(item.stroke.paint, item.stroke);
      }
    } else if (item.kind === 'raster') {
      visitor.raster(item.color);
    } else {
      visitPaints(item.items, visitor);
    }
  }
};
