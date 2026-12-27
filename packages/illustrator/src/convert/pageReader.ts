import type { AffineMatrix } from '../geometry/transform.ts';
import type { SpotColor } from '../model/illustratorDocument.ts';
import type { Chain, Surroundings } from './clipChains.ts';
import type { ConvertedPaint } from './colours.ts';
import type { Compositing, PageDraw, PageFill, PageGradient, PageRefusal, PageStroke } from './pageDraws.ts';
import type { ImageReads, ImageRefusal, PageImage } from './pageImages.ts';
import type { Approximation, RefusedConstruct } from './pageItems.ts';
import type { LoadedDocument } from '@pdfwright/core';
import type { GeometryPaint, PaintShading, PaintTransparencyGroup, UnknownReason } from '@pdfwright/core/inspect';

import { sameAlternate } from '../model/spotAlternate.ts';
import { pageColorantBytes, spotNameKey } from '../model/spotName.ts';
import { isCodedBlendMode } from '../syntax/blendModeCodes.ts';

import { BlendingSpaces, pageGroupOf } from './blendingSpaces.ts';
import { ClipChains, containersOf } from './clipChains.ts';
import { convertColour, paintedColour } from './colours.ts';
import { glyphRefusal } from './convertText.ts';
import { MaskColours } from './maskColours.ts';
import { sameShape, shapeHasSegment, shapeOf } from './pageDraws.ts';
import { hasSoftMask, readPageImage, referenceKey } from './pageImages.ts';
import { PageShadings } from './pageShadings.ts';
import { penUnder } from './strokePen.ts';

// A paint under a clip chain that is `deep`, which every placement refuses, so that the page holds it once with its other refusals.
const DEEP_REFUSAL: PageRefusal = { kind: 'refused', construct: 'nesting-depth' };
const KNOCKOUT: PageRefusal = { kind: 'refused', construct: 'knockout' };
const SPOT_IDENTITY: PageRefusal = { kind: 'refused', construct: 'spot-identity' };

// How a paint composites as one object, or the refusal of one that a blend mode without a confirmed native code or a knockout group composites otherwise than the items would. In a page whose own group is a knockout one, what blends or lets the backdrop show mixes with the empty backdrop of the page and not with the paints below it (ISO 32000-1:2008, 11.4.6).
const compositingOf = ({ alphaConstant, ownBlendMode, transparencyGroups }: GeometryPaint, pageKnockout: boolean): Compositing | PageRefusal => {
  if (!isCodedBlendMode(ownBlendMode) || !transparencyGroups.every(group => isCodedBlendMode(group.blendMode))) {
    return { kind: 'refused', construct: 'blend-mode' };
  }
  const mixes = ownBlendMode !== 'Normal' || alphaConstant < 1 || transparencyGroups.some(({ alpha, blendMode }) => blendMode !== 'Normal' || alpha < 1);
  return transparencyGroups.some(group => group.knockout) || (pageKnockout && mixes)
    ? KNOCKOUT
    : { alpha: Math.min(1, alphaConstant), blendMode: ownBlendMode };
};

// An image's samples are what the converter reads, so the walk's not reading them refuses nothing, and a blend mode leaves the colour a paint deposits known.
const UNKNOWN_CONSTRUCT = {
  shading: 'shading',
  'color-unresolved': 'color-unresolved',
  'none-colorant': 'none-colorant',
  'no-appearance': 'annotation',
  'default-color-space': 'default-color-space',
  'optional-content': 'optional-content',
  'transfer-function': 'transfer-function',
  'geometry-not-finite': 'geometry-not-finite',
  'type3-stroke-color': 'type3-stroke-color',
} as const satisfies Record<Exclude<UnknownReason, 'image-samples' | 'blend-mode'>, RefusedConstruct>;

// Whether the fill `fill`, kept without the stroke its operator paints, would show where the page does not show it: `paint` is that stroke, which no item holds, or a paint of the tiling cell it is drawn with. ISO 32000-1:2008, 11.7.4.4: the two composite as one object, in which the stroke knocks the fill out wherever it has shape, also where an alpha constant of 0 leaves it no mark. That cannot be told from an opaque stroke over the fill, which lets nothing show through it. At alpha constants of 1 the stroke composites over the fill as over any paint below it, as Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 draw it. In a blend mode other than Normal, which one operator gives both, the stroke would mix with the fill it knocks out.
const altersFill = (document: LoadedDocument, paint: GeometryPaint, fill: PageFill | PageGradient): boolean => {
  // The paints of a cell a layer hides, or in no pattern, have no shape. Whether a clip or the cell's BBox hides any other is not worked out, so it is judged as if it showed.
  if (paint.mark === 'none' && paint.noMarkBecause !== 'alpha') {
    return false;
  }
  const stroke = paint.cells[0] ?? paint;
  return stroke.alphaConstant < 1 || fill.blendMode !== 'Normal' || (fill.alpha < 1 && showsThrough(document, paint, fill.chain.groups.length));
};

// Whether what lies below a paint, drawn in tiling cells and in transparency groups past the first `groups`, may show where it paints: it, a cell or a group is at an alpha below 1, it is under a soft mask, its own or its image's, or blended, or it or a cell overprints. A cell is judged paint by paint, not by what its paints cover together. The blend mode a cell inside the outermost one is drawn in shows in `blendMode` alone, which may be that of a group around the fill too.
const showsThrough = (document: LoadedDocument, paint: GeometryPaint, groups: number): boolean =>
  [paint, ...paint.cells].some(({ alphaConstant, overprint }) => alphaConstant < 1 || overprint) ||
  paint.transparencyGroups.slice(groups).some(({ alpha, blendMode }) => alpha < 1 || blendMode !== 'Normal') ||
  paint.ownBlendMode !== 'Normal' ||
  (paint.cells.length > 1 && paint.blendMode !== 'Normal') ||
  paint.softMasked ||
  (paint.image !== undefined && hasSoftMask(document, paint.image));

// ISO 32000-1:2008, 11.4.5 and 11.7.4.3: an overprinting paint leaves the plates it does not mark as its group's backdrop holds them. The backdrop of an isolated group is empty, so the group knocks out what lies below it on the page, where the paint drawn without the group would leave the page's plates. A blend mode other than Normal mixes a paint, or a group as a whole, with that same backdrop (11.4.2). Only the innermost isolated group around a paint or a group gives it its backdrop, `page` around all of them where the page's own group is isolated.
const backdropGroups = (draws: ReadonlyArray<PageDraw>, page: PaintTransparencyGroup | undefined): ReadonlySet<PaintTransparencyGroup> => {
  const backdrops = new Set<PaintTransparencyGroup>();
  const keep = (around: ReadonlyArray<PaintTransparencyGroup>): void => {
    const group = around.findLast(({ isolated }) => isolated) ?? page;
    if (group !== undefined) {
      backdrops.add(group);
    }
  };
  const mixed = new Set<ReadonlyArray<PaintTransparencyGroup>>();
  const read = new Set<ReadonlyArray<PaintTransparencyGroup>>();
  for (const draw of draws) {
    if (draw.kind === 'refused') {
      continue;
    }
    const { groups } = draw.chain;
    if ((draw.blendMode !== 'Normal' || (draw.kind !== 'image' && draw.overprint)) && !mixed.has(groups)) {
      mixed.add(groups);
      keep(groups);
    }
    if (!read.has(groups)) {
      read.add(groups);
      for (const [at, { blendMode }] of groups.entries()) {
        if (blendMode !== 'Normal') {
          keep(groups.slice(0, at));
        }
      }
    }
  }
  return backdrops;
};

// A spot a paint was the first to give, by the keys of its colorant and its name.
interface AddedSpot {
  readonly key: string;
  readonly name: string;
}

// A fill as the page reader keeps it, with the paint that gave it and the spot it added.
interface ReadFill {
  readonly paint: GeometryPaint;
  readonly draw: PageFill | PageGradient;
  readonly added: AddedSpot | undefined;
}

/** Reads the page's paints one at a time as fills, strokes and refusals that no placement changes, in paint order. Each clip node and each pair of a clip and a draw of the transparency groups is resolved once, since the walk shares them between paints; a paint that shows nothing is dropped and a refusal kept once per construct with its count, so what is held grows only with what the placements will hold. */
export class PageReader {
  readonly draws: Array<PageDraw> = [];
  private readonly document: LoadedDocument;
  private readonly reads: ImageReads;
  private readonly blending: BlendingSpaces;
  // The page's own group, around every paint.
  private readonly pageGroup: PaintTransparencyGroup;
  // The page's space to model coordinates under each placement.
  private readonly matrices: ReadonlyArray<AffineMatrix>;
  // Each image XObject read, by its object number and generation, and the colours the image masks among them are painted in.
  private readonly images = new Map<string, PageImage | ImageRefusal>();
  private readonly maskColours: MaskColours;
  private readonly shadings: PageShadings;
  readonly refusals: Map<RefusedConstruct, number> = new Map();
  // The fill read last, unless its operator's stroke refused it.
  private filled: ReadFill | undefined;
  private readonly clipChains = new ClipChains();
  // The isolated groups in which something overprints or blends, known once the page is read, and the containers of each of the surroundings, from then on.
  private backdrops: ReadonlySet<PaintTransparencyGroup> | undefined;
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
    this.maskColours = new MaskColours(reads);
    this.shadings = new PageShadings(document, reads);
    this.blending = new BlendingSpaces(document, pageIndex);
    this.pageGroup = pageGroupOf(document, pageIndex);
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
    if (draw?.kind === 'fill' || (draw?.kind === 'gradient' && draw.shape !== undefined)) {
      this.filled = { paint, draw, added: this.added };
    }
    if (draw !== undefined) {
      this.keep(draw);
    }
  }

  // The fill read just before a paint under the same clip and transparency groups.
  private fillBefore({ sequence, clip, transparencyGroups }: GeometryPaint): PageFill | PageGradient | undefined {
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
  private draw(paint: GeometryPaint, fill: PageFill | PageGradient | undefined): PageDraw | undefined {
    // The walk's judgement first: optional content, a soft mask's group, an alpha of 0 or an empty pattern leaves no mark, while the clips around the paint still apply (ISO 32000-1:2008, 8.11.3.1).
    if (paint.mark === 'none') {
      return undefined;
    }
    // The walk judges the product of the alpha constants, while each composites on its own (ISO 32000-1:2008, 11.6.4.4), clamped to [0, 1]: Table 58 gives them no range, and renderers paint nothing at or below 0. A product above 0 with an alpha at or below 0 has a group among them at or below 0.
    if (paint.transparencyGroups.some(group => group.alpha <= 0)) {
      return undefined;
    }
    const sources = new Set(paint.sources.map(source => source.kind));
    if (paint.operation === 'annotation' || sources.has('annotation')) {
      return { kind: 'refused', construct: 'annotation' };
    }
    const text = paint.operation === 'text-fill' || paint.operation === 'text-stroke';
    // ISO 32000-1:2008, 9.3.8: under text knockout, true by default, a text object is one elementary object, which a group of each glyph's alpha or blend mode would not composite as.
    if ((text || sources.has('type3-glyph')) && (paint.alphaConstant < 1 || paint.ownBlendMode !== 'Normal')) {
      return { kind: 'refused', construct: 'text-transparency' };
    }
    // A Type 3 glyph's procedure can draw a group in the blend mode of the text, which the groups do not tell from one around the text, and the walk judges the colours of a d1 glyph only in Normal.
    if (sources.has('type3-glyph') && (paint.blendMode !== 'Normal' || paint.transparencyGroups.some(({ blendMode }) => blendMode !== 'Normal'))) {
      return { kind: 'refused', construct: 'text-transparency' };
    }
    // A text paint the walk could not resolve, as a Type 3 glyph whose procedure cannot be read, has no glyphs and is refused below for the walk's reason.
    const colour = paintedColour(paint);
    const glyphs = text && (colour !== undefined || paint.shading !== undefined) ? glyphRefusal(paint.glyphs) : undefined;
    if (glyphs !== undefined) {
      return { kind: 'refused', construct: glyphs };
    }
    if (sources.has('tiling-pattern')) {
      return { kind: 'refused', construct: 'tiling-pattern' };
    }
    if (paint.transfer) {
      return { kind: 'refused', construct: 'transfer-function' };
    }
    if (paint.softMasked) {
      return { kind: 'refused', construct: 'soft-mask' };
    }
    // The walk resolves no colour of a shading, which the converter reads. A gradient strokes nothing in the model, and the colour of a d1 glyph is that of the text around it.
    if (
      paint.mark === 'unknown' &&
      (paint.unknownBecause === 'shading' || paint.unknownBecause === 'blend-mode') &&
      paint.shading !== undefined &&
      (paint.operation === 'shading' || paint.operation === 'fill' || paint.operation === 'text-fill') &&
      !sources.has('type3-glyph')
    ) {
      return this.gradient(paint, paint.shading);
    }
    if (paint.mark === 'unknown' && paint.unknownBecause !== 'image-samples' && paint.unknownBecause !== 'blend-mode') {
      return { kind: 'refused', construct: UNKNOWN_CONSTRUCT[paint.unknownBecause] };
    }
    if (paint.operation === 'image' || paint.operation === 'image-mask') {
      return this.raster(paint);
    }
    // A colour not resolved here is that of an image, which no other operation has.
    if (colour === undefined) {
      return undefined;
    }
    // A fill or stroke whose operator has no current path paints nothing (8.5.3); a path not finite in page space is reported by the walk's warnings.
    const { transform } = paint;
    const shape = text ? paint.glyphs : paint.path;
    if (shape === undefined || transform === undefined) {
      return undefined;
    }
    const compositing = compositingOf(paint, this.pageGroup.knockout);
    if ('construct' in compositing) {
      return compositing;
    }
    const chain = this.surroundingsOf(paint);
    if (chain === undefined || (chain !== 'deep' && 'construct' in chain)) {
      return chain;
    }
    const converted = convertColour(paint, colour);
    if ('construct' in converted) {
      return { kind: 'refused', construct: converted.construct };
    }
    const { paint: ink } = converted;
    const approximations = this.blended(ink.kind, converted.approximations, paint);
    if (paint.operation === 'fill' || paint.operation === 'text-fill') {
      // A path without a segment, or glyphs without a contour, fill nothing (8.5.3.1), under any placement, so their colorant is not checked against the others.
      if (!shapeHasSegment(shape)) {
        return undefined;
      }
      if (chain === 'deep') {
        return DEEP_REFUSAL;
      }
      return this.identified(ink) ? { kind: 'fill', chain, shape, paint: ink, approximations, overprint: paint.overprint, ...compositing } : SPOT_IDENTITY;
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
    // ISO 32000-1:2008, 11.7.4.4: one operator that fills and strokes composites them as a group in which the stroke knocks the fill out. At equal alpha constants that is both in a group of that alpha, unless the constant is below 1 and the stroke alone overprints: in that group the stroke would leave the fill's plates, where Ghostscript knocks them out. An opaque stroke that does not overprint hides the fill below it either way, but for one in a blend mode other than Normal. No item gives the others.
    const { alpha, blendMode } = compositing;
    const blends = blendMode !== 'Normal';
    if (
      fill !== undefined &&
      oneOperator &&
      (blends || (fill.alpha === alpha ? alpha < 1 && (fill.kind === 'gradient' || (paint.overprint && !fill.overprint)) : alpha < 1 || paint.overprint))
    ) {
      return KNOCKOUT;
    }
    // At alpha constants of 1 in the Normal blend mode, two operators painting one path in turn give what one gives. A path filled with a gradient takes no stroke.
    const paired =
      !blends && fill?.kind === 'fill' && fill.blendMode === 'Normal' && fill.alpha === alpha && (oneOperator || (alpha === 1 && sameShape(fill.shape, shape)));
    const stroke: PageStroke = {
      kind: 'stroke',
      chain,
      shape,
      paint: ink,
      approximations,
      overprint: paint.overprint,
      ...compositing,
      line,
      transform,
      paired,
    };
    // A stroke whose pen every placement refuses is written nowhere, so its colorant is not checked against the others. One left out as off the canvas or nested too deep still is, as a fill is, since that is known only once its placement is built.
    const written = ink.kind === 'process' || this.matrices.some(matrix => typeof penUnder(stroke, matrix) !== 'string');
    return !written || this.identified(ink) ? stroke : SPOT_IDENTITY;
  }

  // What `sh` paints, or a fill in the colour of a shading pattern, as a gradient, its shading read once for every paint that shows it.
  private gradient(paint: GeometryPaint, { transform, ...shown }: PaintShading): PageDraw | undefined {
    const shape = shapeOf(paint);
    // As for a fill: an operator without a path or segment paints nothing, and one whose path is not finite is reported by the walk's warnings.
    if (paint.operation !== 'shading' && (shape === undefined || !shapeHasSegment(shape))) {
      return undefined;
    }
    if (transform === undefined) {
      return { kind: 'refused', construct: 'geometry-not-finite' };
    }
    const compositing = compositingOf(paint, this.pageGroup.knockout);
    if ('construct' in compositing) {
      return compositing;
    }
    // ISO 32000-1:2008, 8.6.7: a shading paints every colorant of its space, so it leaves the plates of the others alone where it overprints, which a gradient cannot.
    if (paint.overprint) {
      return { kind: 'refused', construct: 'overprint-mode' };
    }
    if (paint.alphaConstant <= 0) {
      return undefined;
    }
    const chain = this.surroundingsOf(paint);
    if (chain === 'deep') {
      return DEEP_REFUSAL;
    }
    if (chain === undefined || 'construct' in chain) {
      return chain;
    }
    const shading = this.shadings.read({ transform, ...shown });
    if (typeof shading === 'string') {
      return { kind: 'refused', construct: shading };
    }
    const { spot } = shading;
    return spot === undefined || this.identified({ kind: 'spot', spot })
      ? {
          kind: 'gradient',
          chain,
          shape,
          shading,
          transform,
          approximations: this.blended(spot === undefined ? 'process' : 'spot', shading.approximations, paint),
          overprint: false,
          ...compositing,
        }
      : SPOT_IDENTITY;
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
    const compositing = compositingOf(paint, this.pageGroup.knockout);
    if ('construct' in compositing) {
      return compositing;
    }
    if (paint.overprint) {
      return { kind: 'refused', construct: 'image-overprint' };
    }
    // ISO 32000-1:2008, 11.6.4.4: an image at an alpha constant of 0 or below paints nothing, which the walk leaves to the converter since a renderer may draw it.
    if (paint.alphaConstant <= 0) {
      return undefined;
    }
    const chain = this.surroundingsOf(paint);
    // No placement draws an image nested so deep, so it is not read, whatever its own data would refuse it for.
    if (chain === 'deep') {
      return DEEP_REFUSAL;
    }
    if (chain === undefined || 'construct' in chain) {
      return chain;
    }
    const key = referenceKey(paint.image);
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
      return { kind: 'refused', construct: 'default-color-space' };
    }
    const icc = substitute?.family === 'ICCBased' && substitute.components === 4 && image.colour.kind === 'cmyk';
    if (substitute !== undefined && !icc) {
      return { kind: 'refused', construct: 'color-space' };
    }
    const { approximation } = image;
    const colour = this.maskColours.colourOf(paint, image, icc ? ['icc-profile-dropped'] : approximation === undefined ? [] : [approximation]);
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
          ...compositing,
          transform,
        }
      : SPOT_IDENTITY;
  }

  // The clip chain and transparency groups a paint is drawn in, `deep` where no placement can nest them, the refusal of a clip that cannot be written, or undefined where the clips enclose no area.
  private surroundingsOf({ clip, transparencyGroups }: GeometryPaint): Surroundings | PageRefusal | 'deep' | undefined {
    const chain = this.clipChains.chain(clip, transparencyGroups);
    if (chain === 'empty') {
      return undefined;
    }
    return chain !== 'deep' && 'construct' in chain ? { kind: 'refused', construct: chain.construct } : chain;
  }

  // The approximations made in a colour, with that of a process colour whose transparency groups or page composite it in another space than DeviceCMYK; a spot keeps its own plate there (ISO 32000-1:2008, 11.7.3).
  private blended(kind: 'process' | 'spot', approximations: ReadonlyArray<Approximation>, { transparencyGroups }: GeometryPaint): ReadonlyArray<Approximation> {
    return kind === 'process' && this.blending.convertsIn(transparencyGroups) ? [...approximations, 'blending-space-dropped'] : approximations;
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

  /** The containers of a draw, once the page is read: its clip nodes, and each transparency group drawn at an alpha below 1 or in a blend mode other than Normal, or isolated around what overprints or blends, placed after the node of the clip it is drawn under (ISO 32000-1:2008, 11.6.6). */
  containers(surroundings: Surroundings): Chain {
    let chain = this.chains.get(surroundings);
    if (chain === undefined) {
      const { pageGroup } = this;
      this.backdrops ??= backdropGroups(this.draws, pageGroup.isolated ? pageGroup : undefined);
      chain = containersOf({ clip: surroundings.clip, groups: [pageGroup, ...surroundings.groups] }, this.backdrops);
      this.chains.set(surroundings, chain);
    }
    return chain;
  }
}
