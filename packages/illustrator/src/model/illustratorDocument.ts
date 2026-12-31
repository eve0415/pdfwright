import type { AffineMatrix } from '../geometry/transform.ts';
import type { GraphicsStateOptions, ImagePlane, Length, OpenTypeFont, PdfDate } from '@pdfwright/core';

/** A distance in points, as a number or an exact rational length. */
export type Coordinate = number | Length;
/** A point measured from the first artboard's lower-left corner, with y increasing upward, whichever artboard it lies on. */
export type Point = readonly [x: Coordinate, y: Coordinate];

/** Bleed around an artboard, the same on every side or per side, in points. */
export type Bleed = Coordinate | { readonly top: Coordinate; readonly right: Coordinate; readonly bottom: Coordinate; readonly left: Coordinate };

/** Print-production artwork on one or more artboards, written as one visible PDF page per artboard and an Illustrator-native layer copy. `Samples` is how its rasters hold their samples: in arrays, as the reader gives them, or also as compressed planes, as the writer takes them. */
export interface IllustratorDocument<Samples extends RasterSamples = RasterSamples> {
  /** At least one artboard; artboard i is PDF page i. Every point in the layers is measured from the first artboard's lower-left corner, with y increasing upward. */
  readonly artboards: ReadonlyArray<Artboard>;
  /** Bleed around every artboard; none by default. */
  readonly bleed?: Bleed;
  /** Paint order, bottom layer first. */
  readonly layers: ReadonlyArray<Layer<Samples>>;
  readonly lastModified: PdfDate;
  /** The native header's `%%Title`, written as UTF-8; any text without C0 controls, U+007F or lone surrogates; defaults to empty. */
  readonly title?: string;
  /** The name of Illustrator's registration swatch, which Illustrator localizes, `'[Registration]'` by default; written in UTF-8 only when a path paints registration, and like a spot name non-empty, without C0 controls, U+007F or lone surrogates. No spot or process swatch may have this name. */
  readonly registrationName?: string;
  /** Base name for unnamed gradient definitions, 'Unnamed gradient' by default. Later names add a number from 2, skipping names already given. */
  readonly gradientName?: string;
}

/** An artboard: its lower-left corner in model coordinates, 0 0 by default and always for the first artboard, its size in points and an optional name. */
export interface Artboard {
  readonly x?: Coordinate;
  readonly y?: Coordinate;
  readonly width: Coordinate;
  readonly height: Coordinate;
  readonly name?: string;
}

/** A top-level layer, visible, printing, unlocked and opaque by default, with an RGB Layers-panel colour that defaults by position. */
export interface Layer<Samples extends RasterSamples = RasterSamples> {
  /** Names may repeat. The native copy assigns distinct XMLUIDs. */
  readonly name: string;
  readonly visible?: boolean;
  /**
   * Whether Illustrator prints the layer, true by default.
   * A hidden layer's native copy always records it as printing, so `false` on a hidden layer is not kept, and the layer prints once it is shown.
   * `writeIllustratorPdf` refuses `false` on a shown layer with `IllustratorUnsupportedFeatureError` reason `illustrator-layer-print`, because its page cannot mark a layer as not printing; `attachIllustratorData` writes it.
   */
  readonly printable?: boolean;
  readonly locked?: boolean;
  readonly opacity?: number;
  readonly color?: readonly [red: number, green: number, blue: number];
  /** Paint order, bottom item first. */
  readonly items: ReadonlyArray<Item<Samples>>;
}

/** One object on a layer or in a group. */
export type Item<Samples extends RasterSamples = RasterSamples> = PathItem | RasterItem<Samples> | ClipGroup<Samples> | Group<Samples>;

/**
 * One or more subpaths filled, stroked or clipped as a single path.
 *
 * One subpath is written to the native copy as an ordinary path; two or more are written as a compound path.
 */
export interface PathGeometry {
  /** At least one subpath. */
  readonly subpaths: ReadonlyArray<Subpath>;
  /** How overlapping subpaths and self-intersections enclose area for the fill and the clip; `'nonzero'` by default. The stroke is the same under both rules. */
  readonly fillRule?: FillRule;
}

/** A subpath, closed by default. The writer adds a final line to the start of a closed subpath when needed. */
export interface Subpath {
  readonly start: Point;
  readonly segments: ReadonlyArray<Segment>;
  /** Whether a straight line joins the end back to the start, as `h` does (ISO 32000-1:2008, 8.5.2.1); a fill and a clip enclose the same area either way, and only a stroke differs. `true` by default. */
  readonly closed?: boolean;
  /**
   * What the anchors are in the native copy whose segments give no `anchor`, the one a closing line the writer adds ends on included: `'corner'`, the default, or `'tangent'`, smooth where the path goes through the anchor turning by less than about 1° and a corner elsewhere.
   * The ends of an open subpath are corners.
   */
  readonly anchors?: 'corner' | 'tangent';
}

/** The nonzero winding number rule or the even-odd rule of ISO 32000-1:2008, 8.5.3.3. */
export type FillRule = 'nonzero' | 'evenodd';

/** A quadratic segment is written as the cubic curve that traces the same points. */
export type Segment =
  | { readonly kind: 'line'; readonly to: Point; readonly anchor?: Anchor }
  | { readonly kind: 'curve'; readonly control1: Point; readonly control2: Point; readonly to: Point; readonly anchor?: Anchor }
  | { readonly kind: 'quadratic'; readonly control: Point; readonly to: Point; readonly anchor?: Anchor };

/** Whether the anchor a segment ends on is a corner or a smooth point in the native copy; as the subpath's `anchors` says by default. */
export type Anchor = 'corner' | 'smooth';

/** A named spot colorant with its alternate colour. */
export interface SpotColor {
  /** The swatch name, which the native copy always holds in UTF-8, and the page colorant name too when `nameBytes` is absent. Must be non-empty and contain no C0 controls, U+007F or lone surrogates. */
  readonly name: string;
  /** The colorant name bytes on the visible PDF page when they are not `name` in UTF-8, such as the Shift_JIS bytes Illustrator writes there on a Japanese system; from 1 to 127 bytes with no NUL, and not required to be any encoding of `name`. */
  readonly nameBytes?: Uint8Array;
  /** The full-tint alternate on the PDF page, with components from 0 to 1. An RGB alternate also keeps the native paint's CMYK components. */
  readonly alternate:
    | { readonly space: 'cmyk'; readonly components: readonly [c: number, m: number, y: number, k: number] }
    | {
        readonly space: 'rgb';
        readonly components: readonly [r: number, g: number, b: number];
        readonly nativeCmyk: readonly [c: number, m: number, y: number, k: number];
      };
}

/** A named swatch of a process CMYK colour with components from 0 to 1, such as the black Illustrator names `C=0 M=0 Y=0 K=100`. */
export interface ProcessSwatch {
  /** The swatch name, held in UTF-8 in the native copy only. Must be non-empty and contain no C0 controls, U+007F or lone surrogates. */
  readonly name: string;
  readonly cmyk: readonly [c: number, m: number, y: number, k: number];
}

/**
 * A process CMYK colour with components from 0 to 1, a spot colour at a tint from 0 to 1, 1 by default, or the registration colour at a tint from 0 to 1, 1 by default, which paths alone take.
 *
 * The page paints registration in the Separation colour space of the colorant All, which puts the tint on every plate, process and spot (ISO 32000-1:2008, 8.6.6.4), so even tint 0 knocks out every plate under a knockout paint. Overprint is passed through, but since All names every colorant, an overprinting registration paint leaves no plate unchanged (8.6.7).
 */
export type Paint =
  | { readonly kind: 'process'; readonly cmyk: readonly [c: number, m: number, y: number, k: number] }
  | { readonly kind: 'spot'; readonly spot: SpotColor; readonly tint?: number }
  | { readonly kind: 'registration'; readonly tint?: number };

/** A process or spot colour at a gradient stop; registration is not a stop colour. */
export type GradientStopColor = Extract<Paint, { readonly kind: 'process' | 'spot' }>;

/** One colour of a gradient's ramp and where it stands on the ramp. */
export interface GradientStop {
  /** The stop's position on the ramp, from 0 at the start or centre to 1 at the end or circle, not below the previous stop's (ISO 32000-1:2008, 7.10.4 orders a stitching function's bounds the same way); stops of equal offset give a hard edge. */
  readonly offset: number;
  /** Where between this stop and the next the two colours mix half and half, as a fraction of the distance between them, from 0.13 to 0.87 as Illustrator's Gradient panel allows, 0.5 by default; absent on the last stop. */
  readonly midpoint?: number;
  readonly color: GradientStopColor;
}

/** A linear gradient: a ramp of colours from `start` to `end`, constant across the ramp's direction, as the axial shading of ISO 32000-1:2008, 8.7.4.5.3 is. */
export interface LinearGradient {
  /** Distinct ends in model coordinates. The reader places the start on the dominant axis, preserving the ramp up to native precision. */
  readonly shape: { readonly kind: 'linear'; readonly start: Point; readonly end: Point };
  /** At least two, in ramp order. */
  readonly stops: ReadonlyArray<GradientStop>;
  /** A non-empty native name identifies one gradient kind and stop list. */
  readonly name?: string;
}

/**
 * A circular ramp from the centre at offset 0 to the circle at 1, with the end colours extended (ISO 32000-1:2008, 8.7.4.5.4).
 * The radius is positive and the centre must be within 0.0001 pt per axis of the centre of the outline bounds.
 */
export interface RadialGradient {
  readonly shape: { readonly kind: 'radial'; readonly center: Point; readonly radius: Coordinate };
  readonly stops: ReadonlyArray<GradientStop>;
  readonly name?: string;
}

/** A linear or circular gradient defined by its shape and ordered colour stops. */
export type Gradient = LinearGradient | RadialGradient;

/**
 * A gradient fill, which only a path of one subpath takes, with no stroke and no overprint.
 *
 * `IllustratorUnsupportedFeatureError` with reason `illustrator-gradient` refuses the forms the native copy cannot hold: a gradient stroke, a stroke beside a gradient fill, a gradient on a path of two or more subpaths, and an overprinting gradient fill. `writeIllustratorPdf` also refuses with it stops that are not all process colours or all tints of one spot, because the shading it draws on the page has one colour space; `attachIllustratorData` writes them.
 *
 * For a linear gradient the extent of the path along the ramp, measured on its outline and not on its control points, must stay positive at native precision. Between two stops of colours a and b with midpoint m, the colour at a fraction u of the way from one to the other mixes them as a + (b − a)·w, with w = u^(ln 0.5 / ln m) for m from 0.5 up and w = 1 − (1 − u)^(ln 0.5 / ln(1 − m)) below, so that w is 0.5 at u = m.
 */
export interface GradientPaint {
  readonly kind: 'gradient';
  readonly gradient: Gradient;
}

/** A path's fill paint, knocking out by default. */
export interface Fill {
  readonly paint: Paint | GradientPaint;
  readonly overprint?: boolean;
}

/** The shape at the ends of open subpaths and dashes: ISO 32000-1:2008, 8.4.3.3, line cap styles 0, 1 and 2. */
export type LineCap = 'butt' | 'round' | 'projecting';

/** The shape at corners: ISO 32000-1:2008, 8.4.3.4, line join styles 0, 1 and 2. */
export type LineJoin = 'miter' | 'round' | 'bevel';

/** A dash pattern of ISO 32000-1:2008, 8.4.3.6: alternating dash and gap lengths, not all 0 as the page writes them, and the distance into the pattern at which the stroke starts, not negative. An empty array is a solid line, written with phase 0. */
export interface DashPattern {
  readonly array: ReadonlyArray<Coordinate>;
  readonly phase: Coordinate;
}

/**
 * A path's stroke paint, width and style, knocking out by default.
 *
 * The style defaults, butt caps, miter joins, a miter limit of 10 and a solid line, are those of ISO 32000-1:2008, 8.4.1, Table 52.
 */
export interface Stroke {
  readonly paint: Paint;
  /** Width zero draws a device hairline; ISO 32000-1:2008, 8.4.3.2. */
  readonly width: Coordinate;
  readonly overprint?: boolean;
  /** `'butt'` by default. */
  readonly cap?: LineCap;
  /** `'miter'` by default. */
  readonly join?: LineJoin;
  /** The ratio of miter length to line width beyond which a miter join is drawn beveled, at least 1; ISO 32000-1:2008, 8.4.3.5. 10 by default. */
  readonly miterLimit?: number;
  /** A solid line, `{ array: [], phase: 0 }`, by default. */
  readonly dash?: DashPattern;
}

/** Transparency of a painted path or raster in the native copy. A blend mode other than Normal and an opacity below 1 require attachIllustratorData. */
export interface ObjectTransparency {
  /** From 0 to 1, default 1. */
  readonly opacity?: number;
  /** The same modes as a group, default Normal. */
  readonly blendMode?: NonNullable<Group['blendMode']>;
  /** Treat alpha as shape, default false (ISO 32000-1:2008, 11.6.4.3). */
  readonly alphaIsShape?: boolean;
}

/** A path with a fill, a stroke or both. */
export interface PathItem {
  readonly kind: 'path';
  readonly transparency?: ObjectTransparency;
  readonly locked?: boolean;
  readonly geometry: PathGeometry;
  readonly fill?: Fill;
  readonly stroke?: Stroke;
}

/** One plane of 8-bit raster samples, from the top row down and interleaved by pixel: an array, or an `ImagePlane` that `createImagePlaneEncoder` of `@pdfwright/core` compressed from bands, so that no array has to hold the plane, that `uniformImagePlane` made of one repeated pixel, or that `imagePlaneFromFlate` made from zlib data without compressing it again. The native copy's identifiers of a plane made with `md5: false` come from the MD5 digest of its Adler-32 checksum and byte length (RFC 1950, 2.2), not of its samples: one changed sample always changes them, but compensating changes, such as +1 and −1 at two samples 65,521 bytes apart, can keep them. */
export type RasterSamples = Uint8Array | ImagePlane;

/**
 * An 8-bit gray, CMYK, spot or process-swatch raster of `width` by `height` pixels placed upright in `bounds` or by `matrix`, with an optional alpha plane.
 *
 * Spot and process-swatch samples are one byte per pixel, as `samplesAre` says: `'ink'`, the default, gives ink amounts with 255 the full tint of the spot or swatch; `'complement'` gives 255 less each ink amount, which the native copy stores as it is wherever it holds the complement, and the page draws through Decode [1 0] (ISO 32000-1:2008, 8.9.5.2), so that a plane compressed once is written in both without being compressed again. A spot raster without samples is at full tint, has at most 2^32 pixels, and takes `'complement'` only with samples; with `overprint` it leaves every other plate as it is where it paints (ISO 32000-1:2008, 8.6.7), as a white or varnish plate over the artwork does, and knocks them out by default. A process swatch must be one plate at full tint, such as `[0, 0, 0, 1]`: the page paints it as the Separation of that process colorant (ISO 32000-1:2008, 8.6.6.4), and the native copy as a tint of the swatch, so it adds no spot colour.
 */
export type RasterItem<Samples extends RasterSamples = RasterSamples> = RasterFields<Samples> & RasterPlacement;

/** The fields of a raster other than its placement. */
export interface RasterFields<Samples extends RasterSamples = RasterSamples> {
  readonly kind: 'raster';
  readonly transparency?: ObjectTransparency;
  readonly locked?: boolean;
  readonly width: number;
  readonly height: number;
  /** Gray samples run from 0 black to 255 white. Gray and RGB-alternate spot rasters require attachIllustratorData. */
  readonly color:
    | { readonly space: 'gray'; readonly samples: Samples }
    | { readonly space: 'cmyk'; readonly samples: Samples }
    | { readonly space: 'spot'; readonly spot: SpotColor; readonly samples?: Samples; readonly samplesAre?: 'ink' | 'complement'; readonly overprint?: boolean }
    | { readonly space: 'process'; readonly swatch: ProcessSwatch; readonly samples: Samples; readonly samplesAre?: 'ink' | 'complement' };
  /** Unassociated alpha, one byte per pixel, with 255 opaque. Omit for an opaque image. */
  readonly alpha?: Samples;
}

/** The rectangle an upright raster fills, its lower-left corner and its size. */
export interface RasterBounds {
  readonly x: Coordinate;
  readonly y: Coordinate;
  readonly width: Coordinate;
  readonly height: Coordinate;
}

/**
 * A PDF image matrix `[a, b, c, d, e, f]`, mapping the image's unit square to x y = a·u + c·v + e, b·u + d·v + f, with the top row of samples along v = 1 (ISO 32000-1:2008, 8.9.4).
 * The raster's top-left corner lands at (e + c, f + d), its top-right corner at (e + a + c, f + b + d), and its bottom-left corner at (e, f).
 */
export type RasterMatrix = readonly [a: Coordinate, b: Coordinate, c: Coordinate, d: Coordinate, e: Coordinate, f: Coordinate];

/** Where a raster is drawn: upright in `bounds`, or by `matrix`, which can also mirror, turn or skew it. A matrix without area, singular as given or as the native copy writes it, is refused with `IllustratorValidationError` reason `illustrator-model`. */
export type RasterPlacement = { readonly bounds: RasterBounds; readonly matrix?: never } | { readonly matrix: RasterMatrix; readonly bounds?: never };

/** Items clipped by a path geometry. */
export interface ClipGroup<Samples extends RasterSamples = RasterSamples> {
  readonly kind: 'clipGroup';
  readonly locked?: boolean;
  readonly clip: PathGeometry;
  readonly items: ReadonlyArray<Item<Samples>>;
}

/** Items grouped under one opacity and blend mode, opaque, non-isolated and `'Normal'` by default. */
export interface Group<Samples extends RasterSamples = RasterSamples> {
  readonly kind: 'group';
  readonly locked?: boolean;
  readonly opacity?: number;
  readonly isolated?: boolean;
  /**
   * The blend mode the group is composited with as a whole, one of the 16 standard blend modes of ISO 32000-1:2008, 11.3.5, Tables 136 and 137, `'Normal'` when omitted.
   * Inside the group the blend mode starts again at Normal, its initial value (11.6.6). `'Darken'`, `'Lighten'`, `'HardLight'` and `'SoftLight'`, whose native codes are not confirmed, raise `IllustratorUnsupportedFeatureError` with reason `illustrator-blend-mode`, and any other value `IllustratorValidationError` with reason `illustrator-model`, before anything is written.
   */
  readonly blendMode?: NonNullable<GraphicsStateOptions['blendMode']>;
  readonly items: ReadonlyArray<Item<Samples>>;
  /**
   * Live text the drawn page shows in place of `items`, for a program that reads the page's text; the native copy, which holds no text, keeps `items`, which should be the outlines of the same glyphs, as `outlineText` makes them, and which alone decide the pages and bounds the group has.
   * The text is painted in the fill of `items`, so each of them must be a path with the same process, spot or registration fill, and no stroke; the group must be opaque, not isolated and `'Normal'`. `readIllustratorPdf` reads the native copy, so it returns the group without its text, and `attachIllustratorData` draws no page, so it leaves the text out.
   */
  readonly pageText?: PageText;
}

/** One horizontal line of text, shown as `show` of `@pdfwright/core` shows it. */
export interface PageText {
  readonly text: string;
  readonly font: OpenTypeFont;
  /** In points, above 0. */
  readonly fontSize: number;
  /** Maps the line's space, in points with y up and the line's origin at 0 0, to model coordinates, as the matrix of `outlineText` does. */
  readonly matrix: AffineMatrix;
  /** Added after each character, in points of the line's space; 0 by default. */
  readonly characterSpacing?: number;
}
