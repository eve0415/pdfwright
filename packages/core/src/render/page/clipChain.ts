import type { DrawClip, DrawGlyph } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { Clip, Mask } from '../clip.ts';
import type { Bounds, DevicePath, PathSubpath } from '../path.ts';
import type { TextDrawer } from './drawText.ts';
import type { FillSurface } from './pageRender.ts';

import { multiply } from '../../content/matrix.ts';
import { intersectMask, rectangle } from '../clip.ts';
import { coverageModeOf } from '../coverageMode.ts';
import { guardBandPath } from '../guardBand.ts';
import { bandPixels, checkPoint, intersectBounds, pathBounds, pixelBounds } from '../path.ts';

import { checkRecordedSegments, mapSubpaths, rawSubpaths } from './drawPath.ts';
import { chargeOutlinePoints, shapePath } from './drawText.ts';
import { chargedFlatten, chargedScan, geometry } from './pageRender.ts';
import { chargeModeSteps } from './renderCharges.ts';

// A clip node as built: what it clips to, and the bytes its mask holds reserved while the node is in the chain.
interface BuiltNode {
  readonly clip: Clip;
  readonly bytes: number;
}

const NOTHING: Clip = { rect: { left: 0, top: 0, right: 0, bottom: 0 } };

const GLYPH_SPACE: Matrix = [1 / 1000, 0, 0, 1 / 1000, 0, 0];

const checkSubpaths = (subpaths: ReadonlyArray<PathSubpath>): void => {
  for (const { start, segments } of subpaths) {
    checkPoint(start);
    for (const segment of segments) {
      checkPoint(segment.end);
      if (segment.kind === 'cubic') {
        checkPoint(segment.first);
        checkPoint(segment.second);
      }
    }
  }
};

const controlBounds = (subpaths: ReadonlyArray<PathSubpath>): Bounds | undefined => {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { start, segments } of subpaths) {
    for (const { x, y } of [start, ...segments.flatMap(segment => (segment.kind === 'line' ? [segment.end] : [segment.first, segment.second, segment.end]))]) {
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }
  return left < right && top < bottom ? { left, top, right, bottom } : undefined;
};

const roundByte = (value: number): number => Math.floor(value + 0.5);

/**
 * The clip of each paint, built from the interpreter's chain of clip nodes (ISO 32000-1:2008, 8.5.4) and kept per node while the node is in the current chain.
 * A path node whose device path is an axis-aligned rectangle narrows its parent's rectangle at no cost per pixel; any other path node, and every text clip node (9.3.6), holds one 8-bit mask over its box within its parent's, intersected with the parent's mask once; a text clip node none of whose glyphs has an outline is its parent's clip.
 * A text clip node charges each glyph outline's points at OUTLINE_POINT_BYTES twice, once as the union of the glyphs' boxes is measured and once as the glyph is scanned, and the pixels of its mask as cells, beside what flattening and scanning each glyph charge.
 * Each mask's bytes are reserved with the render memory for as long as its node stays in the current chain, and released when the node leaves it or when `release` is called at the end of the call, a throw included; the chain diff costs nothing for a clip no paint uses, since it is made at the next paint.
 * A node whose build fails throws to the paint that needed it and is never built again in the call: every later paint under it, or under a chain that contains it, is skipped without building anything, and the nodes built before it stay until the chain moves on.
 * Each node found under a failed node is remembered as failed too, so that a later walk up a chain stops at the first such node: every node is walked a bounded number of times however deep the chain under a failed node grows.
 * The failed nodes are held weakly, so that a node the content no longer reaches, once Q has restored the clip above it, can be collected.
 */
export class ClipChain {
  private readonly nodes = new Map<DrawClip, BuiltNode>();
  private broken = new WeakSet<DrawClip>();
  // The deepest node of the chain whose nodes are all built, or undefined for the root clip.
  private current: DrawClip | undefined;

  private readonly surface: FillSurface;
  private readonly root: Clip;
  private readonly device: Matrix;
  private readonly text: TextDrawer;

  constructor(surface: FillSurface, root: Clip, device: Matrix, text: TextDrawer) {
    this.surface = surface;
    this.root = root;
    this.device = device;
    this.text = text;
  }

  /** The clip a paint under `node` is drawn with, `failed` when a node of its chain could not be built for an earlier paint; throws what building a node of a new chain throws. */
  clipFor(node: DrawClip | undefined): Clip | 'failed' {
    if (node === this.current) {
      return this.clipOf(node);
    }
    const unbuilt: Array<DrawClip> = [];
    let common = node;
    while (common !== undefined && !this.nodes.has(common)) {
      if (this.broken.has(common)) {
        this.fail(unbuilt);
        return 'failed';
      }
      unbuilt.push(common);
      common = common.parent;
    }
    // Only the current chain's nodes are kept, so the nodes from the current one up to the common ancestor leave it.
    for (let old = this.current; old !== undefined && old !== common; old = old.parent) {
      this.drop(old);
    }
    this.current = common;
    for (let index = unbuilt.length - 1; index >= 0; index--) {
      const next = unbuilt[index];
      if (next === undefined) {
        break;
      }
      try {
        this.nodes.set(next, this.build(next, this.clipOf(next.parent)));
      } catch (error: unknown) {
        this.fail(unbuilt.slice(0, index + 1));
        throw error;
      }
      this.current = next;
    }
    return this.clipOf(node);
  }

  /** Releases every mask's reservation; the chain is empty afterwards. */
  release(): void {
    for (const node of this.nodes.keys()) {
      this.drop(node);
    }
    this.broken = new WeakSet();
    this.current = undefined;
  }

  private fail(nodes: ReadonlyArray<DrawClip>): void {
    for (const node of nodes) {
      this.broken.add(node);
    }
  }

  private drop(node: DrawClip): void {
    const built = this.nodes.get(node);
    if (built !== undefined) {
      this.nodes.delete(node);
      this.surface.memory.release(built.bytes);
    }
  }

  private clipOf(node: DrawClip | undefined): Clip {
    return node === undefined ? this.root : (this.nodes.get(node)?.clip ?? NOTHING);
  }

  // The box a node's mask covers: its own pixel box within the parent's rectangle, the parent's mask and the buffer.
  private maskBox(own: Bounds, parent: Clip): Bounds {
    const { target } = this.surface;
    let box = intersectBounds(pixelBounds(own), pixelBounds(parent.rect));
    if (parent.mask !== undefined) {
      box = intersectBounds(box, parent.mask.bounds);
    }
    return intersectBounds(box, { left: 0, top: 0, right: target.width, bottom: target.height });
  }

  // Reserves and fills a mask over `box`, intersecting it with the parent's mask, and releases the reservation if filling throws.
  private mask(box: Bounds, parent: Clip, fill: (mask: Mask) => void): BuiltNode {
    const pixels = bandPixels(box);
    if (pixels === 0) {
      return { clip: NOTHING, bytes: 0 };
    }
    const { memory, charges } = this.surface;
    memory.reserve(pixels);
    try {
      const mask = { bounds: box, coverage: new Uint8Array(pixels) };
      fill(mask);
      if (parent.mask !== undefined) {
        charges.cells(pixels);
        intersectMask(mask, parent.mask);
      }
      return { clip: { rect: parent.rect, mask }, bytes: pixels };
    } catch (error: unknown) {
      memory.release(pixels);
      throw error;
    }
  }

  private build(node: DrawClip, parent: Clip): BuiltNode {
    return geometry(() => (node.kind === 'path' ? this.pathNode(node, parent) : this.glyphNode(node, parent)));
  }

  private pathNode(node: Extract<DrawClip, { readonly kind: 'path' }>, parent: Clip): BuiltNode {
    checkRecordedSegments(node.path);
    const subpaths = mapSubpaths(rawSubpaths(node.path), multiply(node.path.matrix, this.device));
    checkSubpaths(subpaths);
    if (subpaths.every(({ segments }) => segments.every(segment => segment.kind === 'line'))) {
      const rect = rectangle({
        fillRule: node.rule,
        subpaths: subpaths.map(({ start, segments, closed }) => ({ start, points: segments.map(segment => segment.end), closed })),
      });
      if (rect !== undefined) {
        const narrowed = intersectBounds(intersectBounds(parent.rect, rect), this.root.rect);
        return { clip: parent.mask === undefined ? { rect: narrowed } : { rect: narrowed, mask: parent.mask }, bytes: 0 };
      }
    }
    const mode = coverageModeOf(subpaths, chargeModeSteps);
    const flat = chargedFlatten(this.surface.charges, guardBandPath({ subpaths, fillRule: node.rule }, this.surface.guard));
    return this.mask(this.maskBox(pathBounds(flat), parent), parent, mask => {
      chargedScan(this.surface, flat, mask.bounds, mask.coverage, mode);
    });
  }

  // ISO 32000-1:2008, 9.3.6: the glyphs of a text object in render modes 4 to 7 are added together to the clip at ET; each is united into the mask on its own, so glyphs of opposite orientation never cancel.
  private glyphNode(node: Extract<DrawClip, { readonly kind: 'glyphs' }>, parent: Clip): BuiltNode {
    this.text.refresh();
    // Each glyph's device path is made once to find the union of their boxes and again to scan it, so that no more than one is held at a time; an outline's points are charged before each of the two mappings.
    const pathOf = (glyph: DrawGlyph): DevicePath => {
      const shape = this.text.shape(glyph);
      if (shape.kind === 'outline') {
        chargeOutlinePoints(shape.path);
      }
      return shapePath(shape, multiply(multiply(GLYPH_SPACE, glyph.matrix), this.device));
    };
    let union: Bounds | undefined;
    let outlined = false;
    for (const glyph of node.glyphs) {
      const { subpaths } = pathOf(glyph);
      checkSubpaths(subpaths);
      outlined ||= subpaths.length > 0;
      const box = controlBounds(subpaths);
      if (box !== undefined) {
        union =
          union === undefined
            ? box
            : {
                left: Math.min(union.left, box.left),
                top: Math.min(union.top, box.top),
                right: Math.max(union.right, box.right),
                bottom: Math.max(union.bottom, box.bottom),
              };
      }
    }
    // ISO 32000-1:2008, 9.3.6: when the only glyphs shown have no outlines, such as spaces, no clipping occurs; outlines that enclose no area clip to nothing.
    if (!outlined) {
      return { clip: parent, bytes: 0 };
    }
    if (union === undefined) {
      return { clip: NOTHING, bytes: 0 };
    }
    const { memory, charges, guard } = this.surface;
    // The mask over the union of the glyphs' boxes is cleared and walked whatever the glyphs cover, so its pixels are charged as cells before it is reserved.
    const box = this.maskBox(union, parent);
    charges.cells(bandPixels(box));
    return this.mask(box, parent, mask => {
      const stride = mask.bounds.right - mask.bounds.left;
      for (const glyph of node.glyphs) {
        const flat = chargedFlatten(charges, guardBandPath(pathOf(glyph), guard));
        const band = intersectBounds(pixelBounds(pathBounds(flat)), mask.bounds);
        const pixels = bandPixels(band);
        if (pixels === 0) {
          continue;
        }
        charges.cells(pixels);
        memory.withBytes(pixels, () => {
          const coverage = new Uint8Array(pixels);
          // A glyph's contours can overlap, so the overlapping mode reads each glyph exactly.
          chargedScan(this.surface, flat, band, coverage, 'overlapping');
          const width = band.right - band.left;
          for (let y = band.top; y < band.bottom; y++) {
            let source = (y - band.top) * width;
            let target = (y - mask.bounds.top) * stride + band.left - mask.bounds.left;
            for (let x = band.left; x < band.right; x++) {
              const a = mask.coverage[target] ?? 0;
              const b = coverage[source] ?? 0;
              mask.coverage[target] = a + b - roundByte((a * b) / 255);
              source++;
              target++;
            }
          }
        });
      }
    });
  }
}
