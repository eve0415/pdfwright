import type { ItemPoints } from '../geometry/itemPoints.ts';
import type { AffineMatrix } from '../geometry/transform.ts';
import type { ClipGroup, Group, Item, PathGeometry, PathItem, RasterItem } from '../model/illustratorDocument.ts';
import type { Chain, Container } from './clipChains.ts';
import type { Compositing } from './pageDraws.ts';
import type { PaintClip } from '@pdfwright/core/inspect';

import { areaOf } from '../geometry/pathGeometry.ts';
import { PAGE_NESTING } from '../page/pageNesting.ts';
import { isCodedBlendMode } from '../syntax/blendModeCodes.ts';

import { glyphClip, glyphPoints } from './convertText.ts';
import { onCanvas } from './outlineBounds.ts';

// The area of a clip node, which a chain holds only with a path or glyphs enclosing some area.
const clipArea = (node: PaintClip, matrix: AffineMatrix): PathGeometry =>
  (node.glyphs !== undefined ? glyphClip(node.glyphs, matrix) : node.path === undefined ? undefined : areaOf(node.path, matrix)) ?? { subpaths: [] };

// A group's blend mode as the model holds it, left out where it is Normal, the default.
const blended = (mode: string): Pick<Group, 'blendMode'> | null => (mode !== 'Normal' && isCodedBlendMode(mode) ? { blendMode: mode } : null);

/** What one paint adds to a placement, built in steps so that nothing is mapped, scaled or permuted for a paint that is then refused. */
export interface Paints {
  readonly outlines: () => ReadonlyArray<PathGeometry>;
  readonly dashLengths: number;
  /** The most clipping groups of its own an item is a path in, none by default. */
  readonly clips?: number;
  readonly itemsOf: (outlines: ReadonlyArray<PathGeometry>) => ReadonlyArray<PathItem | RasterItem | ClipGroup>;
}

/** The items of one placement, nested in the groups and clipping groups they are drawn in, inside a clipping group of the box where `box` is given. */
export class PlacedTree {
  // The placement's own clip, and the page's space to model coordinates under it.
  private readonly clip: PathGeometry;
  private readonly matrix: AffineMatrix;
  private readonly box: PathGeometry | undefined;
  private readonly points: ItemPoints;
  private readonly root: Array<Item> = [];
  private readonly inner: Array<Item>;
  private readonly open: Array<{ readonly container: Container; readonly items: Array<Item> }> = [];
  // The levels the placement's own clip and the box spend.
  private readonly base: number;
  // Each clip node's area under the placement, mapped once, whether it lies on the canvas, and the points a text clip's area holds until the result counts them.
  private readonly areas = new Map<PaintClip, { readonly clip: PathGeometry; readonly onCanvas: boolean; held: number }>();
  private readonly placedOnCanvas: boolean;

  constructor(clip: PathGeometry, matrix: AffineMatrix, box: PathGeometry | undefined, points: ItemPoints) {
    this.clip = clip;
    this.matrix = matrix;
    this.box = box;
    this.points = points;
    this.inner = box === undefined ? this.root : [];
    this.base = PAGE_NESTING.clipGroup * (box === undefined ? 1 : 2);
    this.placedOnCanvas = onCanvas(clip) && (box === undefined || onCanvas(box));
  }

  private areaOfNode(node: PaintClip): { readonly clip: PathGeometry; readonly onCanvas: boolean; held: number } {
    let known = this.areas.get(node);
    if (known === undefined) {
      // A text clip maps an outline again for each glyph, so its points are held before it is mapped, until the result counts its area or the placement ends, whether or not its paints are refused.
      const held = node.glyphs === undefined ? 0 : glyphPoints(node.glyphs);
      this.points.hold(held);
      const clip = clipArea(node, this.matrix);
      known = { clip, onCanvas: onCanvas(clip), held };
      this.areas.set(node, known);
    }
    return known;
  }

  /** Adds the items of one paint, all of `kind`, inside their containers, or gives the construct that keeps the writer from writing one of them there and adds none. Their outlines, a raster's being its rectangle, are built once they are known to nest, and the items from them, with the dash of `dashLengths` lengths their stroke shares, once they are known to be on the canvas and their points are counted. */
  emit(
    { containers, levels }: Chain,
    kind: 'path' | 'raster',
    { outlines: outlinesOf, dashLengths, clips = 0, itemsOf }: Paints,
    { alpha, blendMode }: Compositing,
  ): 'nesting-depth' | 'off-canvas' | undefined {
    const { root, inner, open, box, points } = this;
    const grouped = alpha < 1 || blendMode !== 'Normal';
    // A path is drawn inside one q of its own, and a raster inside two, its own and the image operator's.
    if (this.base + levels + clips * PAGE_NESTING.clipGroup + PAGE_NESTING[kind] + (grouped ? PAGE_NESTING.group : 0) > PAGE_NESTING.levels) {
      return 'nesting-depth';
    }
    const outlines = outlinesOf();
    if (
      !this.placedOnCanvas ||
      !outlines.every(outline => onCanvas(outline)) ||
      containers.some(container => 'id' in container && !this.areaOfNode(container).onCanvas)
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
        const area = this.areaOfNode(container);
        points.release(area.held);
        area.held = 0;
        points.countGeometry(area.clip);
      }
    }
    if (root.length === 0) {
      points.countGeometry(this.clip);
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
          ? { kind: 'clipGroup', clip: this.areaOfNode(container).clip, items }
          : { kind: 'group', opacity: Math.min(1, container.alpha), isolated: container.isolated, ...blended(container.blendMode), items },
      );
      open.push({ container, items });
    }
    // ISO 32000-1:2008, 11.4 and 11.6.6: an object at alpha a in a blend mode composites as a group holding it alone at opacity a in that mode. A blended raster's group is isolated, which changes nothing for one object that does not overprint, because Ghostscript 10.08.0 gives a raster with alpha other plates in Hue where the group is not.
    const alone = kind === 'raster' && blendMode !== 'Normal' ? { isolated: true } : null;
    (open.at(-1)?.items ?? inner).push(
      ...itemsOf(outlines).map((item): Item => (grouped ? { kind: 'group', opacity: alpha, ...alone, ...blended(blendMode), items: [item] } : item)),
    );
    return undefined;
  }

  /** Releases the points still held for text clips and gives the clipping group of the placement, or undefined where it holds nothing. */
  finish(): ClipGroup | undefined {
    for (const { held } of this.areas.values()) {
      this.points.release(held);
    }
    return this.root.length === 0 ? undefined : { kind: 'clipGroup', clip: this.clip, items: this.root };
  }
}
