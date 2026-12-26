import type { ClipGroup, Item, Paint, PathGeometry, PathItem, Point, RasterBounds, RasterItem, SpotColor, Stroke } from '../model/illustratorDocument.ts';
import type { Cmyk } from './colours.ts';
import type { ConvertSettings } from './convertOptions.ts';
import type { ImageRefusal, PageImage } from './pageImages.ts';
import type { BoxName, InspectWarning, LoadedDocument } from '@pdfwright/core';
import type {
  CMapProvider,
  FontProvider,
  GeometryPaint,
  PaintClip,
  PaintColour,
  PaintGlyph,
  PaintGlyphOutline,
  PaintLine,
  PaintPath,
  PaintTransparencyGroup,
  UnknownReason,
  WalkGeometryOptions,
} from '@pdfwright/core/inspect';

import { createBudget } from '@pdfwright/core';
import { walkGeometry } from '@pdfwright/core/inspect';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { sameAlternate } from '../model/spotAlternate.ts';
import { pageColorantBytes, spotNameKey } from '../model/spotName.ts';
import { ARTBOARD_SIZE_LIMIT, canvasRange, exceedsStrokeWidthLimit, strokeStyleProblem, vanishesOnPage } from '../model/validateDocument.ts';
import { formatNativeNumber } from '../native/formatNativeNumber.ts';
import { PAGE_NESTING } from '../page/drawPage.ts';

import { BlendingSpaces } from './blendingSpaces.ts';
import { TINT_TOLERANCE, deviceCmyk, linearTint, spotColour } from './colours.ts';
import { ItemPoints, convertSettings } from './convertOptions.ts';
import { glyphClip, glyphGeometries, glyphPoints, glyphRefusal, glyphsHaveSegment } from './convertText.ts';
import { ImageReads, hasSoftMask, orientation, readPageImage } from './pageImages.ts';
import { areaOf, hasSegment, strokeGeometryOf } from './pathGeometry.ts';
import { ACCURACY, compose, dashRange, dependsOnPath, keepsStroke, penWidth, scaledDash, singularValues } from './transform.ts';

/** An affine matrix `[a, b, c, d, e, f]`, mapping x y to a·x + c·y + e, b·x + d·y + f (ISO 32000-1:2008, 8.3.4). */
export type AffineMatrix = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

/** One placement of the page: where its artwork goes in model coordinates and the outline that clips it there. */
export interface PagePlacement {
  /** Maps the space `placePage`'s form occupies, `[0, 0, width, height]` of `LoadedPage.geometry(box)` after the page's Rotate and UserUnit, to model coordinates. Its entries and its determinant must be finite, and its determinant not zero. */
  readonly matrix: AffineMatrix;
  /** The piece's outline in model coordinates, which clips everything the placement holds. */
  readonly clip: PathGeometry;
}

/** What `convertPageToItems` converts and how it reads the page. */
export interface ConvertPageToItemsOptions {
  /** The placements, each converted to one entry of the result, in order; the array, each placement, its matrix and its clip are read once, before the document is, and copied. */
  readonly placements: ReadonlyArray<PagePlacement>;
  /** The page boundary the placements are measured from and clipped to, intersected with the MediaBox as `placePage` intersects it (ISO 32000-1:2008, 14.11.2); `CropBox` by default. */
  readonly box?: BoxName;
  /** The optional content reading `walkGeometry` takes. */
  readonly optionalContent?: WalkGeometryOptions['optionalContent'];
  /** Whose appearances are walked: `printable` by default, so that every annotation a printed sheet would show is listed as refused rather than lost; `none` converts the page content alone. */
  readonly annotations?: 'printable' | 'none' | 'all';
  /** Forwarded to `walkGeometry`, which counts a form's operations each time it is drawn; past it ResourceLimitError `max-operations`. A positive safe integer, as are the other limits; 10,000,000 by default. */
  readonly maxOperations?: number;
  /** Forwarded to `walkGeometry`; past it ResourceLimitError `max-content-bytes`. 268,435,456 (256 MiB) by default. */
  readonly maxContentBytes?: number;
  /** Forwarded to `walkGeometry`, which counts the glyphs of refused text too; past it ResourceLimitError `max-glyphs`. 1,000,000 by default. */
  readonly maxGlyphs?: number;
  /** Forwarded to `walkGeometry`, which counts the points of the page's paths and clipping paths once however many placements copy them, and those of a glyph's outline each time a glyph is given it; past it ResourceLimitError `max-path-points`. 16,777,216 by default. `walkGeometry`'s fixed limits on the clips it keeps apply too. */
  readonly maxPathPoints?: number;
  /** Forwarded to `walkGeometry`, which reads the outlines of glyphs as `renderPage` reads them: it gives a font program for a font whose own program cannot be drawn, called once per font key and request, as `renderPage`'s `fontProvider`; what it throws propagates unchanged. */
  readonly fontProvider?: FontProvider;
  /** Forwarded to `walkGeometry`: the most bytes the decoded font programs the call holds may count, a non-negative safe integer, as `renderPage`'s `maxFontBytes`, 25,165,824 (24 MiB) by default; the glyphs of a program that alone counts more are refused as `text-outline-not-kept`. */
  readonly maxFontBytes?: number;
  /** Forwarded to `walkGeometry` and to each read of an image, as `walkGeometry` and `LoadedDocument.imageRows` take it; past it ResourceLimitError `max-held-bytes`. By default the document's `LoadOptions.maxHeldBytes` alone. */
  readonly maxHeldBytes?: number;
  /** Forwarded to `walkGeometry`, as `walkPaints` takes it. */
  readonly cmapProvider?: CMapProvider;
  /** Forwarded to each read of an image or soft mask, as `LoadedDocument.imageRows` takes it; past it ResourceLimitError `max-row-bytes`. 4,194,304 (4 MiB) by default. */
  readonly maxRowBytes?: number;
  /** Forwarded to each read of an image or soft mask; past it ResourceLimitError `max-filter-output-bytes`. No limit by default. */
  readonly maxFilterOutputBytes?: number;
  /** Forwarded to each read of an image or soft mask; past it ResourceLimitError `max-coefficient-bytes`. 33,554,432 (32 MiB) by default. */
  readonly maxCoefficientBytes?: number;
  /** Forwarded to each read of an image or soft mask; past it ResourceLimitError `max-scans`. 500 by default. */
  readonly maxScans?: number;
  /** Forwarded to each read of an image or soft mask: `within-image-row`, the default, refuses a predictor row longer than the image row with ResourceLimitError `predictor-row-bytes`, and `any` reads every row `maxRowBytes` allows. */
  readonly predictorRows?: 'within-image-row' | 'any';
  /** The most bytes the whole call may process, the walk and every read of an image together, through one budget of `createBudget` that nests inside a caller's own; past it ResourceLimitError `max-processed-bytes`. By default each read is bounded by the document's limits alone. */
  readonly maxProcessedBytes?: number;
  /**
   * The most points the items of every placement may hold together, 2,097,152 by default: each control point of each path and clip in the result, each subpath's start included, of each placement's own `clip` and box clip too, four for each raster, and the dash lengths of each stroked paint, counted each time the result holds it and before it is added, or a dash scaled (CWE-770); the points of a text paint's glyphs are checked against what remains before their outlines are mapped, but for one glyph at a time where an uneven matrix makes a stroke depend on them, and those of a text clip's glyphs are counted from before its outline is mapped for as long as its placement keeps it, including a clip whose paints are later refused, so that text past it throws even where its items would be refused as off the canvas. The model holds a point as an array in a segment object, about 118 to 146 bytes of heap on Node, so the default bounds the result's vector heap at about 250 to 300 MiB, where `maxPathPoints` counts the walk's points once however many placements copy them. Past it, IllustratorResourceLimitError `max-item-points`.
   * Neither this nor `maxRasterBytes` bounds the native data `writeIllustratorPdf` writes, which grows with each placement of a raster even when the placements share its samples: about 510 placements of a design with one 300 × 300 image pass `readIllustratorPdf`'s default `maxNativeBytes` of 256 MiB.
   */
  readonly maxItemPoints?: number;
  /** The most bytes of 8-bit planes the call may allocate for its rasters, 268,435,456 (256 MiB) by default: each image's unpacked samples and alpha, an opaque alpha, each orientation it is permuted into and each colour an image mask is painted in, each counted once however many placements share it and before it is allocated, the plane an image or soft mask unpacks into before any of its rows is read (CWE-770). Past it, IllustratorResourceLimitError with reason `max-raster-bytes`. */
  readonly maxRasterBytes?: number;
  /** The most bytes the evaluations of the tint transforms of Separation images, and the decoded data of the function streams they read, may count in the call, 256 MiB by default: each evaluation, at tint 1.0 when a transform is built and at each level an image holds that the transform was not yet evaluated at, counts 64 bytes and the decoded bytes of its stream for the transform's function, and for a stitching function one byte for each of its subfunctions and what the costliest of them counts, the one subfunction an evaluation evaluates (ISO 32000-1:2008, 7.10.4), counted before it runs (CWE-400); and each function stream the call decodes for a transform counts its decoded bytes once, when it is decoded and before the call holds them until it ends, and a calculator program (7.10.5) 36 more for each of them, for the words the call holds it read into, its decode capped at what the allowance left counts for so that a stream past it is refused as its data grows (CWE-770). A sampled transform of 1,000 decoded bytes counts them once and 1,064 bytes an evaluation, at most 256 evaluations, at tint 1.0 and levels 0 to 254, so the default holds about 981 distinct such transforms, and about 867 calculator transforms of 1,000 bytes, which count 37,000 bytes once. Past it, IllustratorResourceLimitError with reason `max-tint-evaluation-bytes`. */
  readonly maxTintEvaluationBytes?: number;
}

/**
 * Why a paint of the page is not converted.
 *
 * - `annotation`: an annotation's appearance, or an annotation without one.
 * - `text-outline-not-embedded`, `text-outline-type1`, `text-outline-cff2`, `text-outline-unsupported-program`, `text-outline-damaged`, `text-outline-cid-unknown`, `text-outline-not-kept`, `text-outline-outline-limit`: text with a glyph whose outline is unavailable, for the reason `PaintGlyphOutline` of `@pdfwright/core` gives, where `renderPage` draws a box in its place; or a paint under the clip of such text in render modes 4 to 7 (ISO 32000-1:2008, 9.3.6).
 * - `text-position-unknown`: text with a glyph whose position is unknown, after a string its font could not split, or a paint under the clip of such text.
 * - `text-transparency`: text, or a paint of a Type 3 glyph procedure, whose own alpha constant, `ca` for a fill and `CA` for a stroke, is below 1: text knockout (9.3.8), true by default, makes a text object one elementary object, while `renderPage` composites each glyph alone and the walk does not read `TK`.
 * - `tiling-pattern`: a paint of a tiling pattern's cell, or under the area such a pattern paints (8.7.3).
 * - `inline-image`: an inline image or image mask (8.9.7), which the walk gives no image XObject for.
 * - `image-data`: an image whose data, or whose soft mask's, the image reader does not decode, JPXDecode, JBIG2Decode or CCITTFaxDecode (7.4), or that is damaged or ends before its last row.
 * - `image-samples`: an image whose samples the model's 8-bit planes cannot hold exactly: 16 bits per component, a Decode array that maps a code off the 256 levels from 0 to 1 or off a whole index (8.9.5.2), an Indexed index past the lookup table (8.6.6.3), or an image mask whose Decode is not [0 1] or [1 0] (8.9.6.2), or whose colour has a process component or a tint that is not a whole number of 255ths, which the raster's 8-bit samples hold.
 * - `image-alpha`: an image with a Mask entry (8.9.6.3, 8.9.6.4), or whose soft mask has a Matte, another size than the image's or another colour space than DeviceGray (11.6.5.3).
 * - `image-transform`: an image the paint's matrix and the placement draw other than upright, turned by a quarter turn or mirrored, with each corner within 0.01 pt of where those draw it, or so small that the native copy's raster matrix, or a side the page writes at the writer's default fractionDigits of 5, rounds to 0.
 * - `image-overprint`: an image or image mask that overprints (8.6.7), which a raster cannot.
 * - `shading`: a shading or a shading pattern (8.7.4).
 * - `transfer-function`: a transfer function applies (10.4).
 * - `soft-mask`: a soft mask applies to the paint or a group it is in (11.6.5).
 * - `colour-unresolved`, `none-colorant`, `default-colour-space`, `optional-content`, `type3-stroke-colour`: renderers disagree on what the paint shows, as `UnknownReason` describes; `type3-stroke-colour` is a paint of a d1 Type 3 glyph procedure in a render mode that strokes, where the stroke colour differs from the fill colour of the text (Table 113).
 * - `blend-mode`: a blend mode other than Normal (11.3.5).
 * - `knockout`: the paint is in a knockout group (11.4.6), or is the fill or the stroke of one operator that paints both, of which the stroke knocks the fill out (11.7.4.4), where their alpha constants differ and the stroke's is below 1 or the stroke overprints, or where the constants are equal and below 1 and the stroke alone overprints. It is also the fill of such an operator whose stroke is refused as another construct, a stroke in a tiling pattern's colour whose cell holds a paint among them, where the stroke's constant is below 1, or the fill's is and the stroke overprints or a paint of its cell may let what lies below show, by its overprint, an alpha below 1, a soft mask or a blend mode, so that no fill is left where the page shows none. A paint of the cell in hidden optional content or in a Pattern space with no pattern chosen does not count, while a stroke that a clip hides, and a paint of the cell that a clip or the cell's BBox hides or whose path is empty, are judged as if they showed.
 * - `geometry-not-finite`: the paint's matrix, a glyph's matrix, or a point of a clip around it, is not finite, or the walk gives no glyphs for text, as for a string whose font cannot be read.
 * - `colour-space`: an image in a colour space other than DeviceCMYK, a four-component ICCBased space with the Range 0 to 1, an Indexed space over one of those, and a Separation of a colorant but All and None whose alternate space is DeviceCMYK or DeviceGray and whose tint transform can be read and gives that space's components, for which `convertToCmyk` is the route for RGB and grey images but not for Lab ones, which it keeps, and an image whose DeviceCMYK space a Default space replaces with an ICCBased space of other than four components, or whose Separation alternate a Default space replaces (8.6.5.6); a colour the model cannot hold: one in DeviceRGB, CalRGB, CalGray or an ICCBased space of other than four components, for which `convertToCmyk` of `@pdfwright/core/print` is the route, one in Lab or DeviceN, which it does not make one the model holds, or a Separation of the colorant All, whose alternate space is not DeviceCMYK or DeviceGray, or whose alternate at tint 1.0 the walk could not evaluate (8.6.6.4), and a four-component ICCBased colour with a component outside 0 to 1, which the space's Range admits (8.6.5.5).
 * - `spot-name`: a Separation, of a paint or an image, whose colorant name `readColorantName` cannot read, or whose text or bytes the writer refuses: an empty name, a name with a C0 control, U+007F or a lone surrogate, or bytes that are more than 127 or hold a NUL (7.3.5; Annex C, Table C.1).
 * - `spot-identity`: a Separation whose colorant has another alternate at tint 1.0 than an earlier converted paint's, or whose name reads as the same text as that of another earlier colorant, which the writer refuses in one document.
 * - `overprint-mode`: a process paint that overprints where the writer's overprint mode 1 would change the plates it leaves (8.6.7): a DeviceCMYK or four-component ICCBased paint under mode 0, or a DeviceGray paint, to which mode 1 does not apply, so that it paints the cyan, magenta and yellow plates at 0 under either mode; or a paint under mode 1 whose four components the page writes as 0, which that mode leaves on no plate and the writer refuses.
 * - `stroke-style`: a stroke, of a path or of text, whose miter limit or dash the writer refuses at its default fractionDigits of 5: a miter limit below 1 or with more than five decimals, a negative dash phase, a positive dash length that rounds to 0 as the placement scales it, or one of these numbers with a whole part of more than 15 digits; or a round-capped stroke of a closed subpath of a single point, the dot of which the model cannot hold (8.5.3.2).
 * - `stroke-transform`: a stroke whose pen, under the paint's matrix and the placement, is an ellipse whose edge lies more than 0.01 pt from that of the circle of its mean width, which it is written as (8.4.3.2); or one whose dashes or miter joins that pen would put elsewhere: a dash end that could lie more than 0.01 pt from where those draw it (8.4.3.6), or a miter join (8.4.3.5) kept by none of three tests: both miters reach at most 0.01 pt past their bevels, both strokes miter and their tips lie within 0.01 pt of each other, or each mitered tip lies within 0.01 pt of the other stroke's outline along the line from the corner through it, where a stroke that bevels has no tip and its bevel bounds its outline.
 * - `stroke-width`: a stroke written wider than the 14400 points the writer writes, or one of a width above 0 that the page rounds to 0 at the writer's default fractionDigits of 5, a line of the device's thinnest width (8.4.3.2).
 * - `off-canvas`: a paint with a control point, or under a clip or the placement's clip or box with one, outside -991 to 8192 points on either axis, the part of the Illustrator canvas the writer accepts on every artboard size.
 * - `nesting-depth`: the groups and clipping groups around the item would nest it deeper than the visible page's 28 graphics state levels (ISO 32000-1:2008, Annex C, Table C.1), as the writer draws it on a layer at opacity 1.
 */
export type RefusedConstruct =
  | 'annotation'
  | `text-outline-${Extract<PaintGlyphOutline, { readonly kind: 'unavailable' }>['reason']}`
  | 'text-position-unknown'
  | 'text-transparency'
  | 'tiling-pattern'
  | 'inline-image'
  | 'image-data'
  | 'image-samples'
  | 'image-alpha'
  | 'image-transform'
  | 'image-overprint'
  | 'shading'
  | 'transfer-function'
  | 'soft-mask'
  | 'colour-unresolved'
  | 'none-colorant'
  | 'default-colour-space'
  | 'optional-content'
  | 'type3-stroke-colour'
  | 'blend-mode'
  | 'knockout'
  | 'geometry-not-finite'
  | 'colour-space'
  | 'spot-name'
  | 'spot-identity'
  | 'overprint-mode'
  | 'stroke-style'
  | 'stroke-transform'
  | 'stroke-width'
  | 'off-canvas'
  | 'nesting-depth';

/**
 * A conversion that keeps a colour's components but changes what defines them or how they meet the plates below; a paint can be counted under several.
 *
 * - `icc-profile-dropped`: a colour, or an image's samples, in a four-component ICCBased space, an Indexed space over one, or DeviceCMYK where a four-component ICCBased DefaultCMYK replaces it (8.6.5.6), written as the process colour of its components without the profile (ISO 32000-1:2008, 8.6.5.5).
 * - `icc-overprint-assumed`: one of those colours that overprints under mode 1 with a component of 0, which the written DeviceCMYK paint leaves on the plates below. The source leaves it too in a reader that converts the profile's space implicitly to its CMYK device, because the profile is the press's (8.6.5.7, 8.6.7), and in any other the source paints every plate and knocks out what lies below.
 * - `blending-space-dropped`: a process colour, or an image's samples in one, that the source composites in a colour space other than DeviceCMYK, a four-component ICCBased one among them, the CS of an isolated transparency group around the paint or of the page's group (11.4.7; 11.6.6, Table 147), so that its plates are converted there, as 100 % black in a DeviceRGB group is to four inks; the items keep its own components, composited in DeviceCMYK. A spot colour is not converted (11.7.3).
 * - `tint-transform-linearized`: a Separation colour written as a spot whose alternate is linear in the tint from no ink to the alternate at tint 1.0, as the writer writes every spot, where a component of the alternate the paint's tint transform gives differs from the tint times that component at tint 1.0 by more than half a unit in the last decimal place `DEFAULT_FRACTION_DIGITS` keeps (8.6.6.4); for a Separation image, where that holds at the tint any code of its samples decodes to (8.9.5.2).
 */
export type Approximation = 'icc-profile-dropped' | 'icc-overprint-assumed' | 'blending-space-dropped' | 'tint-transform-linearized';

/** The items of one placement. */
export interface PlacedItems {
  /** The clipping group of the placement's `clip`, holding the converted items; undefined when nothing it would hold is painted. */
  readonly item: ClipGroup | undefined;
  /** Each construct not converted, with how many paints of the placement it would have drawn, in the order first met. */
  readonly refused: ReadonlyArray<{ readonly construct: RefusedConstruct; readonly count: number }>;
  /** Each approximation made in the items, with how many paints of the placement it was made in, in the order first met. */
  readonly approximated: ReadonlyArray<{ readonly approximation: Approximation; readonly count: number }>;
}

/** The converted placements of a page. */
export interface PageItems {
  /** One entry for each placement, in order. */
  readonly placements: ReadonlyArray<PlacedItems>;
  /** The walk's `complete`: false when some content could not be read. */
  readonly complete: boolean;
  /** The walk's warnings. */
  readonly warnings: ReadonlyArray<InspectWarning>;
}

// What a paint is drawn in, outermost first: a clip node, or a transparency group that composites its paints otherwise than drawing them on their own would.
type Container = PaintClip | PaintTransparencyGroup;

// The clip and the transparency groups that paints share, one object for each pair, whose containers are known once every paint of the groups is read.
interface Surroundings {
  readonly clip: PaintClip | undefined;
  readonly groups: ReadonlyArray<PaintTransparencyGroup>;
}

// The containers around the paints of one clip and one draw of the transparency groups, with the levels they spend.
interface Chain {
  readonly containers: ReadonlyArray<Container>;
  readonly levels: number;
}

// A clip chain resolved: its clips enclose no area, a node of it cannot be written, or it holds `count` nodes, counted up to DEEP.
type ClipOutcome = 'empty' | { readonly construct: RefusedConstruct } | { readonly count: number };

// The fewest clip nodes no placement can write: with the path and the placement's own clipping group, they pass the page's levels.
const DEEP = PAGE_NESTING.levels - PAGE_NESTING.path - PAGE_NESTING.clipGroup + 1;

// What a fill or stroke paints: a path in page space, or the glyphs of text, each its own object (ISO 32000-1:2008, 9.3.6).
type Shape = PaintPath | ReadonlyArray<PaintGlyph>;

interface PageFill {
  readonly kind: 'fill';
  readonly chain: Surroundings;
  readonly shape: Shape;
  readonly paint: Paint;
  readonly approximations: ReadonlyArray<Approximation>;
  readonly overprint: boolean;
  readonly alpha: number;
}

interface PageStroke {
  readonly kind: 'stroke';
  readonly chain: Surroundings;
  readonly shape: Shape;
  readonly paint: Paint;
  readonly approximations: ReadonlyArray<Approximation>;
  readonly overprint: boolean;
  readonly alpha: number;
  readonly line: PaintLine;
  readonly transform: AffineMatrix;
  // Whether it is the stroke of the fill before it, as `B`, `B*`, `b` and `b*` paint, and text in render modes 2 and 6, both at one alpha constant.
  readonly paired: boolean;
}

// The colour of an image mask's paint as the constant samples of a raster: CMYK, or a spot's ink amounts, none at full tint.
type MaskColour =
  | { readonly space: 'cmyk'; readonly samples: Uint8Array }
  | { readonly space: 'spot'; readonly spot: SpotColor; readonly samples: Uint8Array | undefined };

// An image or image mask, drawn by `transform` from the unit square.
interface PageRaster {
  readonly kind: 'image';
  readonly chain: Surroundings;
  readonly image: PageImage;
  readonly mask: MaskColour | undefined;
  readonly approximations: ReadonlyArray<Approximation>;
  readonly alpha: number;
  readonly transform: AffineMatrix;
}

// The first paint the page refuses under a construct, standing in the paint order for every paint it refuses under that construct.
interface PageRefusal {
  readonly kind: 'refused';
  readonly construct: RefusedConstruct;
}

type PageDraw = PageFill | PageStroke | PageRaster | PageRefusal;

// A paint under DEEP clip nodes or more, which every placement refuses, so that the page holds it once with its other refusals.
const DEEP_REFUSAL: PageRefusal = { kind: 'refused', construct: 'nesting-depth' };
const KNOCKOUT: PageRefusal = { kind: 'refused', construct: 'knockout' };
const SPOT_IDENTITY: PageRefusal = { kind: 'refused', construct: 'spot-identity' };

// An image's samples are what the converter reads, so the walk's not reading them refuses nothing.
const UNKNOWN_CONSTRUCT = {
  shading: 'shading',
  'colour-unresolved': 'colour-unresolved',
  'none-colorant': 'none-colorant',
  'no-appearance': 'annotation',
  'default-colour-space': 'default-colour-space',
  'optional-content': 'optional-content',
  'blend-mode': 'blend-mode',
  'transfer-function': 'transfer-function',
  'geometry-not-finite': 'geometry-not-finite',
  'type3-stroke-colour': 'type3-stroke-colour',
} as const satisfies Record<Exclude<UnknownReason, 'image-samples'>, RefusedConstruct>;

// The cap, join, miter limit and dash of a stroke drawn under `matrix` as the model holds them, each only where it differs from the model's default; an empty dash array is a solid line whatever its phase (ISO 32000-1:2008, 8.4.3.6).
const strokeStyle = (line: PaintLine, matrix: AffineMatrix): Pick<Stroke, 'cap' | 'join' | 'miterLimit' | 'dash'> => ({
  ...(line.cap === 'butt' ? null : { cap: line.cap === 'projecting-square' ? 'projecting' : line.cap }),
  ...(line.join === 'miter' ? null : { join: line.join }),
  ...(line.miterLimit === 10 ? null : { miterLimit: line.miterLimit }),
  ...(line.dash.length === 0 ? null : { dash: scaledDash({ array: line.dash, phase: line.dashPhase }, matrix) }),
});

const processCmyk = ({ space, components }: PaintColour): Cmyk | undefined => deviceCmyk(space.family, components);

// The 8-bit sample of a component from 0 to 1, or undefined where it lies further than the tolerance from one of the 256 levels a raster holds.
const sampleOf = (component: number): number | undefined => {
  const level = Math.round(component * 255);
  return Math.abs(component - level / 255) <= TINT_TOLERANCE ? level : undefined;
};

// The paints a page colour converts to: the converter refuses a Separation of All, which registration would paint, as an unsupported colour space.
type ConvertedPaint = Extract<Paint, { readonly kind: 'process' | 'spot' }>;

// A paint's colour as the model holds it, with the approximations made, or the construct that refuses it.
type Converted = { readonly paint: ConvertedPaint; readonly approximations: ReadonlyArray<Approximation> } | { readonly construct: RefusedConstruct };

const convertColour = (paint: GeometryPaint & { readonly mark: 'colour' }): Converted => {
  const { colour, overprint, overprintMode } = paint;
  const { space } = colour;
  const icc = space.family === 'ICCBased' && space.components === 4;
  const process = icc ? [...colour.components] : processCmyk(colour);
  // An ICCBased space's Range can admit components outside 0 to 1 (ISO 32000-1:2008, 8.6.5.5, Table 66), which no process colour holds.
  if (process?.some(component => component < 0 || component > 1)) {
    return { construct: 'colour-space' };
  }
  if (process !== undefined) {
    // ISO 32000-1:2008, 8.6.7 applies overprint mode 1 to DeviceCMYK and, through 8.6.5.7, to a CIE-based space converted to it, not to DeviceGray.
    if (overprint && (space.family === 'DeviceGray' || overprintMode === 0)) {
      return { construct: 'overprint-mode' };
    }
    // The writer refuses a paint that mode 1 leaves on no plate, its components those the page writes as 0.
    if (overprint && process.every(component => component === 0 || vanishesOnPage(component))) {
      return { construct: 'overprint-mode' };
    }
    const [c = 0, m = 0, y = 0, k = 0] = process;
    // ISO 32000-1:2008, 8.6.5.7 and 8.6.7: overprint mode 1 leaves the plate of a component of 0 where the ICCBased space is converted implicitly to the device's CMYK, which the reader decides, and always where the paint is in DeviceCMYK.
    const doubted = icc && overprint && process.includes(0);
    return {
      paint: { kind: 'process', cmyk: [c, m, y, k] },
      approximations: [...(icc ? (['icc-profile-dropped'] as const) : []), ...(doubted ? (['icc-overprint-assumed'] as const) : [])],
    };
  }
  if (space.family !== 'Separation') {
    return { construct: 'colour-space' };
  }
  // The walk gives no alternate at tint 1.0 for the colorants All and None, which 8.6.6.4 gives special meanings.
  const full = paint.fullTintAlternate === undefined ? undefined : processCmyk(paint.fullTintAlternate);
  const painted = colour.alternate === undefined ? undefined : processCmyk(colour.alternate);
  if (full === undefined || painted === undefined) {
    return { construct: 'colour-space' };
  }
  const spot = spotColour(space.colorantBytes, full);
  if (spot === undefined) {
    return { construct: 'spot-name' };
  }
  const [tint = 1] = colour.components;
  // ISO 32000-1:2008, 8.6.6.4: the writer's tint transform gives tint × the alternate at 1.0, compared in the process colour the model holds.
  return { paint: { kind: 'spot', spot, tint }, approximations: linearTint(painted, full, tint) ? [] : ['tint-transform-linearized'] };
};

// The fill and stroke of text in render modes 2 and 6 share their glyphs.
const sameShape = (first: Shape, second: Shape): boolean =>
  first === second ||
  ('segments' in first &&
    'segments' in second &&
    first.segments === second.segments &&
    first.points.length === second.points.length &&
    first.points.every((value, at) => value === second.points[at]));

// The shape a path or text paint paints, where the walk gives one.
const shapeOf = (paint: GeometryPaint): Shape | undefined => (paint.operation === 'text-fill' || paint.operation === 'text-stroke' ? paint.glyphs : paint.path);

// Whether the fill `fill`, kept without the stroke its operator paints, would show where the page does not show it: `paint` is that stroke, which no item holds, or a paint of the tiling cell it is drawn with. ISO 32000-1:2008, 11.7.4.4: the two composite as one object, in which the stroke knocks the fill out wherever it has shape, also where an alpha constant of 0 leaves it no mark. That cannot be told from an opaque stroke over the fill, which lets nothing show through it. At alpha constants of 1 the stroke composites over the fill as over any paint below it, as Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 draw it.
const altersFill = (document: LoadedDocument, paint: GeometryPaint, fill: PageFill): boolean => {
  // The paints of a cell a layer hides, or in no pattern, have no shape. Whether a clip or the cell's BBox hides any other is not worked out, so it is judged as if it showed.
  if (paint.mark === 'none' && paint.noMarkBecause !== 'alpha') {
    return false;
  }
  const stroke = paint.cells[0] ?? paint;
  return stroke.alphaConstant < 1 || (fill.alpha < 1 && showsThrough(document, paint, fill.chain.groups.length));
};

// Whether what lies below a paint, drawn in tiling cells and in transparency groups past the first `groups`, may show where it paints: it, a cell or a group is at an alpha below 1, it is under a soft mask, its own or its image's, or blended, or it or a cell overprints. A cell is judged paint by paint, not by what its paints cover together.
const showsThrough = (document: LoadedDocument, paint: GeometryPaint, groups: number): boolean =>
  [paint, ...paint.cells].some(({ alphaConstant, overprint }) => alphaConstant < 1 || overprint) ||
  paint.transparencyGroups.slice(groups).some(({ alpha }) => alpha < 1) ||
  paint.blendMode !== 'Normal' ||
  paint.softMasked ||
  (paint.image !== undefined && hasSoftMask(document, paint.image));

// Whether the shape has a line or curve, without which neither a fill nor a stroke of it paints anything here: a stroke's dot of a closed single point under round caps is refused before this is asked (ISO 32000-1:2008, 8.5.3.1 and 8.5.3.2).
const shapeHasSegment = (shape: Shape): boolean => ('segments' in shape ? hasSegment(shape) : glyphsHaveSegment(shape));

// The geometries a fill or stroke of the shape gives under `matrix`, one for a path and one for each glyph with a contour, empty where it paints nothing.
const geometriesOf = (draw: PageFill | PageStroke, matrix: AffineMatrix): ReadonlyArray<PathGeometry> => {
  const { shape } = draw;
  if (!('segments' in shape)) {
    return glyphGeometries(shape, matrix);
  }
  const geometry = draw.kind === 'stroke' ? strokeGeometryOf(shape, matrix) : areaOf(shape, matrix);
  return geometry === undefined ? [] : [geometry];
};

// Whether every geometry the stroke draws under `matrix` keeps its miter joins and dashes when stroked by `pen` as by one scale; nothing is mapped where that does not depend on it, and the glyphs of text one at a time, so that a refused paint holds none.
const keepsShape = ({ shape, line }: PageStroke, matrix: AffineMatrix, pen: AffineMatrix): boolean => {
  if (!dependsOnPath(line, pen)) {
    return true;
  }
  if ('segments' in shape) {
    const geometry = strokeGeometryOf(shape, matrix);
    return geometry === undefined || keepsStroke(geometry, line, pen);
  }
  return shape.every(glyph => glyphGeometries([glyph], matrix).every(geometry => keepsStroke(geometry, line, pen)));
};

// The pen a stroke is written with: its matrix, from user space to model coordinates, and the one width it draws.
interface Pen {
  readonly matrix: AffineMatrix;
  readonly width: number;
}

// The pen of the stroke under `matrix`, the page's space to model coordinates, or why it is not written: the pen is an ellipse whose edge moves by more than 0.01 pt between its axes (ISO 32000-1:2008, 8.4.3.2), the writer refuses its width, miter limit or dash, it moves a dash end by as much, or one of its miter joins (8.4.3.5) passes none of the three tests of `keepsStroke`. What takes constant time is judged first, and a dash by its range, so that a long dash costs a refused stroke nothing.
const penUnder = (stroke: PageStroke, matrix: AffineMatrix): Pen | 'stroke-transform' | 'stroke-width' | 'stroke-style' => {
  const { line, transform } = stroke;
  // ISO 32000-1:2008, 8.4.3.2: the pen of text too is in user space, which the paint's matrix maps to the page, not in text space.
  const pen = compose(transform, matrix);
  const width = penWidth(line.width, pen);
  if (width === undefined) {
    return 'stroke-transform';
  }
  if (exceedsStrokeWidthLimit(width) || vanishesOnPage(width)) {
    return 'stroke-width';
  }
  const { miterLimit, dash, dashPhase: phase } = line;
  if (strokeStyleProblem(dash.length === 0 ? { miterLimit } : { miterLimit, dash: scaledDash({ array: dashRange(dash), phase }, pen) }) !== undefined) {
    return 'stroke-style';
  }
  return keepsShape(stroke, matrix, pen) ? { matrix: pen, width } : 'stroke-transform';
};

const strokeOf = ({ line, paint, overprint }: PageStroke, { matrix, width }: Pen): Stroke => ({
  paint,
  width,
  ...(overprint ? { overprint } : null),
  ...strokeStyle(line, matrix),
});

// A spot a paint was the first to give, by the keys of its colorant and its name.
interface AddedSpot {
  readonly key: string;
  readonly name: string;
}

// A fill as the page reader keeps it, with the paint that gave it and the spot it added.
interface ReadFill {
  readonly paint: GeometryPaint;
  readonly draw: PageFill;
  readonly added: AddedSpot | undefined;
}

// Reads the page's paints one at a time as fills, strokes and refusals that no placement changes, in paint order. Each clip node and each pair of a clip and a draw of the transparency groups is resolved once, since the walk shares them between paints; a paint that shows nothing is dropped and a refusal kept once per construct with its count, so what is held grows only with what the placements will hold.
class PageReader {
  readonly draws: Array<PageDraw> = [];
  private readonly document: LoadedDocument;
  private readonly reads: ImageReads;
  private readonly blending: BlendingSpaces;
  // The page's space to model coordinates under each placement.
  private readonly matrices: ReadonlyArray<AffineMatrix>;
  // Each image XObject read, by its object number and generation, and the samples of each colour an image mask is painted in.
  private readonly images = new Map<string, PageImage | ImageRefusal>();
  private readonly maskColours = new WeakMap<PageImage, Map<string, Uint8Array>>();
  readonly refusals = new Map<RefusedConstruct, number>();
  // The fill read last, unless its operator's stroke refused it.
  private filled: ReadFill | undefined;
  private readonly clips = new WeakMap<PaintClip, ClipOutcome>();
  private readonly surroundings = new WeakMap<PaintClip, WeakMap<ReadonlyArray<PaintTransparencyGroup>, Surroundings>>();
  private readonly unclipped = new WeakMap<ReadonlyArray<PaintTransparencyGroup>, Surroundings>();
  // The isolated groups some paint overprints in, known once the page is read, and the containers of each of the surroundings, from then on.
  private overprinted: ReadonlySet<PaintTransparencyGroup> | undefined;
  private readonly chains = new WeakMap<Surroundings, Chain>();
  // The spot of each colorant converted so far, by its bytes, and the bytes of each spot name, which the writer holds to one each.
  private readonly spots = new Map<string, SpotColor>();
  private readonly spotNames = new Map<string, string>();
  // The spot the paint being read added to them, undefined where it added none.
  private added: AddedSpot | undefined;

  constructor(document: LoadedDocument, pageIndex: number, reads: ImageReads, matrices: ReadonlyArray<AffineMatrix>) {
    this.matrices = matrices;
    this.document = document;
    this.reads = reads;
    this.blending = new BlendingSpaces(document, pageIndex);
  }

  read(paint: GeometryPaint): void {
    this.added = undefined;
    const draw = this.draw(paint, this.fillBefore(paint));
    const { filled } = this;
    // The stroke of the fill's operator shares its shape, and in a tiling pattern's colour is given as the paints of its cell, which name the fill.
    if (
      filled !== undefined &&
      draw?.kind !== 'stroke' &&
      (shapeOf(paint) === filled.draw.shape || paint.cells[0]?.fill === filled.paint.sequence) &&
      altersFill(this.document, paint, filled.draw)
    ) {
      this.retract(filled);
    }
    if (draw?.kind === 'fill') {
      this.filled = { paint, draw, added: this.added };
    }
    if (draw !== undefined) {
      this.keep(draw);
    }
  }

  // The fill read just before a paint under the same clip and transparency groups.
  private fillBefore({ sequence, clip, transparencyGroups }: GeometryPaint): PageFill | undefined {
    const { filled } = this;
    return filled !== undefined &&
      filled.paint.sequence + 1 === sequence &&
      filled.paint.clip === clip &&
      filled.paint.transparencyGroups === transparencyGroups
      ? filled.draw
      : undefined;
  }

  // Refuses the fill read last for the stroke its operator paints, in its place before what was refused of that stroke. It is written nowhere, so a colorant it alone gave is not held against later ones.
  private retract({ draw, added }: ReadFill): void {
    this.filled = undefined;
    const [, ...after] = this.draws.splice(this.draws.lastIndexOf(draw));
    if (added !== undefined) {
      this.spots.delete(added.key);
      this.spotNames.delete(added.name);
    }
    this.keep(KNOCKOUT);
    this.draws.push(...after);
  }

  // Keeps a draw, or counts a refusal and keeps it once for its construct.
  private keep(draw: PageDraw): void {
    if (draw.kind === 'refused') {
      const count = this.refusals.get(draw.construct);
      this.refusals.set(draw.construct, (count ?? 0) + 1);
      if (count !== undefined) {
        return;
      }
    }
    this.draws.push(draw);
  }

  // What a paint gives, `fill` being the fill read just before it.
  private draw(paint: GeometryPaint, fill: PageFill | undefined): PageDraw | undefined {
    // The walk's judgement first: optional content, a soft mask's group, an alpha of 0 or an empty pattern leaves no mark, while the clips around the paint still apply (ISO 32000-1:2008, 8.11.3.1).
    if (paint.mark === 'none') {
      return undefined;
    }
    // The walk judges the product of the alpha constants, while each composites on its own (ISO 32000-1:2008, 11.6.4.4), clamped to [0, 1]: Table 58 gives them no range, and renderers paint nothing at or below 0. A product above 0 with an alpha at or below 0 has a group among them at or below 0.
    if (paint.transparencyGroups.some(group => group.alpha <= 0)) {
      return undefined;
    }
    const alpha = Math.min(1, paint.alphaConstant);
    const sources = new Set(paint.sources.map(source => source.kind));
    if (paint.operation === 'annotation' || sources.has('annotation')) {
      return { kind: 'refused', construct: 'annotation' };
    }
    const text = paint.operation === 'text-fill' || paint.operation === 'text-stroke';
    // ISO 32000-1:2008, 9.3.8: under text knockout, true by default, a text object is one elementary object, which a group of each glyph's alpha would not composite as.
    if ((text || sources.has('type3-glyph')) && paint.alphaConstant < 1) {
      return { kind: 'refused', construct: 'text-transparency' };
    }
    // A text paint the walk could not resolve, as a Type 3 glyph whose procedure cannot be read, has no glyphs and is refused below for the walk's reason.
    const glyphs = text && paint.mark !== 'unknown' ? glyphRefusal(paint.glyphs) : undefined;
    if (glyphs !== undefined) {
      return { kind: 'refused', construct: glyphs };
    }
    if (sources.has('tiling-pattern')) {
      return { kind: 'refused', construct: 'tiling-pattern' };
    }
    if (paint.operation === 'shading') {
      return { kind: 'refused', construct: 'shading' };
    }
    if (paint.transfer) {
      return { kind: 'refused', construct: 'transfer-function' };
    }
    if (paint.softMasked) {
      return { kind: 'refused', construct: 'soft-mask' };
    }
    if (paint.mark === 'unknown' && paint.unknownBecause !== 'image-samples') {
      return { kind: 'refused', construct: UNKNOWN_CONSTRUCT[paint.unknownBecause] };
    }
    if (paint.operation === 'image' || paint.operation === 'image-mask') {
      return this.raster(paint);
    }
    // An unknown mark here is that of an image, which no other operation has.
    if (paint.mark !== 'colour') {
      return undefined;
    }
    // A fill or stroke whose operator has no current path paints nothing (8.5.3); a path not finite in page space is reported by the walk's warnings.
    const { transform } = paint;
    const shape = text ? paint.glyphs : paint.path;
    if (shape === undefined || transform === undefined) {
      return undefined;
    }
    if (paint.blendMode !== 'Normal') {
      return { kind: 'refused', construct: 'blend-mode' };
    }
    if (paint.transparencyGroups.some(group => group.knockout)) {
      return KNOCKOUT;
    }
    const chain = this.chain(paint.clip, paint.transparencyGroups);
    if (chain === 'empty') {
      return undefined;
    }
    if (chain !== 'deep' && 'construct' in chain) {
      return { kind: 'refused', construct: chain.construct };
    }
    const converted = convertColour(paint);
    if ('construct' in converted) {
      return { kind: 'refused', construct: converted.construct };
    }
    const { paint: colour } = converted;
    const approximations = this.blended(colour.kind, converted.approximations, paint);
    if (paint.operation === 'fill' || paint.operation === 'text-fill') {
      // A path without a segment, or glyphs without a contour, fill nothing (8.5.3.1), under any placement, so their colorant is not checked against the others.
      if (!shapeHasSegment(shape)) {
        return undefined;
      }
      if (chain === 'deep') {
        return DEEP_REFUSAL;
      }
      return this.identified(colour) ? { kind: 'fill', chain, shape, paint: colour, approximations, overprint: paint.overprint, alpha } : SPOT_IDENTITY;
    }
    const { line } = paint;
    if (line === undefined) {
      return undefined;
    }
    // ISO 32000-1:2008, 8.5.3.2: S paints a closed subpath of a single point as a dot under round caps alone, and the model has no subpath without a segment.
    if (line.cap === 'round' && 'segments' in shape && shape.segments.includes('mh')) {
      return { kind: 'refused', construct: 'stroke-style' };
    }
    if (!shapeHasSegment(shape)) {
      return undefined;
    }
    if (chain === 'deep') {
      return DEEP_REFUSAL;
    }
    // The fill and the stroke of one operator share their shape, and those of two operators do not.
    const oneOperator = fill?.shape === shape;
    // ISO 32000-1:2008, 11.7.4.4: one operator that fills and strokes composites them as a group in which the stroke knocks the fill out. At equal alpha constants that is both in a group of that alpha, unless the constant is below 1 and the stroke alone overprints: in that group the stroke would leave the fill's plates, where Ghostscript knocks them out. An opaque stroke that does not overprint hides the fill below it either way. No item gives the others.
    if (fill !== undefined && oneOperator && (fill.alpha === alpha ? alpha < 1 && paint.overprint && !fill.overprint : alpha < 1 || paint.overprint)) {
      return KNOCKOUT;
    }
    // At alpha constants of 1, two operators painting one path in turn give what one gives.
    const paired = fill?.alpha === alpha && (oneOperator || (alpha === 1 && sameShape(fill.shape, shape)));
    const stroke: PageStroke = { kind: 'stroke', chain, shape, paint: colour, approximations, overprint: paint.overprint, alpha, line, transform, paired };
    // A stroke whose pen every placement refuses is written nowhere, so its colorant is not checked against the others. One left out as off the canvas or nested too deep still is, as a fill is, since that is known only once its placement is built.
    const written = colour.kind === 'process' || this.matrices.some(matrix => typeof penUnder(stroke, matrix) !== 'string');
    return !written || this.identified(colour) ? stroke : SPOT_IDENTITY;
  }

  // An image or image mask as a raster, read once for every paint that draws it. The walk qualifies no image's mark with its blend mode or transfer function, since it reads no colour, so the image's own are checked here.
  private raster(paint: GeometryPaint): PageDraw | undefined {
    const { transform } = paint;
    if (transform === undefined) {
      return undefined;
    }
    if (paint.image === undefined) {
      return { kind: 'refused', construct: 'inline-image' };
    }
    if (paint.blendMode !== 'Normal') {
      return { kind: 'refused', construct: 'blend-mode' };
    }
    if (paint.transparencyGroups.some(group => group.knockout)) {
      return KNOCKOUT;
    }
    if (paint.overprint) {
      return { kind: 'refused', construct: 'image-overprint' };
    }
    // ISO 32000-1:2008, 11.6.4.4: an image at an alpha constant of 0 or below paints nothing, which the walk leaves to the converter since a renderer may draw it.
    if (paint.alphaConstant <= 0) {
      return undefined;
    }
    const chain = this.chain(paint.clip, paint.transparencyGroups);
    if (chain === 'empty') {
      return undefined;
    }
    // No placement draws an image nested so deep, so it is not read, whatever its own data would refuse it for.
    if (chain === 'deep') {
      return DEEP_REFUSAL;
    }
    if ('construct' in chain) {
      return { kind: 'refused', construct: chain.construct };
    }
    const { objectNumber, generation } = paint.image;
    const key = `${String(objectNumber)} ${String(generation)}`;
    let image = this.images.get(key);
    if (image === undefined) {
      image = readPageImage(this.document, this.reads, paint.image);
      this.images.set(key, image);
    }
    if (typeof image === 'string') {
      return { kind: 'refused', construct: image };
    }
    // ISO 32000-1:2008, 8.6.5.6: a Default space replaces the device space of an image as it does a paint's. Four ICCBased components are held as they are, while a Separation's alternate replaced so is no device space the model holds.
    const substitute = paint.imageSubstitute;
    if (substitute === 'unknown') {
      return { kind: 'refused', construct: 'default-colour-space' };
    }
    const icc = substitute?.family === 'ICCBased' && substitute.components === 4 && image.colour.kind === 'cmyk';
    if (substitute !== undefined && !icc) {
      return { kind: 'refused', construct: 'colour-space' };
    }
    const { approximation } = image;
    const colour = this.colourOf(paint, image, icc ? ['icc-profile-dropped'] : approximation === undefined ? [] : [approximation]);
    if ('construct' in colour) {
      return { kind: 'refused', construct: colour.construct };
    }
    const spot = image.colour.kind === 'spot' ? image.colour.spot : colour.mask?.space === 'spot' ? colour.mask.spot : undefined;
    return spot === undefined || this.identified({ kind: 'spot', spot })
      ? {
          kind: 'image',
          chain,
          image,
          mask: colour.mask,
          approximations: this.blended(spot === undefined ? 'process' : 'spot', colour.approximations, paint),
          alpha: Math.min(1, paint.alphaConstant),
          transform,
        }
      : SPOT_IDENTITY;
  }

  // The approximations made in a colour, with that of a process colour whose transparency groups or page composite it in another space than DeviceCMYK; a spot keeps its own plate there (ISO 32000-1:2008, 11.7.3).
  private blended(kind: 'process' | 'spot', approximations: ReadonlyArray<Approximation>, { transparencyGroups }: GeometryPaint): ReadonlyArray<Approximation> {
    return kind === 'process' && this.blending.convertsIn(transparencyGroups) ? [...approximations, 'blending-space-dropped'] : approximations;
  }

  // The colour of an image mask's paint as constant samples, made once for each mask and colour, with the approximations made in the raster's colour.
  private colourOf(
    paint: GeometryPaint,
    image: PageImage,
    approximations: ReadonlyArray<Approximation>,
  ): { readonly mask: MaskColour | undefined; readonly approximations: ReadonlyArray<Approximation> } | { readonly construct: RefusedConstruct } {
    if (image.colour.kind !== 'mask') {
      return { mask: undefined, approximations };
    }
    if (paint.mark !== 'colour') {
      return { construct: 'colour-unresolved' };
    }
    const converted = convertColour(paint);
    if ('construct' in converted) {
      return converted;
    }
    const { paint: fill } = converted;
    const levels: Array<number> = [];
    for (const component of fill.kind === 'process' ? fill.cmyk : [fill.tint ?? 1]) {
      const level = sampleOf(component);
      if (level === undefined) {
        return { construct: 'image-samples' };
      }
      levels.push(level);
    }
    // A spot at full tint is a raster with no samples, which the writer draws at full tint.
    if (fill.kind === 'spot' && levels[0] === 255) {
      return { mask: { space: 'spot', spot: fill.spot, samples: undefined }, approximations: converted.approximations };
    }
    const samples = this.constantSamples(image, `${fill.kind} ${levels.join(' ')}`, levels);
    return { mask: fill.kind === 'spot' ? { space: 'spot', spot: fill.spot, samples } : { space: 'cmyk', samples }, approximations: converted.approximations };
  }

  // A plane of the image's size repeating `levels`, made once for each image mask and colour.
  private constantSamples(image: PageImage, key: string, levels: ReadonlyArray<number>): Uint8Array {
    let colours = this.maskColours.get(image);
    if (colours === undefined) {
      colours = new Map();
      this.maskColours.set(image, colours);
    }
    let samples = colours.get(key);
    if (samples === undefined) {
      samples = this.reads.allocate(image.width * image.height * levels.length, 'image mask samples');
      for (let at = 0; at < samples.length; at++) {
        samples[at] = levels[at % levels.length] ?? 0;
      }
      colours.set(key, samples);
    }
    return samples;
  }

  // Whether the writer can hold the paint's spot beside those converted so far, which it then holds too: one alternate for each colorant's bytes, and one set of bytes for each name.
  private identified(paint: ConvertedPaint): boolean {
    if (paint.kind === 'process') {
      return true;
    }
    const { spot } = paint;
    const key = spotNameKey(pageColorantBytes(spot));
    const earlier = this.spots.get(key);
    const earlierKey = this.spotNames.get(spot.name);
    if ((earlierKey !== undefined && earlierKey !== key) || (earlier !== undefined && !sameAlternate(earlier.alternate, spot.alternate))) {
      return false;
    }
    if (earlier === undefined) {
      this.spots.set(key, spot);
      this.spotNames.set(spot.name, key);
      this.added = { key, name: spot.name };
    }
    return true;
  }

  // The outcome of a clip chain, resolved from the outermost node not yet resolved inwards and kept for every node on the way: a clip enclosing no area hides everything under it wherever it is, and otherwise the outermost node that cannot be written decides the construct.
  private clip(clip: PaintClip): ClipOutcome {
    const pending: Array<PaintClip> = [];
    let outcome: ClipOutcome = { count: 0 };
    for (let node: PaintClip | undefined = clip; node !== undefined; node = node.parent) {
      const known = this.clips.get(node);
      if (known !== undefined) {
        outcome = known;
        break;
      }
      pending.push(node);
    }
    for (const node of pending.toReversed()) {
      outcome = extend(outcome, node);
      this.clips.set(node, outcome);
    }
    return outcome;
  }

  // A paint's clip chain and transparency groups, or `deep` for a clip chain of DEEP nodes or more.
  private chain(
    clip: PaintClip | undefined,
    groups: ReadonlyArray<PaintTransparencyGroup>,
  ): Surroundings | { readonly construct: RefusedConstruct } | 'empty' | 'deep' {
    const outcome = clip === undefined ? { count: 0 } : this.clip(clip);
    if (outcome === 'empty' || 'construct' in outcome) {
      return outcome;
    }
    if (outcome.count >= DEEP) {
      return 'deep';
    }
    let byGroups = clip === undefined ? this.unclipped : this.surroundings.get(clip);
    if (byGroups === undefined) {
      byGroups = new WeakMap();
      if (clip !== undefined) {
        this.surroundings.set(clip, byGroups);
      }
    }
    const known = byGroups.get(groups);
    if (known !== undefined) {
      return known;
    }
    const surroundings = { clip, groups };
    byGroups.set(groups, surroundings);
    return surroundings;
  }

  // The containers of a draw, once the page is read: its clip nodes, and each transparency group drawn at an alpha below 1, or isolated around a paint that overprints, placed after the node of the clip it is drawn under (ISO 32000-1:2008, 11.6.6).
  containers(surroundings: Surroundings): Chain {
    let chain = this.chains.get(surroundings);
    if (chain === undefined) {
      this.overprinted ??= overprintedGroups(this.draws);
      chain = containersOf(surroundings, this.overprinted);
      this.chains.set(surroundings, chain);
    }
    return chain;
  }
}

// ISO 32000-1:2008, 11.4.5 and 11.7.4.3: an overprinting paint leaves the plates it does not mark as its group's backdrop holds them. The backdrop of an isolated group is empty, so the group knocks out what lies below it on the page, where the paint drawn without the group would leave the page's plates. Only the innermost isolated group around a paint gives it its backdrop.
const overprintedGroups = (draws: ReadonlyArray<PageDraw>): ReadonlySet<PaintTransparencyGroup> => {
  const overprinted = new Set<PaintTransparencyGroup>();
  const read = new Set<ReadonlyArray<PaintTransparencyGroup>>();
  for (const draw of draws) {
    if ((draw.kind === 'fill' || draw.kind === 'stroke') && draw.overprint && !read.has(draw.chain.groups)) {
      read.add(draw.chain.groups);
      const group = draw.chain.groups.findLast(({ isolated }) => isolated);
      if (group !== undefined) {
        overprinted.add(group);
      }
    }
  }
  return overprinted;
};

const extend = (outcome: ClipOutcome, node: PaintClip): ClipOutcome => {
  // A text clip whose glyphs cannot all be read has an area that cannot be known, so it is refused before it can be found empty.
  const glyphs = node.kind === 'glyphs' ? glyphRefusal(node.glyphs) : undefined;
  if (
    outcome === 'empty' ||
    (node.path !== undefined && !hasSegment(node.path)) ||
    (node.kind === 'glyphs' && glyphs === undefined && node.glyphs !== undefined && !glyphsHaveSegment(node.glyphs))
  ) {
    return 'empty';
  }
  if ('construct' in outcome) {
    return outcome;
  }
  if (glyphs !== undefined) {
    return { construct: glyphs };
  }
  if (node.kind === 'glyphs') {
    return { count: Math.min(outcome.count + 1, DEEP) };
  }
  if (node.kind === 'pattern-fill' || node.kind === 'pattern-stroke') {
    return { construct: 'tiling-pattern' };
  }
  if (node.path === undefined) {
    return { construct: 'geometry-not-finite' };
  }
  return { count: Math.min(outcome.count + 1, DEEP) };
};

// The containers of a clip chain fewer than DEEP nodes long and of the transparency groups around a paint, outermost first.
const containersOf = ({ clip, groups }: Surroundings, overprinted: ReadonlySet<PaintTransparencyGroup>): Chain => {
  const nodes: Array<PaintClip> = [];
  for (let node = clip; node !== undefined; node = node.parent) {
    nodes.push(node);
  }
  nodes.reverse();
  const containers: Array<Container> = [];
  let taken = 0;
  let drawn = 0;
  for (const group of groups) {
    if (group.alpha < 1 || overprinted.has(group)) {
      const at = group.clip === undefined ? taken : nodes.indexOf(group.clip, taken) + 1;
      // A group whose clip is not around the paint, as no walk gives it, goes where the last one went.
      const end = at === 0 && group.clip !== undefined ? taken : at;
      containers.push(...nodes.slice(taken, end), group);
      taken = end;
      drawn++;
    }
  }
  containers.push(...nodes.slice(taken));
  return { containers, levels: nodes.length * PAGE_NESTING.clipGroup + drawn * PAGE_NESTING.group };
};

// The canvas window narrows from below as the artboard grows and from above as it shrinks, so the largest artboard gives the lowest coordinate every artboard admits and the smallest the highest; every size up to 1 point gives the same window as 0.
const [CANVAS_LOWEST] = canvasRange(ARTBOARD_SIZE_LIMIT);
const [, CANVAS_HIGHEST] = canvasRange(0);

// Whether every control point of a geometry passes `test`.
const everyPoint = (geometry: PathGeometry, test: (point: Point) => boolean): boolean =>
  geometry.subpaths.every(
    subpath =>
      test(subpath.start) &&
      subpath.segments.every(segment =>
        segment.kind === 'line'
          ? test(segment.to)
          : segment.kind === 'curve'
            ? test(segment.control1) && test(segment.control2) && test(segment.to)
            : test(segment.control) && test(segment.to),
      ),
  );

const onCanvas = (geometry: PathGeometry): boolean =>
  everyPoint(geometry, ([x, y]) => {
    const u = coordinateNumber(x);
    const v = coordinateNumber(y);
    return u >= CANVAS_LOWEST && u <= CANVAS_HIGHEST && v >= CANVAS_LOWEST && v <= CANVAS_HIGHEST;
  });

// Whether a control point of the outline lies outside the box mapped by the placement by more than 0.01 pt: a step of t = 0.01 / (2·σ1) along both axes of the box's space moves a point by at most σ1·t·√2, less than 0.01, so a point within t of the box is taken as inside.
const leavesBox = (clip: PathGeometry, [a, b, c, d, e, f]: AffineMatrix, width: number, height: number): boolean => {
  const determinant = a * d - b * c;
  const { sum, difference } = singularValues([a, b, c, d, e, f]);
  const tolerance = ACCURACY / (sum + difference);
  return !everyPoint(clip, ([x, y]) => {
    const u = coordinateNumber(x) - e;
    const v = coordinateNumber(y) - f;
    const boxX = (d * u - c * v) / determinant;
    const boxY = (a * v - b * u) / determinant;
    return boxX >= -tolerance && boxX <= width + tolerance && boxY >= -tolerance && boxY <= height + tolerance;
  });
};

// The area of a clip node, which a chain holds only with a path or glyphs enclosing some area.
const clipArea = (node: PaintClip, matrix: AffineMatrix): PathGeometry =>
  (node.glyphs !== undefined ? glyphClip(node.glyphs, matrix) : node.path === undefined ? undefined : areaOf(node.path, matrix)) ?? { subpaths: [] };

// The rectangle of a raster's bounds, whose corners the canvas must hold.
const boundsOutline = ({ x, y, width, height }: RasterBounds): PathGeometry => ({
  subpaths: [
    {
      start: [x, y],
      segments: [
        { kind: 'line', to: [coordinateNumber(x) + coordinateNumber(width), y] },
        { kind: 'line', to: [coordinateNumber(x) + coordinateNumber(width), coordinateNumber(y) + coordinateNumber(height)] },
        { kind: 'line', to: [x, coordinateNumber(y) + coordinateNumber(height)] },
      ],
    },
  ],
});

const roundsToZero = (scale: number): boolean => scale < 1 && formatNativeNumber(scale) === '0';

// Where a raster lies, and the raster itself, whose samples are permuted only once it is asked for.
interface PlacedRaster {
  readonly bounds: RasterBounds;
  readonly item: () => RasterItem;
}

// The raster an image draw gives under `matrix`, or `image-transform` where the composed matrix [a b c d e f] does not draw the unit square upright, turned by a quarter turn or mirrored. ISO 32000-1:2008, 8.9.4: the image's first row is drawn at the top of the unit square, along v = 1, and its first column along u = 0. With b and c 0, u runs along x by a and v along y by d; with a and d 0, u runs along y by b and v along x by c, the image's rows becoming the raster's columns. The other terms move the corner (1, 1) furthest, by √(b² + c²) or √(a² + d²), which must be 0.01 pt at most.
const rasterOf = (draw: PageRaster, matrix: AffineMatrix): PlacedRaster | 'image-transform' => {
  const [a, b, c, d, e, f] = compose(draw.transform, matrix);
  const limit = ACCURACY * ACCURACY;
  const upright = b * b + c * c <= limit;
  if (!upright && a * a + d * d > limit) {
    return 'image-transform';
  }
  const [across, down] = upright ? [a, d] : [c, b];
  const { image } = draw;
  const width = upright ? image.width : image.height;
  const height = upright ? image.height : image.width;
  const bounds = { x: e + Math.min(across, 0), y: f + Math.min(down, 0), width: Math.abs(across), height: Math.abs(down) };
  // The writer refuses a raster whose scale the native copy writes as 0, or whose side the page does. A scale of 1 or more cannot round to 0 and may pass the digits the native copy writes, which leaves it to the canvas check.
  if (roundsToZero(bounds.width / width) || roundsToZero(bounds.height / height) || vanishesOnPage(bounds.width) || vanishesOnPage(bounds.height)) {
    return 'image-transform';
  }
  // Upright, the raster's columns run with u, reversed where a < 0, and its rows, top first, against v, reversed where d < 0. Turned, its columns run with v, so against the image's rows where c > 0, and its rows against u where b > 0.
  const turn = upright ? orientation(false, a < 0, d < 0) : orientation(true, c > 0, b > 0);
  const { mask } = draw;
  const item = (): RasterItem => {
    const planes = image.oriented(turn);
    const color: RasterItem['color'] =
      mask?.space === 'cmyk'
        ? mask
        : mask !== undefined
          ? mask.samples === undefined
            ? { space: 'spot', spot: mask.spot }
            : { space: 'spot', spot: mask.spot, samples: mask.samples }
          : image.colour.kind === 'spot'
            ? { space: 'spot', spot: image.colour.spot, samples: planes.samples }
            : { space: 'cmyk', samples: planes.samples };
    return { kind: 'raster', width, height, bounds, color, alpha: planes.alpha };
  };
  return { bounds, item };
};

// What one paint adds to a placement, built in steps so that nothing is mapped, scaled or permuted for a paint that is then refused.
interface Paints {
  readonly outlines: () => ReadonlyArray<PathGeometry>;
  readonly dashLengths: number;
  readonly itemsOf: (outlines: ReadonlyArray<PathGeometry>) => ReadonlyArray<PathItem | RasterItem>;
}

// The items of one placement, built from the page's draws by mapping their coordinates with `matrix`, the page's space to model coordinates, inside a clipping group of the box where `box` is given.
const place = (page: PageReader, placement: PagePlacement, matrix: AffineMatrix, box: PathGeometry | undefined, points: ItemPoints): PlacedItems => {
  const { draws, refusals } = page;
  const refused = new Map<RefusedConstruct, number>();
  const refuse = (construct: RefusedConstruct, count = 1): void => {
    refused.set(construct, (refused.get(construct) ?? 0) + count);
  };
  const approximated = new Map<Approximation, number>();
  const approximate = (...draws: ReadonlyArray<PageFill | PageStroke | PageRaster | undefined>): void => {
    for (const draw of draws) {
      for (const approximation of draw?.approximations ?? []) {
        approximated.set(approximation, (approximated.get(approximation) ?? 0) + 1);
      }
    }
  };
  const root: Array<Item> = [];
  const inner: Array<Item> = box === undefined ? root : [];
  const open: Array<{ readonly container: Container; readonly items: Array<Item> }> = [];
  // The levels the placement's own clip and the box spend.
  const base = PAGE_NESTING.clipGroup * (box === undefined ? 1 : 2);
  // Each clip node's area under the placement, mapped once, whether it lies on the canvas, and the points a text clip's area holds until the result counts them.
  const areas = new Map<PaintClip, { readonly clip: PathGeometry; readonly onCanvas: boolean; held: number }>();
  const areaOfNode = (node: PaintClip): { readonly clip: PathGeometry; readonly onCanvas: boolean; held: number } => {
    let known = areas.get(node);
    if (known === undefined) {
      // A text clip maps an outline again for each glyph, so its points are held before it is mapped, until the result counts its area or the placement ends, whether or not its paints are refused.
      const held = node.glyphs === undefined ? 0 : glyphPoints(node.glyphs);
      points.hold(held);
      const clip = clipArea(node, matrix);
      known = { clip, onCanvas: onCanvas(clip), held };
      areas.set(node, known);
    }
    return known;
  };
  const placedOnCanvas = onCanvas(placement.clip) && (box === undefined || onCanvas(box));
  // Adds the items of one paint, all of `kind`, inside their containers, or gives the construct that keeps the writer from writing one of them there and adds none. Their outlines, a raster's being its rectangle, are built once they are known to nest, and the items from them, with the dash of `dashLengths` lengths their stroke shares, once they are known to be on the canvas and their points are counted.
  const emit = (
    chain: Surroundings,
    kind: 'path' | 'raster',
    { outlines: outlinesOf, dashLengths, itemsOf }: Paints,
    alpha: number,
  ): 'nesting-depth' | 'off-canvas' | undefined => {
    const { containers, levels } = page.containers(chain);
    // A path is drawn inside one q of its own, and a raster inside two, its own and the image operator's.
    if (base + levels + PAGE_NESTING[kind] + (alpha < 1 ? PAGE_NESTING.group : 0) > PAGE_NESTING.levels) {
      return 'nesting-depth';
    }
    const outlines = outlinesOf();
    if (
      !placedOnCanvas ||
      !outlines.every(outline => onCanvas(outline)) ||
      containers.some(container => 'id' in container && !areaOfNode(container).onCanvas)
    ) {
      return 'off-canvas';
    }
    let depth = 0;
    while (depth < open.length && depth < containers.length && open[depth]?.container === containers[depth]) {
      depth++;
    }
    // The points the items add to the result, counted before they are added: their own, a raster's four corners, the dash lengths of the one stroke a paint's items share, those of each clipping group opened for them, and with the placement's first item those of its clip and box.
    for (const outline of outlines) {
      points.countGeometry(outline);
    }
    points.count(dashLengths);
    for (const container of containers.slice(depth)) {
      if ('id' in container) {
        const area = areaOfNode(container);
        points.release(area.held);
        area.held = 0;
        points.countGeometry(area.clip);
      }
    }
    if (root.length === 0) {
      points.countGeometry(placement.clip);
      if (box !== undefined) {
        points.countGeometry(box);
        root.push({ kind: 'clipGroup', clip: box, items: inner });
      }
    }
    open.length = depth;
    for (const container of containers.slice(depth)) {
      const items: Array<Item> = [];
      const parent = open.at(-1)?.items ?? inner;
      parent.push(
        'id' in container
          ? { kind: 'clipGroup', clip: areaOfNode(container).clip, items }
          : { kind: 'group', opacity: Math.min(1, container.alpha), isolated: container.isolated, items },
      );
      open.push({ container, items });
    }
    // ISO 32000-1:2008, 11.4 and 11.6.6: an object at alpha a composites as a group holding it alone at opacity a.
    (open.at(-1)?.items ?? inner).push(...itemsOf(outlines).map((item): Item => (alpha < 1 ? { kind: 'group', opacity: alpha, items: [item] } : item)));
    return undefined;
  };
  for (let at = 0; at < draws.length; at++) {
    const draw = draws[at];
    if (draw === undefined) {
      continue;
    }
    if (draw.kind === 'refused') {
      refuse(draw.construct, refusals.get(draw.construct));
      continue;
    }
    if (draw.kind === 'image') {
      const raster = rasterOf(draw, matrix);
      const outcome =
        typeof raster === 'string'
          ? raster
          : emit(draw.chain, 'raster', { outlines: () => [boundsOutline(raster.bounds)], dashLengths: 0, itemsOf: () => [raster.item()] }, draw.alpha);
      if (outcome === undefined) {
        approximate(draw);
      } else {
        refuse(outcome);
      }
      continue;
    }
    const next = draws[at + 1];
    const pair = draw.kind === 'fill' && next?.kind === 'stroke' && next.paired ? next : undefined;
    if (pair !== undefined) {
      at++;
    }
    // Every draw has a segment, which keeps a geometry under any matrix. A path's geometry, which the walk's limit on one path's points bounds, is built here; a text paint's, which maps an outline again for each glyph showing it, only once its points are checked against what maxItemPoints leaves.
    const shown = 'segments' in draw.shape ? geometriesOf(draw, matrix) : glyphPoints(draw.shape);
    if (shown === 0 || (typeof shown !== 'number' && shown.length === 0)) {
      continue;
    }
    const geometries = (): ReadonlyArray<PathGeometry> => {
      if (typeof shown !== 'number') {
        return shown;
      }
      points.ensure(shown);
      return geometriesOf(draw, matrix);
    };
    if (draw.kind === 'stroke') {
      const pen = penUnder(draw, matrix);
      const outcome =
        typeof pen === 'string'
          ? pen
          : emit(
              draw.chain,
              'path',
              {
                outlines: geometries,
                dashLengths: draw.line.dash.length,
                itemsOf: outlines => {
                  const stroke = strokeOf(draw, pen);
                  return outlines.map(geometry => ({ kind: 'path', geometry, stroke }));
                },
              },
              draw.alpha,
            );
      if (typeof outcome === 'string') {
        refuse(outcome);
      } else {
        approximate(draw);
      }
      continue;
    }
    const fill = draw.overprint ? { paint: draw.paint, overprint: true } : { paint: draw.paint };
    const pen = pair === undefined ? undefined : penUnder(pair, matrix);
    if (typeof pen === 'string') {
      refuse(pen);
      // Below an alpha constant of 1 the stroke knocks out the fill its operator paints under it, so neither is written (ISO 32000-1:2008, 11.7.4.4).
      if (draw.alpha < 1) {
        refuse('knockout');
        continue;
      }
    }
    const stroked = pair === undefined || pen === undefined || typeof pen === 'string' ? undefined : { draw: pair, pen };
    const outcome = emit(
      draw.chain,
      'path',
      {
        outlines: geometries,
        dashLengths: stroked?.draw.line.dash.length ?? 0,
        itemsOf: outlines => {
          if (stroked === undefined) {
            return outlines.map(geometry => ({ kind: 'path', geometry, fill }));
          }
          const stroke = strokeOf(stroked.draw, stroked.pen);
          // A stroke needs the ends of the subpaths it does not close, which make no difference to the fill painted with it (ISO 32000-1:2008, 8.5.3.1); every subpath of a glyph is closed.
          const open = 'segments' in draw.shape ? strokeGeometryOf(draw.shape, matrix) : undefined;
          return outlines.map(geometry => ({ kind: 'path', geometry: open ?? geometry, fill, stroke }));
        },
      },
      draw.alpha,
    );
    if (outcome !== undefined) {
      refuse(outcome, stroked === undefined ? 1 : 2);
    } else {
      approximate(draw, stroked?.draw);
    }
  }
  for (const { held } of areas.values()) {
    points.release(held);
  }
  return {
    item: root.length === 0 ? undefined : { kind: 'clipGroup', clip: placement.clip, items: root },
    refused: Array.from(refused, ([construct, count]) => ({ construct, count })),
    approximated: Array.from(approximated, ([approximation, count]) => ({ approximation, count })),
  };
};

/**
 * Converts the paths, text, clips and images of a zero-based page to Illustrator items, once for each placement, reading the page once with `walkGeometry`.
 * Each placement gives one clipping group of its `clip` holding the page's converted paints, with the page box as a clipping group inside it where the outline leaves the box; clipping paths become nested clipping groups outermost first, a transparency group drawn at an alpha below 1, or isolated around a paint that overprints, a group, and a paint at an alpha constant below 1 a group holding it alone, or a fill and the stroke its operator paints at the same constant in one group (11.7.4.4).
 * Text is converted to outlines, read with `walkGeometry`'s `glyphOutlines: 'read'` from the program `renderPage` draws each glyph from: each glyph with a contour becomes one path, in content order, among the items of the container its paint is in, its outline mapped to the page by the glyph's matrix, every subpath closed, filled by the nonzero winding number rule (ISO 32000-1:2008, 9.2.3) with its quadratic curves kept. Text in render modes 0, 2, 4 and 6 is filled and in modes 1, 2, 5 and 6 stroked (9.3.6, Table 106), modes 2 and 6 giving one path with both for each glyph, under the rules for the colour and the stroke of a path, the pen in user space (8.4.3.2). The clip text in modes 4 to 7 adds becomes a clipping group of every glyph's outline as one path clipped by the nonzero rule, as `renderPage` reads it, written as a compound clip where it has several subpaths. A Type 3 glyph's procedure gives paints of its own (9.6.5), which convert as any other.
 * Colours in DeviceCMYK and four-component ICCBased spaces become process colours of their components, DeviceGray the process colour `0 0 0 1−g` (ISO 32000-1:2008, 10.3.3), and Separation spaces whose alternate is DeviceCMYK or DeviceGray spots named by `readColorantName`, with the colorant's bytes as `nameBytes` where they are not the name in UTF-8, and the alternate at tint 1.0 as the spot's alternate. A colour that keeps its components but changes what defines them is converted and counted in `approximated`; whatever else cannot be written exactly is left out and counted in `refused`, never approximated silently.
 * Each image XObject an image or image mask paint draws is read once with `LoadedDocument.imageRows`, with its soft mask, and unpacked once to 8-bit planes, however many paints and placements draw it: 1, 2, 4 and 8-bit samples through their Decode array (8.9.5.2), Indexed codes through their lookup table (8.6.6.3), and an image mask as the alpha of a raster of its paint's colour (8.9.6.2). It becomes a raster wherever the paint's matrix and the placement draw it upright, turned by a quarter turn or mirrored, with its samples permuted once for each of those eight ways and each placement drawing it one way sharing the same arrays. A DeviceCMYK image gives CMYK samples, a four-component ICCBased image its components, and a Separation image, whose tint transform is read through one `createPdfFunctionReader` for the call, once for each object it is read from or each colour space object it is a direct value in, and evaluated once at each level the samples of the images using it hold, the ink amounts of a spot. Data that is damaged or that the reader does not decode is refused as `image-data`, not thrown.
 * Throws what `walkGeometry` and the reads of an image throw for a limit, ResourceLimitError `max-processed-bytes` past `maxProcessedBytes`, IllustratorResourceLimitError `max-item-points` for points past `maxItemPoints`, `max-raster-bytes` for raster planes past `maxRasterBytes`, `max-tint-evaluation-bytes` for tint transform evaluations and the decoded function streams the call holds for them past `maxTintEvaluationBytes`, what the function reader the images' tint transforms share throws for a limit, ResourceLimitError `function-objects` past 65,536 function objects in the call among them, what `walkGeometry` throws for a page it cannot read, what `fontProvider` throws, ValidationError for a box with no area inside the MediaBox, and InvalidArgumentError, naming the option, before the document is read, for `placements` that is not an array of objects, a placement matrix that is not six finite numbers with a finite determinant other than 0, a clip that is not a path geometry the writer accepts, a `box` or `annotations` that names none of their values, a limit that is not a positive safe integer, a `maxFontBytes` that is not a non-negative safe integer, a `predictorRows` other than `within-image-row` and `any`, a `cmapProvider` without a `cmap` function, or a `fontProvider` that is not a function.
 */
export const convertPageToItems = (document: LoadedDocument, pageIndex: number, options: ConvertPageToItemsOptions): PageItems => {
  const settings = convertSettings(options);
  const { maxProcessedBytes } = settings;
  return maxProcessedBytes === undefined
    ? convert(document, pageIndex, settings)
    : createBudget([document], { maxProcessedBytes }).run(() => convert(document, pageIndex, settings));
};

const convert = (document: LoadedDocument, pageIndex: number, settings: ConvertSettings): PageItems => {
  const { placements, box, walk: walkOptions, rows, maxItemPoints, maxRasterBytes, maxTintEvaluationBytes } = settings;
  const geometry = document.page(pageIndex).geometry(box);
  const matrices = placements.map(({ matrix }) => compose(geometry.matrix, matrix));
  const page = new PageReader(document, pageIndex, new ImageReads(document, { maxRasterBytes, maxTintEvaluationBytes, rows }), matrices);
  const walk = walkGeometry(
    document,
    pageIndex,
    item => {
      if (item.operation !== 'clip') {
        page.read(item);
      }
      return undefined;
    },
    walkOptions,
  );
  const { width, height } = geometry;
  const points = new ItemPoints(maxItemPoints, 'convertPageToItems');
  return {
    placements: placements.map(placement => {
      const [a, b, c, d, e, f] = placement.matrix;
      // The box, [0, 0, width, height] in the placed form's space, mapped by the placement.
      const boxClip: PathGeometry | undefined = leavesBox(placement.clip, placement.matrix, width, height)
        ? {
            subpaths: [
              {
                start: [e, f],
                segments: [
                  { kind: 'line', to: [a * width + e, b * width + f] },
                  { kind: 'line', to: [a * width + c * height + e, b * width + d * height + f] },
                  { kind: 'line', to: [c * height + e, d * height + f] },
                ],
              },
            ],
          }
        : undefined;
      return place(page, placement, compose(geometry.matrix, placement.matrix), boxClip, points);
    }),
    complete: walk.complete,
    warnings: walk.warnings,
  };
};
