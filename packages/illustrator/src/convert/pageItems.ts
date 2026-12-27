import type { AffineMatrix } from '../geometry/transform.ts';
import type { ClipGroup, PathGeometry } from '../model/illustratorDocument.ts';
import type { BoxName, InspectWarning } from '@pdfwright/core';
import type { AnnotationSelection, CMapProvider, FontProvider, PaintGlyphOutline, WalkGeometryOptions } from '@pdfwright/core/inspect';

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
  /** Whose appearances are walked: `printable` by default, so that every annotation a printed sheet would show is listed as refused rather than lost; `none` converts the page content alone, and `view` and `all` walk those `walkGeometry` walks. */
  readonly annotations?: AnnotationSelection;
  /** Forwarded to `walkGeometry`, which counts a form's operations each time it is drawn; past it ResourceLimitError `max-operations`. 10,000,000 by default. */
  readonly maxOperations?: number;
  /** Forwarded to `walkGeometry`; past it ResourceLimitError `max-content-bytes`. 268,435,456 (256 MiB) by default. */
  readonly maxContentBytes?: number;
  /** Forwarded to `walkGeometry`, which counts the glyphs of refused text too; past it ResourceLimitError `max-glyphs`. 1,000,000 by default. */
  readonly maxGlyphs?: number;
  /** Forwarded to `walkGeometry`, which counts the points of the page's paths and clipping paths once however many placements copy them, and those of a glyph's outline each time a glyph is given it; past it ResourceLimitError `max-path-points`. 16,777,216 by default. `walkGeometry`'s fixed limits on the clips it keeps apply too. */
  readonly maxPathPoints?: number;
  /** Forwarded to `walkGeometry`, which reads the outlines of glyphs as `renderPage` reads them: it gives a font program for a font whose own program cannot be drawn, called once per font key and request, as `renderPage`'s `fontProvider`; what it throws propagates unchanged. */
  readonly fontProvider?: FontProvider;
  /** Forwarded to `walkGeometry`: the most bytes the decoded font programs the call holds may count, as `renderPage`'s `maxFontBytes`, 25,165,824 (24 MiB) by default; the glyphs of a program that alone counts more are refused as `text-outline-not-kept`. */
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
  /** The most bytes the evaluations of the tint transforms of Separation images, and of the functions of shadings, and the decoded data of the function streams they read, may count in the call, 256 MiB by default: each evaluation, at tint 1.0 when a transform is built, at each level an image or a shading holds that the transform was not yet evaluated at and at each stop of a shading, and of a shading's functions wherever its colours are read, at most 65,536 places, counts 64 bytes and the decoded bytes of its stream for the transform's function, and for a stitching function one byte for each of its subfunctions and what the costliest of them counts, the one subfunction an evaluation evaluates (ISO 32000-1:2008, 7.10.4), counted before it runs (CWE-400); and each function stream the call decodes for a transform counts its decoded bytes once, when it is decoded and before the call holds them until it ends, and a calculator program (7.10.5) 36 more for each of them, for the words the call holds it read into, its decode capped at what the allowance left counts for so that a stream past it is refused as its data grows (CWE-770). A sampled transform of 1,000 decoded bytes counts them once and 1,064 bytes an evaluation, at most 256 evaluations, at tint 1.0 and levels 0 to 254, so the default holds about 981 distinct such transforms, and about 867 calculator transforms of 1,000 bytes, which count 37,000 bytes once. Past it, IllustratorResourceLimitError with reason `max-tint-evaluation-bytes`. */
  readonly maxTintEvaluationBytes?: number;
}

/**
 * Why a paint of the page is not converted.
 *
 * - `annotation`: an annotation's appearance, or an annotation without one.
 * - `text-outline-not-embedded`, `text-outline-type1`, `text-outline-cff2`, `text-outline-unsupported-program`, `text-outline-damaged`, `text-outline-cid-unknown`, `text-outline-not-kept`, `text-outline-outline-limit`: text with a glyph whose outline is unavailable, for the reason `PaintGlyphOutline` of `@pdfwright/core` gives, where `renderPage` draws a box in its place; or a paint under the clip of such text in render modes 4 to 7 (ISO 32000-1:2008, 9.3.6).
 * - `text-position-unknown`: text with a glyph whose position is unknown, after a string its font could not split, or a paint under the clip of such text.
 * - `text-transparency`: text, or a paint of a Type 3 glyph procedure, whose own alpha constant, `ca` for a fill and `CA` for a stroke, is below 1, or whose own blend mode is not Normal, or a paint of such a procedure in a group drawn in a blend mode other than Normal: text knockout (9.3.8), true by default, makes a text object one elementary object, while `renderPage` composites each glyph alone and the walk does not read `TK`.
 * - `tiling-pattern`: a paint of a tiling pattern's cell, or under the area such a pattern paints (8.7.3).
 * - `inline-image`: an inline image or image mask (8.9.7), which the walk gives no image XObject for.
 * - `image-data`: an image whose data, or whose soft mask's, the image reader does not decode, JPXDecode, JBIG2Decode or CCITTFaxDecode (7.4), or that is damaged or ends before its last row.
 * - `image-samples`: an image whose samples the model's 8-bit planes cannot hold exactly: 16 bits per component, a Decode array that maps a code off the 256 levels from 0 to 1 or off a whole index (8.9.5.2), an Indexed index past the lookup table (8.6.6.3), or an image mask whose Decode is not [0 1] or [1 0] (8.9.6.2), or whose colour has a process component or a tint that is not a whole number of 255ths, which the raster's 8-bit samples hold.
 * - `image-alpha`: an image with a Mask entry (8.9.6.3, 8.9.6.4), or whose soft mask has a Matte, another size than the image's or another colour space than DeviceGray (11.6.5.3).
 * - `image-transform`: an image the paint's matrix and the placement draw other than upright, turned by a quarter turn or mirrored, with each corner within 0.01 pt of where those draw it, or so small that the native copy's raster matrix, or a side the page writes at the writer's default fractionDigits of 5, rounds to 0.
 * - `image-overprint`: an image or image mask that overprints (8.6.7), which the converter does not carry over, though a spot raster could.
 * - `shading`: a shading or a shading pattern (8.7.4) that no gradient of the model holds: one of type 1 or 4 to 7; a radial one (8.7.4.5.4) between circles around two centres or whose circles the matrix makes ellipses, either of which moves what it paints by more than 0.01 pt, or that leaves the inside of its inner circle unpainted; one shorter than 0.01 pt, or so short that rounding its ends to five digits moves a line of one colour by more than that on the area painted; one whose functions cannot be read, give other than one output for each component or take more than 65,536 evaluations or 256 stops; one of a pattern whose Background shows (8.7.4.3, Table 78) or whose ExtGState sets an alpha constant below 1, a blend mode or a soft mask (11.6.7); and one that colours a stroke, an image mask or a paint of a Type 3 glyph procedure, or fills a path without area as the page writes it.
 * - `transfer-function`: a transfer function applies (10.4).
 * - `soft-mask`: a soft mask applies to the paint or a group it is in (11.6.5).
 * - `color-unresolved`, `none-colorant`, `default-color-space`, `optional-content`, `type3-stroke-color`: renderers disagree on what the paint shows, as `UnknownReason` describes; `type3-stroke-color` is a paint of a d1 Type 3 glyph procedure in a render mode that strokes, where the stroke colour differs from the fill colour of the text (Table 113).
 * - `blend-mode`: Darken, Lighten, HardLight or SoftLight (11.3.5), of the paint or of a group it is in, whose native codes are not confirmed.
 * - `knockout`: the paint is in a knockout group (11.4.6), or blends in a mode other than Normal or is at an alpha below 1 and above 0, itself or a group it is in, on a page whose own group is a knockout one, or is the fill or the stroke of one operator that paints both, of which the stroke knocks the fill out (11.7.4.4), where their alpha constants differ and the stroke's is below 1 or the stroke overprints, or where the constants are equal and below 1 and the stroke alone overprints or the fill is a gradient, which takes no stroke, or where their blend mode is not Normal, in which the stroke would mix with the fill. It is also the fill of such an operator whose stroke is refused as another construct, a stroke in a tiling pattern's colour whose cell holds a paint among them, where the stroke's constant is below 1, or the fill's is and the stroke overprints or a paint of its cell may let what lies below show, by its overprint, an alpha below 1, a soft mask or a blend mode, so that no fill is left where the page shows none. A paint of the cell in hidden optional content or in a Pattern space with no pattern chosen does not count, while a stroke that a clip hides, and a paint of the cell that a clip or the cell's BBox hides or whose path is empty, are judged as if they showed.
 * - `geometry-not-finite`: the paint's matrix, a glyph's matrix, or a point of a clip around it, is not finite, or the walk gives no glyphs for text, as for a string whose font cannot be read.
 * - `color-space`: an image in a colour space other than DeviceCMYK, a four-component ICCBased space with the Range 0 to 1, an Indexed space over one of those, and a Separation of a colorant but All and None whose alternate space is DeviceCMYK or DeviceGray and whose tint transform can be read and gives that space's components, for which `convertToCmyk` is the route for RGB and grey images but not for Lab ones, which it keeps, and an image whose DeviceCMYK space a Default space replaces with an ICCBased space of other than four components, or whose Separation alternate a Default space replaces (8.6.5.6); a colour the model cannot hold: one in DeviceRGB, CalRGB, CalGray or an ICCBased space of other than four components, for which `convertToCmyk` of `@pdfwright/core/print` is the route, one in Lab or DeviceN, which it does not make one the model holds, or a Separation of the colorant All, whose alternate space is not DeviceCMYK or DeviceGray, or whose alternate at tint 1.0 the walk could not evaluate (8.6.6.4), and a four-component ICCBased colour with a component outside 0 to 1, which the space's Range admits (8.6.5.5).
 * - `spot-name`: a Separation, of a paint or an image, whose colorant name `readColorantName` cannot read, or whose text or bytes the writer refuses: an empty name, a name with a C0 control, U+007F or a lone surrogate, or bytes that are more than 127 or hold a NUL (7.3.5; Annex C, Table C.1).
 * - `spot-identity`: a Separation whose colorant has another alternate at tint 1.0 than an earlier converted paint's, or whose name reads as the same text as that of another earlier colorant, which the writer refuses in one document.
 * - `overprint-mode`: a shading that overprints, which a gradient cannot; or a process paint that overprints where the writer's overprint mode 1 would change the plates it leaves (8.6.7): a DeviceCMYK or four-component ICCBased paint under mode 0, or a DeviceGray paint, to which mode 1 does not apply, so that it paints the cyan, magenta and yellow plates at 0 under either mode; or a paint under mode 1 whose four components the page writes as 0, which that mode leaves on no plate and the writer refuses.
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
  | 'color-unresolved'
  | 'none-colorant'
  | 'default-color-space'
  | 'optional-content'
  | 'type3-stroke-color'
  | 'blend-mode'
  | 'knockout'
  | 'geometry-not-finite'
  | 'color-space'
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
 * - `blending-space-dropped`: a process colour, or an image's samples in one, that the source composites in a colour space other than DeviceCMYK, a four-component ICCBased one among them, the CS of an isolated transparency group around the paint or of the page's group (11.4.7; 11.6.6, Table 147), so that its plates are converted there, as 100 % black in a DeviceRGB group is to four inks; the items keep its own components, composited in DeviceCMYK, where a blend mode other than Normal also mixes them otherwise. A spot colour is not converted (11.7.3).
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
