import type { DrawClip, DrawEvent, DrawGlyph } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { Clip, Mask } from '../clip.ts';
import type { GlyphPath } from '../glyph/glyphPath.ts';
import type { Bounds, DevicePath, FlatPath, FlatSubpath, PathSubpath } from '../path.ts';
import type { CoverageMode } from '../scan.ts';
import type { GlyphShape, TextDrawer } from './drawText.ts';
import type { FillSurface, FlatPart } from './pageRender.ts';
import type { RenderWarningKind } from './renderWarnings.ts';

import { multiply } from '../../content/matrix.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { intersectMask, rectangle } from '../clip.ts';
import { coverageModeOf } from '../coverageMode.ts';
import { pathBytes } from '../glyph/glyphPath.ts';
import { guardBandPath } from '../guardBand.ts';
import { HeldTally, MAX_PATH_SEGMENTS, bandPixels, checkPoint, intersectBounds, pathBounds, pixelBounds, subpathBytes } from '../path.ts';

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

// A glyph of a text clip flattened and not yet scanned, and the bytes its flat path holds.
interface FlatGlyph {
  readonly subpaths: ReadonlyArray<FlatSubpath>;
  readonly held: HeldTally;
}

const NOTHING: Clip = { rect: { left: 0, top: 0, right: 0, bottom: 0 } };

const roundByte = (value: number): number => Math.floor(value + 0.5);

const GLYPH_SPACE: Matrix = [1 / 1000, 0, 0, 1 / 1000, 0, 0];

// How far, in device pixels, a rectangle's side may lie inside the page's and still be taken as on it: a form's BBox equal to the page box maps through its matrices to within an ulp or so of the page's side, on either side of it.
const PAGE_SIDE_SLACK = 1e-6;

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

/** The detail of the `clip-approximated` warning for the `ordinal`th text clip of the page built glyph by glyph, which holds `glyphs` glyphs: 222 characters beside the two numbers, so that two safe integers, of at most 16 digits each, give at most 254, within the 256 a warning keeps. */
export const clipApproximatedDetail = (ordinal: number, glyphs: number): string =>
  `text clip number ${String(ordinal)} built glyph by glyph on the page: its ${String(glyphs)} glyphs flatten to more than ${String(MAX_PATH_SEGMENTS)} segments together, so glyphs sharing a pixel can leave a seam or cover it more than their area, and opposite windings do not cancel`;

// The reason a node's build failed with: that of a limit or of an error that carries one.
const reasonOf = (error: unknown): string | undefined =>
  error instanceof ResourceLimitError || error instanceof ParseError || error instanceof UnsupportedFeatureError ? error.reason : undefined;

/**
 * The clip of each paint, built from the interpreter's chain of clip nodes (ISO 32000-1:2008, 8.5.4) and kept per node while the node is in the current chain.
 * A path node whose device path is an axis-aligned rectangle narrows its parent's rectangle at no cost per pixel; any other path node, and every text clip node (9.3.6), holds one 8-bit mask over its box within its parent's, intersected with the parent's mask once; a text clip node none of whose glyphs has an outline is its parent's clip.
 * A text clip node scans its glyphs as one nonzero path, each glyph outline, or the box of a glyph drawn as a box as shapePath traces it, a subpath of that path, in the coverage mode coverageModeOf decides for the whole path.
 * When the glyphs flattened together pass MAX_PATH_SEGMENTS, the node is built glyph by glyph instead: each glyph, from the first, is scanned on its own in the overlapping mode into a coverage buffer over its box within the mask, reserved while it is used, and united into the mask as a + b − ab, and its flat path is given back once it is united; the node is reported once with `clip-approximated`, since the union treats the glyphs' coverages of a pixel as independent: glyphs meeting inside a pixel can then leave a seam, glyphs overlapping inside a pixel cover it more than their union of area does, and glyphs of opposite winding no longer cancel. A glyph that alone flattens past MAX_PATH_SEGMENTS fails the node with `render-path-segments`.
 * It charges each glyph outline's points at OUTLINE_POINT_BYTES twice, once as the union of the glyphs' boxes is measured and once as the glyph is flattened, the coverage mode test of the whole path, and the pixels of its mask as cells, beside what flattening each glyph and scanning the path charge; built glyph by glyph, it charges each glyph's scan and the pixels of its box as cells once more as it is united.
 * While a node is built, the paths it makes are taken from the render memory before they are made and given back once its mask is built, a throw included: a path node's mapped subpaths, given back once flattened, unless it is flattened straight from the path's arrays as rawFlatPart flattens it, the guard band's copies, given back once flattened, and its flat path; a text clip node's glyph shapes, each looked up once for both the measure and the scan and given back once its glyph's path is made to be flattened, the outlines they keep, each counted once however many glyphs share it, glyphs of one font and glyph index whose outlines are read from one program sharing the first one read and glyphs given one path sharing it, its glyph paths, each given back once flattened, and the flat paths of all its glyphs.
 * Each mask's bytes are reserved with the render memory for as long as its node stays in the current chain, and released, the record dropping the mask with them, when the node leaves it or when `release` is called at the end of the call, a throw included; the chain diff costs nothing for a clip no paint uses, since it is made at the next paint.
 * A node whose build fails throws to the paint that needed it and is never built again in the call: every later paint under it, or under a chain that contains it, is skipped without building anything, and the nodes built before it stay until the chain moves on.
 * Each node found under a failed node is remembered as failed too, so that a later walk up a chain stops at the first such node: every node is walked a bounded number of times however deep the chain under a failed node grows.
 * Each failed node keeps the reason of the limit or error its build, or the build of the failed node above it, threw, where that carries one, which `failureOf` gives.
 * The interpreter's nodes, and the paths they keep, are held weakly, built and failed alike, so that a node the content no longer reaches, once Q has restored the clip above it, can be collected even while its record is still in the current chain: the chain keeps only its own records, one per node of the chain of the last paint, at most the interpreter's `maxClipPaths` nodes, each a few hundred bytes beside its mask, until the next paint moves the chain or `release` is called; the record of a node that has left the chain holds no mask, and stays only while the interpreter holds the node.
 */
export class ClipChain {
  private nodes = new WeakMap<DrawClip, ChainRecord>();
  // The failed nodes, each with the reason of the failure, where the error carries one.
  private broken = new WeakMap<DrawClip, string | undefined>();
  // The text clip nodes built glyph by glyph and reported, so that a node built again after it left the chain is reported once.
  private approximated = new WeakSet<DrawClip>();
  private approximations = 0;
  // The record of the deepest node of the chain whose nodes are all built, or undefined for the root clip.
  private current: ChainRecord | undefined;

  private readonly surface: FillSurface;
  private readonly root: Clip;
  // The clip a soft mask's group starts under: the root's whole pixels.
  private readonly maskRoot: Clip;
  // The BBox clips the groups of soft masks start under, each with no parent.
  private readonly maskGroups = new WeakSet<DrawClip>();
  // How many groups of soft masks the content being drawn lies inside.
  private maskDepth = 0;
  private readonly device: Matrix;
  private readonly text: TextDrawer;
  private readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void;

  constructor(
    surface: FillSurface,
    root: Clip,
    device: Matrix,
    text: TextDrawer,
    warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void,
  ) {
    this.surface = surface;
    this.root = root;
    this.maskRoot = { rect: pixelBounds(root.rect) };
    this.device = device;
    this.text = text;
    this.warn = warn;
  }

  /**
   * Draws `event` through `draw`, keeping count of the groups of soft masks the content lies inside (ISO 32000-1:2008, 11.6.5.2). A soft mask's group is drawn under the root's whole pixels rather than under the root, so that a pixel the root covers in part, at the page's edge, is covered in part once, by the paints the mask applies to (11.6.4.3), and not in the mask as well. The group's BBox clip, which has no parent, and each node with no parent, or no node, met inside the group start under those pixels, and a rectangular node among them or under them, such as a BBox equal to the page box, whose right or bottom side is on or past the page's leaves that side of its parent as it is; the clip in force at the gs, which `begin-soft-mask` looks up too, starts under the clip of the content around the group.
   */
  drawing(event: DrawEvent, draw: () => void): void {
    if (event.kind === 'begin-soft-mask') {
      if (event.state.drawClip !== undefined) {
        this.maskGroups.add(event.state.drawClip);
      }
      draw();
      this.maskDepth++;
      return;
    }
    if (event.kind === 'end-soft-mask') {
      this.maskDepth--;
    }
    draw();
  }

  /** The clip a paint under `node` is drawn with, `failed` when a node of its chain could not be built for an earlier paint; throws what building a node of a new chain throws. */
  clipFor(node: DrawClip | undefined): Clip | 'failed' {
    const record = this.recordOf(node);
    if (record === this.current && (node === undefined || record !== undefined)) {
      return this.clipOf(record, node);
    }
    const unbuilt: Array<DrawClip> = [];
    let common = node;
    let commonRecord = record;
    while (common !== undefined && commonRecord === undefined) {
      if (this.broken.has(common)) {
        this.fail(unbuilt, this.broken.get(common));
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
        built = this.build(next, this.clipOf(this.current, next));
      } catch (error: unknown) {
        this.fail(unbuilt.slice(0, index + 1), reasonOf(error));
        throw error;
      }
      this.current = { built, parent: this.current };
      this.nodes.set(next, this.current);
    }
    return this.clipOf(this.current, node);
  }

  /** The reason of the limit or error that failed `node`, or the failed node above it, where that carries one; undefined for a node that has not failed. */
  failureOf(node: DrawClip | undefined): string | undefined {
    return node === undefined ? undefined : this.broken.get(node);
  }

  /** Releases every mask's reservation; the chain is empty afterwards. */
  release(): void {
    for (let old = this.current; old !== undefined; old = old.parent) {
      this.retire(old);
    }
    this.nodes = new WeakMap();
    this.broken = new WeakMap();
    this.current = undefined;
    this.maskDepth = 0;
  }

  private retire(record: ChainRecord): void {
    if (record.built !== undefined) {
      this.surface.memory.release(record.built.bytes);
      record.built = undefined;
    }
  }

  private fail(nodes: ReadonlyArray<DrawClip>, reason: string | undefined): void {
    for (const node of nodes) {
      this.broken.set(node, reason);
    }
  }

  private recordOf(node: DrawClip | undefined): ChainRecord | undefined {
    const record = node === undefined ? undefined : this.nodes.get(node);
    return record?.built === undefined ? undefined : record;
  }

  // The clip of `record`, or where it is undefined the clip the chain of `top`, a node with no parent or no node, starts under.
  private clipOf(record: ChainRecord | undefined, top: DrawClip | undefined): Clip {
    if (record?.built !== undefined) {
      return record.built.clip;
    }
    return this.maskDepth > 0 || (top !== undefined && this.maskGroups.has(top)) ? this.maskRoot : this.root;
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

  // The rectangle a rectangular node clips its parent to: under the page's whole pixels, as inside a soft mask's group, a right or bottom side on or past the page's own, within PAGE_SIDE_SLACK, clips nothing of the page and is taken as the parent's, so that the pixel the page covers in part is covered in part once, by the paints the mask applies to (ISO 32000-1:2008, 11.6.4.3), and not in the mask as well. The page lies at the origin of device space, so its left and top sides are whole; under the root no side of the parent lies past the page's, and the rectangle is used as it is.
  private pageSides(rect: Bounds, parent: Bounds): Bounds {
    const page = this.root.rect;
    return {
      left: rect.left,
      top: rect.top,
      right: parent.right > page.right && rect.right >= page.right - PAGE_SIDE_SLACK ? parent.right : rect.right,
      bottom: parent.bottom > page.bottom && rect.bottom >= page.bottom - PAGE_SIDE_SLACK ? parent.bottom : rect.bottom,
    };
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
          const narrowed = intersectBounds(parent.rect, this.pageSides(rect, parent.rect));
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
  // Each glyph's shape is looked up once and kept until its glyph's path is made to be flattened, so that the mask is measured from the shapes it scans, whatever a later lookup would give once the font programs held have changed; each kept shape is taken through `held` at KEPT_SHAPE_BYTES, given back once its glyph's device path is made for flattening, and each outline it keeps, one for each program, font and glyph index and one for each path, at its arrays' bytes and KEPT_OUTLINE_BYTES, given back once the mask is built.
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
    // Whether the glyphs passed the segments one path holds, set as the mask is built.
    const outcome = { united: false };
    const built = this.mask(box, parent, mask => {
      // One scan takes the whole path while the flattened glyphs together hold at most the segments one flattened path can hold; past them, each glyph is united into the mask on its own.
      let segments = 0;
      // The glyphs flattened and not yet scanned; one united is cleared from the batch before its bytes are given back, so that no glyph given back is still held while the glyphs after it are united.
      const pending: Array<FlatGlyph | undefined> = [];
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
        const flatHeld = new HeldTally(held);
        const { subpaths } = chargedFlatten(charges, guardBandPath(path, guard, glyphHeld), flatHeld);
        glyphHeld.releaseAll();
        pending.push({ subpaths, held: flatHeld });
        if (!outcome.united) {
          for (const subpath of subpaths) {
            segments += subpath.points.length + (subpath.closed ? 1 : 0);
          }
          outcome.united = segments > MAX_PATH_SEGMENTS;
        }
        if (outcome.united) {
          for (let at = 0; at < pending.length; at++) {
            const flat = pending[at];
            if (flat !== undefined) {
              this.unite({ fillRule: 'nonzero', subpaths: flat.subpaths }, mask);
              pending[at] = undefined;
              flat.held.releaseAll();
            }
          }
          pending.length = 0;
        }
      }
      if (!outcome.united) {
        chargedScan(this.surface, { fillRule: 'nonzero', subpaths: pending.flatMap(flat => flat?.subpaths ?? []) }, mask.bounds, mask.coverage, mode);
      }
    });
    if (outcome.united && !this.approximated.has(node)) {
      this.approximated.add(node);
      this.approximations++;
      this.warn(
        'clip-approximated',
        `text-clip:${String(this.approximations)}`,
        clipApproximatedDetail(this.approximations, node.glyphs.length),
        'render-path-segments',
      );
    }
    return built;
  }

  // Scans one glyph of a text clip built glyph by glyph in the overlapping mode, which reads any path exactly, into a coverage buffer over its box within the mask, reserved while it is used, and unites it into the mask as a + b − ab; the pixels of its box are charged as cells for the union beside what the scan charges.
  private unite(flat: FlatPath, mask: Mask): void {
    const { memory, charges } = this.surface;
    const band = intersectBounds(pixelBounds(pathBounds(flat)), mask.bounds);
    const pixels = bandPixels(band);
    if (pixels === 0) {
      return;
    }
    charges.cells(pixels);
    memory.withBytes(pixels, () => {
      const coverage = new Uint8Array(pixels);
      chargedScan(this.surface, flat, band, coverage, 'overlapping');
      const stride = mask.bounds.right - mask.bounds.left;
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
    // The outlines kept, by the program they were read from and by font and glyph index, so that an outline the outline cache dropped and read again from the same program while the clip is built is kept and reserved once, as one the cache still held is, whatever the cache's size, while one read from a program an edit put in place is kept apart from those read before it, though a path the cache still held from before the edit comes under the new program's key and so stands for the outline read before the edit, as a call may reuse what it read before an edit made during it; and the paths reserved, so that a path the cache still gives for a font whose program changed is reserved once too.
    const outlines = new Map<string | Uint8Array | undefined, Map<string, GlyphShape>>();
    const reserved = new Set<GlyphPath>();
    let recorded = 0;
    for (const glyph of node.glyphs) {
      const looked = this.text.shape(glyph);
      // The program is the one the glyph was just read from, and the font and glyph index are the outline cache's key.
      const program = looked.kind === 'outline' ? looked.source() : undefined;
      const key = looked.kind === 'outline' ? `${glyph.font.key}#${String(looked.glyph)}` : undefined;
      const fromProgram = key === undefined ? undefined : outlines.get(program);
      const known = key === undefined ? undefined : fromProgram?.get(key);
      const shape = known ?? looked;
      keep(shape);
      if (shape.kind === 'outline' && known === undefined && key !== undefined) {
        if (!reserved.has(shape.path)) {
          held.reserve(pathBytes(shape.path) + KEPT_OUTLINE_BYTES);
          reserved.add(shape.path);
        }
        if (fromProgram === undefined) {
          outlines.set(program, new Map([[key, shape]]));
        } else {
          fromProgram.set(key, shape);
        }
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
