import type { AffineMatrix } from '../geometry/transform.ts';
import type { ClipGroup, Item, PathGeometry, PathItem, RasterItem } from '../model/illustratorDocument.ts';
import type { Container, Surroundings } from './clipChains.ts';
import type { ConvertSettings } from './convertOptions.ts';
import type { PageFill, PageRaster, PageStroke } from './pageDraws.ts';
import type { BoxName, InspectWarning, LoadedDocument } from '@pdfwright/core';
import type { AnnotationSelection, CMapProvider, FontProvider, PaintClip, PaintGlyphOutline, WalkGeometryOptions } from '@pdfwright/core/inspect';

import { createBudget } from '@pdfwright/core';
import { walkGeometry } from '@pdfwright/core/inspect';

import { requireLoaded, requirePageIndex } from '../error/optionChecks.ts';
import { ItemPoints } from '../geometry/itemPoints.ts';
import { areaOf, strokeGeometryOf } from '../geometry/pathGeometry.ts';
import { compose } from '../geometry/transform.ts';
import { PAGE_NESTING } from '../page/drawPage.ts';

import { convertSettings } from './convertOptions.ts';
import { glyphClip, glyphPoints } from './convertText.ts';
import { leavesBox, onCanvas } from './outlineBounds.ts';
import { geometriesOf } from './pageDraws.ts';
import { ImageReads } from './pageImages.ts';
import { PageReader } from './pageReader.ts';
import { boundsOutline, rasterOf } from './placedRaster.ts';
import { penUnder, strokeOf } from './strokePen.ts';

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
 * - `color-unresolved`, `none-colorant`, `default-color-space`, `optional-content`, `type3-stroke-color`: renderers disagree on what the paint shows, as `UnknownReason` describes; `type3-stroke-color` is a paint of a d1 Type 3 glyph procedure in a render mode that strokes, where the stroke colour differs from the fill colour of the text (Table 113).
 * - `blend-mode`: a blend mode other than Normal (11.3.5).
 * - `knockout`: the paint is in a knockout group (11.4.6), or is the fill or the stroke of one operator that paints both, of which the stroke knocks the fill out (11.7.4.4), where their alpha constants differ and the stroke's is below 1 or the stroke overprints, or where the constants are equal and below 1 and the stroke alone overprints. It is also the fill of such an operator whose stroke is refused as another construct, where the stroke's constant is below 1 or it overprints over a fill whose constant is, so that no fill is left where the page shows none.
 * - `geometry-not-finite`: the paint's matrix, a glyph's matrix, or a point of a clip around it, is not finite, or the walk gives no glyphs for text, as for a string whose font cannot be read.
 * - `color-space`: an image in a colour space other than DeviceCMYK, a four-component ICCBased space with the Range 0 to 1, an Indexed space over one of those, and a Separation of a colorant but All and None whose alternate space is DeviceCMYK or DeviceGray and whose tint transform can be read and gives that space's components, for which `convertToCmyk` is the route for RGB and grey images but not for Lab ones, which it keeps, and an image whose DeviceCMYK space a Default space replaces with an ICCBased space of other than four components, or whose Separation alternate a Default space replaces (8.6.5.6); a colour the model cannot hold: one in DeviceRGB, CalRGB, CalGray or an ICCBased space of other than four components, for which `convertToCmyk` of `@pdfwright/core/print` is the route, one in Lab or DeviceN, which it does not make one the model holds, or a Separation of the colorant All, whose alternate space is not DeviceCMYK or DeviceGray, or whose alternate at tint 1.0 the walk could not evaluate (8.6.6.4), and a four-component ICCBased colour with a component outside 0 to 1, which the space's Range admits (8.6.5.5).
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

// The area of a clip node, which a chain holds only with a path or glyphs enclosing some area.
const clipArea = (node: PaintClip, matrix: AffineMatrix): PathGeometry =>
  (node.glyphs !== undefined ? glyphClip(node.glyphs, matrix) : node.path === undefined ? undefined : areaOf(node.path, matrix)) ?? { subpaths: [] };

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
  requireLoaded(document, 'convertPageToItems');
  requirePageIndex(document, pageIndex, 'convertPageToItems');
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
