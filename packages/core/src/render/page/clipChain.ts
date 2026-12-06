import type { DrawClip, DrawGlyph } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { Clip, Mask } from '../clip.ts';
import type { GlyphPath } from '../glyph/glyphPath.ts';
import type { Bounds, DevicePath, FlatSubpath, PathSubpath } from '../path.ts';
import type { CoverageMode } from '../scan.ts';
import type { GlyphShape, TextDrawer } from './drawText.ts';
import type { FillSurface, FlatPart } from './pageRender.ts';

import { multiply } from '../../content/matrix.ts';
import { intersectMask, rectangle } from '../clip.ts';
import { coverageModeOf } from '../coverageMode.ts';
import { pathBytes } from '../glyph/glyphPath.ts';
import { guardBandPath } from '../guardBand.ts';
import { HeldTally, MAX_PATH_SEGMENTS, PathSegments, bandPixels, checkPoint, intersectBounds, pathBounds, pixelBounds, subpathBytes } from '../path.ts';

import { checkRecordedSegments, mapRawPath, rawFlatPart, rawPathBytes } from './drawPath.ts';
import { chargeOutlinePoints, shapePath } from './drawText.ts';
import { chargedFlatten, chargedScan, flatDevicePart, geometry } from './pageRender.ts';
import { chargeModeSteps } from './renderCharges.ts';

// A clip node as built: what it clips to, and the bytes its mask holds reserved while the node is in the chain.
interface BuiltNode {
  readonly clip: Clip;
  readonly bytes: number;
}

// A node of the current chain: what it built, dropped with its mask once the node leaves the chain, and the record of its parent in the chain, undefined under the root clip.
interface ChainRecord {
  built: BuiltNode | undefined;
  readonly parent: ChainRecord | undefined;
}

const NOTHING: Clip = { rect: { left: 0, top: 0, right: 0, bottom: 0 } };

const GLYPH_SPACE: Matrix = [1 / 1000, 0, 0, 1 / 1000, 0, 0];

// The bytes a text clip holds for each glyph's shape while its mask is built: the shape object, its box array and its slot in the array of shapes, about 130 bytes in V8 for a box and 58 for an outline.
const KEPT_SHAPE_BYTES = 136;

// The bytes a glyph outline kept by a text clip holds beyond its arrays' contents, as GlyphOutlineCache counts one: the path object and its two typed arrays with their buffers.
const KEPT_OUTLINE_BYTES = 512;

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

/**
 * The clip of each paint, built from the interpreter's chain of clip nodes (ISO 32000-1:2008, 8.5.4) and kept per node while the node is in the current chain.
 * A path node whose device path is an axis-aligned rectangle narrows its parent's rectangle at no cost per pixel; any other path node, and every text clip node (9.3.6), holds one 8-bit mask over its box within its parent's, intersected with the parent's mask once; a text clip node none of whose glyphs has an outline is its parent's clip.
 * A text clip node scans its glyphs as one nonzero path, each glyph outline, or the box of a glyph drawn as a box as shapePath traces it, a subpath of that path, in the coverage mode coverageModeOf decides for the whole path; the glyphs flattened together are held to MAX_PATH_SEGMENTS, past which the node fails with `render-path-segments`.
 * It charges each glyph outline's points at OUTLINE_POINT_BYTES twice, once as the union of the glyphs' boxes is measured and once as the glyph is flattened, the coverage mode test of the whole path, and the pixels of its mask as cells, beside what flattening each glyph and scanning the path charge.
 * While a node is built, the paths it makes are taken from the render memory before they are made and given back once its mask is built, a throw included: a path node's mapped subpaths, given back once flattened, unless it is flattened straight from the path's arrays as rawFlatPart flattens it, the guard band's copies, given back once flattened, and its flat path; a text clip node's glyph shapes, each looked up once for both the measure and the scan and given back once its glyph's path is made to be flattened, the outlines they keep, each counted once however many glyphs share it, its glyph paths, each given back once flattened, and the flat paths of all its glyphs.
 * Each mask's bytes are reserved with the render memory for as long as its node stays in the current chain, and released, the record dropping the mask with them, when the node leaves it or when `release` is called at the end of the call, a throw included; the chain diff costs nothing for a clip no paint uses, since it is made at the next paint.
 * A node whose build fails throws to the paint that needed it and is never built again in the call: every later paint under it, or under a chain that contains it, is skipped without building anything, and the nodes built before it stay until the chain moves on.
 * Each node found under a failed node is remembered as failed too, so that a later walk up a chain stops at the first such node: every node is walked a bounded number of times however deep the chain under a failed node grows.
 * The interpreter's nodes, and the paths they keep, are held weakly, built and failed alike, so that a node the content no longer reaches, once Q has restored the clip above it, can be collected even while its record is still in the current chain: the chain keeps only its own records, one per node of the chain of the last paint, at most the interpreter's `maxClipPaths` nodes, each a few hundred bytes beside its mask, until the next paint moves the chain or `release` is called; the record of a node that has left the chain holds no mask, and stays only while the interpreter holds the node.
 */
export class ClipChain {
  private nodes = new WeakMap<DrawClip, ChainRecord>();
  private broken = new WeakSet<DrawClip>();
  // The record of the deepest node of the chain whose nodes are all built, or undefined for the root clip.
  private current: ChainRecord | undefined;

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
    const record = this.recordOf(node);
    if (record === this.current && (node === undefined || record !== undefined)) {
      return this.clipOf(record);
    }
    const unbuilt: Array<DrawClip> = [];
    let common = node;
    let commonRecord = record;
    while (common !== undefined && commonRecord === undefined) {
      if (this.broken.has(common)) {
        this.fail(unbuilt);
        return 'failed';
      }
      unbuilt.push(common);
      common = common.parent;
      commonRecord = this.recordOf(common);
    }
    // Only the current chain's records are kept, so the records from the current one up to the common ancestor's leave it, each dropping its mask as its reservation is released, though the interpreter may still hold its node.
    for (let old = this.current; old !== undefined && old !== commonRecord; old = old.parent) {
      this.retire(old);
    }
    this.current = commonRecord;
    for (let index = unbuilt.length - 1; index >= 0; index--) {
      const next = unbuilt[index];
      if (next === undefined) {
        break;
      }
      let built: BuiltNode;
      try {
        built = this.build(next, this.clipOf(this.current));
      } catch (error: unknown) {
        this.fail(unbuilt.slice(0, index + 1));
        throw error;
      }
      this.current = { built, parent: this.current };
      this.nodes.set(next, this.current);
    }
    return this.clipOf(this.current);
  }

  /** Releases every mask's reservation; the chain is empty afterwards. */
  release(): void {
    for (let old = this.current; old !== undefined; old = old.parent) {
      this.retire(old);
    }
    this.nodes = new WeakMap();
    this.broken = new WeakSet();
    this.current = undefined;
  }

  private retire(record: ChainRecord): void {
    if (record.built !== undefined) {
      this.surface.memory.release(record.built.bytes);
      record.built = undefined;
    }
  }

  private fail(nodes: ReadonlyArray<DrawClip>): void {
    for (const node of nodes) {
      this.broken.add(node);
    }
  }

  private recordOf(node: DrawClip | undefined): ChainRecord | undefined {
    const record = node === undefined ? undefined : this.nodes.get(node);
    return record?.built === undefined ? undefined : record;
  }

  private clipOf(record: ChainRecord | undefined): Clip {
    return record?.built === undefined ? this.root : record.built.clip;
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

  // Builds a node, taking the paths it makes from the memory through one tally and giving them back once its mask is built, a throw included; the mask stays reserved.
  private build(node: DrawClip, parent: Clip): BuiltNode {
    const held = new HeldTally(this.surface.memory);
    try {
      return geometry(() => (node.kind === 'path' ? this.pathNode(node, parent, held) : this.glyphNode(node, parent, held)));
    } finally {
      held.releaseAll();
    }
  }

  private pathNode(node: Extract<DrawClip, { readonly kind: 'path' }>, parent: Clip, held: HeldTally): BuiltNode {
    checkRecordedSegments(node.path);
    const matrix = multiply(node.path.matrix, this.device);
    // A path the coverage mode test would not read, inside the guard box, is flattened from its arrays; it has too many segments to be a rectangle.
    const part = rawFlatPart(this.surface, node.path, matrix, node.rule, held);
    if (part !== undefined) {
      return this.mask(this.maskBox(pathBounds(part.flat), parent), parent, mask => {
        chargedScan(this.surface, part.flat, mask.bounds, mask.coverage, part.mode);
      });
    }
    const built = this.mappedPart(node, matrix, parent, held);
    if (!('flat' in built)) {
      return built;
    }
    return this.mask(this.maskBox(pathBounds(built.flat), parent), parent, mask => {
      chargedScan(this.surface, built.flat, mask.bounds, mask.coverage, built.mode);
    });
  }

  // A path node's subpaths mapped to device space, taken at rawPathBytes and given back once they are unreachable: the node of a rectangle, or the flat part flatDevicePart makes.
  private mappedPart(node: Extract<DrawClip, { readonly kind: 'path' }>, matrix: Matrix, parent: Clip, held: HeldTally): BuiltNode | FlatPart {
    const mapped = new HeldTally(held);
    try {
      mapped.reserve(rawPathBytes(node.path));
      const subpaths = mapRawPath(node.path, matrix);
      checkSubpaths(subpaths);
      if (subpaths.every(({ segments }) => segments.every(segment => segment.kind === 'line'))) {
        const rect = rectangle({
          fillRule: node.rule,
          subpaths: subpaths.map(({ start, segments, closed }) => ({ start, points: segments.map(segment => segment.end), closed })),
        });
        if (rect !== undefined) {
          const narrowed = intersectBounds(intersectBounds(parent.rect, rect), this.root.rect);
          // A rectangle off the page leaves an empty box whose sides can lie past 2^53, so it clips to the box of no pixel at the origin.
          if (narrowed.right <= narrowed.left || narrowed.bottom <= narrowed.top) {
            return { clip: NOTHING, bytes: 0 };
          }
          return { clip: parent.mask === undefined ? { rect: narrowed } : { rect: narrowed, mask: parent.mask }, bytes: 0 };
        }
      }
      return flatDevicePart(this.surface, { subpaths, fillRule: node.rule }, undefined, held);
    } finally {
      mapped.releaseAll();
    }
  }

  // ISO 32000-1:2008, 9.3.6: the glyph outlines of a text object in render modes 4 to 7 "shall be combined into a single path, treating the individual outlines as subpaths of that path and applying the nonzero winding number rule", and added to the clip at ET.
  // Each glyph's shape is looked up once and kept until its glyph's path is made to be flattened, so that the mask is measured from the shapes it scans, whatever a later lookup would give once the font programs held have changed; each kept shape is taken through `held` at KEPT_SHAPE_BYTES, given back once its glyph's device path is made for flattening, and each distinct outline it keeps at its arrays' bytes and KEPT_OUTLINE_BYTES, given back once the mask is built.
  private glyphNode(node: Extract<DrawClip, { readonly kind: 'glyphs' }>, parent: Clip, held: HeldTally): BuiltNode {
    this.text.refresh();
    const shapes: Array<GlyphShape | undefined> = [];
    const kept = new HeldTally(held);
    const measured = this.measureGlyphs(node, parent, held, shape => {
      kept.reserve(KEPT_SHAPE_BYTES);
      shapes.push(shape);
    });
    if (measured === 'unclipped') {
      return { clip: parent, bytes: 0 };
    }
    if (measured === 'nothing') {
      return { clip: NOTHING, bytes: 0 };
    }
    const { box, mode } = measured;
    const { charges, guard } = this.surface;
    // The mask over the union of the glyphs' boxes is cleared and walked whatever the glyphs cover, so its pixels are charged as cells before it is reserved.
    charges.cells(bandPixels(box));
    return this.mask(box, parent, mask => {
      // One scan takes the whole path, so the flattened glyphs together are held to the segments one flattened path can hold, and flattening stops at the glyph that passes them.
      const segments = new PathSegments();
      const flat: Array<FlatSubpath> = [];
      const glyphHeld = new HeldTally(held);
      for (let index = 0; index < shapes.length; index++) {
        const glyph = node.glyphs[index];
        const shape = shapes[index];
        if (glyph === undefined || shape === undefined) {
          break;
        }
        const path = this.glyphPath(glyph, shape, glyphHeld);
        shapes[index] = undefined;
        kept.release(KEPT_SHAPE_BYTES);
        const { subpaths } = chargedFlatten(charges, guardBandPath(path, guard, glyphHeld), held);
        glyphHeld.releaseAll();
        for (const subpath of subpaths) {
          segments.add(subpath.points.length + (subpath.closed ? 1 : 0));
          flat.push(subpath);
        }
      }
      chargedScan(this.surface, { fillRule: 'nonzero', subpaths: flat }, mask.bounds, mask.coverage, mode);
    });
  }

  // The first pass over a text clip's glyphs, which looks each glyph's shape up and gives it to `keep`: `unclipped` when no glyph has an outline and `nothing` when the outlines enclose no area or the mask would cover no pixel (ISO 32000-1:2008, 9.3.6), else the mask's box and the coverage mode of the whole path, so that the unflattened subpaths kept to decide it are released before the glyphs are flattened.
  private measureGlyphs(
    node: Extract<DrawClip, { readonly kind: 'glyphs' }>,
    parent: Clip,
    held: HeldTally,
    keep: (shape: GlyphShape) => void,
  ): 'unclipped' | 'nothing' | { readonly box: Bounds; readonly mode: CoverageMode } {
    let union: Bounds | undefined;
    let outlined = false;
    // The subpaths whose coverage mode is decided, kept while they hold at most MAX_PATH_SEGMENTS segments with a closing line each: coverageModeOf decides any path of more than 1,024 overlapping without reading it, and overlapping is right for any path.
    let decided: Array<PathSubpath> | undefined = [];
    const decidedHeld = new HeldTally(held);
    const outlines = new Set<GlyphPath>();
    let recorded = 0;
    for (const glyph of node.glyphs) {
      const shape = this.text.shape(glyph);
      keep(shape);
      if (shape.kind === 'outline' && !outlines.has(shape.path)) {
        held.reserve(pathBytes(shape.path) + KEPT_OUTLINE_BYTES);
        outlines.add(shape.path);
      }
      const glyphHeld = new HeldTally(decidedHeld);
      const { subpaths } = this.glyphPath(glyph, shape, glyphHeld);
      checkSubpaths(subpaths);
      outlined ||= subpaths.length > 0;
      for (const subpath of subpaths) {
        recorded += subpath.segments.length + 1;
      }
      if (recorded > MAX_PATH_SEGMENTS) {
        decided = undefined;
        decidedHeld.releaseAll();
      } else {
        decided?.push(...subpaths);
      }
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
    // When the only glyphs shown have no outlines, such as spaces, no clipping occurs; outlines that enclose no area clip to nothing.
    if (!outlined) {
      return 'unclipped';
    }
    if (union === undefined) {
      return 'nothing';
    }
    // The union is not projected onto the guard box, so a union wholly off the page leaves an empty box whose sides can lie past 2^53; such a box covers no pixel, and none of the outlines reaches the page.
    const box = this.maskBox(union, parent);
    if (box.right <= box.left || box.bottom <= box.top) {
      return 'nothing';
    }
    // The accumulate mode reads a pixel wrongly where the windings inside it differ by two or more, as where glyphs overlap or meet with opposite winding, so the mode is decided for the whole path, as for any fill.
    const mode = decided === undefined ? 'overlapping' : coverageModeOf(decided, chargeModeSteps);
    decidedHeld.releaseAll();
    return { box, mode };
  }

  // A glyph's device path, mapped from its kept shape once as the union of the glyphs' boxes is measured and again as the glyph is flattened, so that the unflattened device paths are not all held at once; an outline's points are charged before each of the two mappings, and the path is taken through `held` at subpathBytes once made.
  // A box is traced counterclockwise in glyph space, as the outer contour of a CFF glyph is, whatever the sign of its width, so that boxes add to each other in the nonzero path.
  private glyphPath(glyph: DrawGlyph, shape: GlyphShape, held: HeldTally): DevicePath {
    if (shape.kind === 'outline') {
      chargeOutlinePoints(shape.path);
    }
    const toDevice = multiply(multiply(GLYPH_SPACE, glyph.matrix), this.device);
    let path: DevicePath;
    if (shape.kind === 'box') {
      const [left, bottom, right, top] = shape.box;
      path = shapePath({ kind: 'box', box: [Math.min(left, right), Math.min(bottom, top), Math.max(left, right), Math.max(bottom, top)] }, toDevice);
    } else {
      path = shapePath(shape, toDevice);
    }
    held.reserve(subpathBytes(path.subpaths));
    return path;
  }
}
