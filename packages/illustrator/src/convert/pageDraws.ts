import type { AffineMatrix } from '../geometry/transform.ts';
import type { Paint, PathGeometry, SpotColor } from '../model/illustratorDocument.ts';
import type { CodedBlendMode } from '../syntax/blendModeCodes.ts';
import type { Surroundings } from './clipChains.ts';
import type { PageImage } from './pageImages.ts';
import type { Approximation, RefusedConstruct } from './pageItems.ts';
import type { PageShading } from './pageShadings.ts';
import type { GeometryPaint, PaintGlyph, PaintLine, PaintPath } from '@pdfwright/core/inspect';

import { areaOf, hasSegment, strokeGeometryOf } from '../geometry/pathGeometry.ts';

import { glyphGeometries, glyphsHaveSegment } from './convertText.ts';

/** What a fill or stroke paints: a path in page space, or the glyphs of text, each its own object (ISO 32000-1:2008, 9.3.6). */
export type Shape = PaintPath | ReadonlyArray<PaintGlyph>;

/** How a paint composites as one object: its own alpha constant and blend mode (ISO 32000-1:2008, 11.3.5 and 11.6.4.4). */
export interface Compositing {
  readonly alpha: number;
  readonly blendMode: CodedBlendMode;
}

export interface PageFill extends Compositing {
  readonly kind: 'fill';
  readonly chain: Surroundings;
  readonly shape: Shape;
  readonly paint: Paint;
  readonly approximations: ReadonlyArray<Approximation>;
  readonly overprint: boolean;
}

/** What `sh` paints of the clip, or a fill in the colour of a shading pattern (ISO 32000-1:2008, 8.7.4). */
export interface PageGradient extends Compositing {
  readonly kind: 'gradient';
  readonly chain: Surroundings;
  /** Undefined for `sh`. */
  readonly shape: Shape | undefined;
  readonly shading: PageShading;
  /** The shading's space to the page's. */
  readonly transform: AffineMatrix;
  readonly approximations: ReadonlyArray<Approximation>;
  readonly overprint: false;
}

export interface PageStroke extends Compositing {
  readonly kind: 'stroke';
  readonly chain: Surroundings;
  readonly shape: Shape;
  readonly paint: Paint;
  readonly approximations: ReadonlyArray<Approximation>;
  readonly overprint: boolean;
  readonly line: PaintLine;
  readonly transform: AffineMatrix;
  // Whether it is the stroke of the fill before it, as `B`, `B*`, `b` and `b*` paint, and text in render modes 2 and 6, both at one alpha constant and in the Normal blend mode.
  readonly paired: boolean;
}

/** The colour of an image mask's paint as the constant samples of a raster: CMYK, or a spot's ink amounts, none at full tint. */
export type MaskColour =
  | { readonly space: 'cmyk'; readonly samples: Uint8Array }
  | { readonly space: 'spot'; readonly spot: SpotColor; readonly samples: Uint8Array | undefined };

/** An image or image mask, drawn by `transform` from the unit square. */
export interface PageRaster extends Compositing {
  readonly kind: 'image';
  readonly chain: Surroundings;
  readonly image: PageImage;
  readonly mask: MaskColour | undefined;
  readonly approximations: ReadonlyArray<Approximation>;
  readonly transform: AffineMatrix;
}

/** The first paint the page refuses under a construct, standing in the paint order for every paint it refuses under that construct. */
export interface PageRefusal {
  readonly kind: 'refused';
  readonly construct: RefusedConstruct;
}

/** What one paint of the page gives every placement. */
export type PageDraw = PageFill | PageGradient | PageStroke | PageRaster | PageRefusal;

/** Whether two operators paint one shape. The fill and stroke of text in render modes 2 and 6 share their glyphs. */
export const sameShape = (first: Shape, second: Shape): boolean =>
  first === second ||
  ('segments' in first &&
    'segments' in second &&
    first.segments === second.segments &&
    first.points.length === second.points.length &&
    first.points.every((value, at) => value === second.points[at]));

/** The shape a path or text paint paints, where the walk gives one. */
export const shapeOf = (paint: GeometryPaint): Shape | undefined =>
  paint.operation === 'text-fill' || paint.operation === 'text-stroke' ? paint.glyphs : paint.path;

/** Whether the shape has a line or curve, without which neither a fill nor a stroke of it paints anything here: a stroke's dot of a closed single point under round caps is refused before this is asked (ISO 32000-1:2008, 8.5.3.1 and 8.5.3.2). */
export const shapeHasSegment = (shape: Shape): boolean => ('segments' in shape ? hasSegment(shape) : glyphsHaveSegment(shape));

/** The geometries a fill or stroke of the shape gives under `matrix`, one for a path and one for each glyph with a contour, empty where it paints nothing. */
export const geometriesOf = (kind: 'fill' | 'stroke', shape: Shape, matrix: AffineMatrix): ReadonlyArray<PathGeometry> => {
  if (!('segments' in shape)) {
    return glyphGeometries(shape, matrix);
  }
  const geometry = kind === 'stroke' ? strokeGeometryOf(shape, matrix) : areaOf(shape, matrix);
  return geometry === undefined ? [] : [geometry];
};
