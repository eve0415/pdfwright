import type {
  DrawClip,
  DrawEvent,
  DrawGlyph,
  DrawGlyphs,
  DrawShape,
  GraphicsState,
  InterpretControl,
  LineStyle,
  PaintEvent,
} from '../../content/interpreter.ts';
import type { RawPath } from '../../content/rawPath.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { GlyphOutline } from '../../font/fontFile/parseOpenTypeFont.ts';
import type { FontProvider, MissingFontReason } from '../../font/glyph/fontProvider.ts';
import type { PdfReference } from '../../object/pdfObject.ts';
import type { HeldBytes } from '../../operation/heldBytes.ts';
import type {
  PagePaint,
  PaintColorSpace,
  PaintColour,
  PaintCommon,
  PaintExtension,
  PaintFields,
  PaintMarkedContent,
  PaintOperation,
  PaintSource,
  PaintWalk,
  PaintWalkHandle,
  WalkPaintsOptions,
} from './walkPaints.ts';

import { CLIP_COPY_GLYPH_POINTS, DRAWN_CLIP_PATH_BYTES, DRAWN_CLIP_PATHS, drawGlyphAt, ownPaintAlpha, paintOverprint } from '../../content/interpreter.ts';
import { GLYPH_SPACE, multiply, transformPoint } from '../../content/matrix.ts';
import { PATH_CLOSE, PATH_CURVE, PATH_LINE } from '../../content/rawPath.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { FontProviderError } from '../../font/glyph/fontProvider.ts';
import { GLYPH_OUTLINE_HELD } from '../../font/glyph/glyphOutlineCache.ts';

import { DEFAULT_MAX_PATH_POINTS, PaintGlyphOutlines } from './paintGlyphOutlines.ts';
import { runPaintWalk } from './walkPaints.ts';

/**
 * What a held-bytes ledger with a bound counts for the walk's copy of each clipping path the content interpreter keeps, beside its count of the interpreter's own (InterpretOptions `kept.clipCopies`), from the node's clip event until Q or the end of its stream drops the node, and for the area node of each tiling pattern's paint, under `The tiling areas`, while a cell may still take it as its parent.
 * `node`, 640 bytes, is above the 481 to 599 bytes a node held with its frozen path object and its entries in the walk's maps of nodes and paths. `point`, 88 bytes, is above the 49 bytes a point of a path held in its frozen array of coordinates, where V8 keeps each coordinate that is not an integer as a number of its own, 24 bytes with its slot, and its segment letter; and above a quarter of the 274 bytes a glyph of a text clip held with its frozen matrix, its font, codes and position flag, which the interpreter counts as CLIP_COPY_GLYPH_POINTS points, four.
 * Measured on Node 26 as heap used plus ArrayBuffers after a forced collection, at a fill under 100 to 4,000 nested clips of 1 to 256 points or glyphs each, under a matrix of fractional entries, less what the content interpretation alone held there.
 */
const CLIP_COPY = { node: 640, point: 88 } as const;

/** What a held-bytes ledger with a bound counts, under `The text glyphs`, for each glyph of a text paint the walk copies, from the paint until the next paint event: the figure of a glyph of a text clip, four points of 88 bytes, 352, above the 274 bytes such a glyph held beyond what the content interpreter counts of it, measured on Node 26 as heap used plus ArrayBuffers after a forced collection, at a text paint of 1,000 to 100,000 glyphs under a matrix of fractional entries. */
const TEXT_GLYPH_BYTES = CLIP_COPY.point * CLIP_COPY_GLYPH_POINTS;

/** The options of `walkPaints` but `forms`, with the bound on the points the walk reports; an option outside its type throws InvalidArgumentError. */
export interface WalkGeometryOptions extends Omit<WalkPaintsOptions, 'forms'> {
  /** The points of the paths the walk reports over the page, of paints and of clipping paths, counting a path in a form, tiling pattern cell, Type 3 glyph procedure, soft-mask group or annotation appearance each time it is drawn, a clipping path once, when its event is given, and a path that paints or clipping paths share once, and under `glyphOutlines: 'read'` the points of a glyph's outline each time a glyph is given it; past it ResourceLimitError `max-path-points` is thrown before the path is projected (CWE-770). One path holds at most 1,048,576 points whatever this is, past which ResourceLimitError `path-points` is thrown, as `renderPage` throws it. Default 16,777,216. */
  readonly maxPathPoints?: number;
  /**
   * `none`, the default, leaves each glyph's `outline` undefined and reads no font program; `read` gives each glyph of a text paint or text clip its outline (`PaintGlyphOutline`), read from its font's program as `renderPage` reads it to draw the glyph.
   * Each outline given counts its points against `maxPathPoints` and is charged 16 processed bytes a point, each time a glyph is given it, as `renderPage` charges each glyph it draws; reading an outline is charged as `renderPage` charges it. The fill and the stroke of text in render mode 2 or 6 share their glyphs, so they count and are charged once.
   */
  readonly glyphOutlines?: 'none' | 'read';
  /** Under `glyphOutlines: 'read'`, gives a font program for a font whose own program cannot be drawn, called once per font key and request, as `renderPage`'s `fontProvider`; what it throws propagates from the walk unchanged. */
  readonly fontProvider?: FontProvider;
  /** Under `glyphOutlines: 'read'`, the most bytes the decoded font programs the call holds may count, as `renderPage`'s `maxFontBytes`, by default 25,165,824 (24 MiB); a program that alone counts more is not kept, and its glyphs' outlines are unavailable for `not-kept`. */
  readonly maxFontBytes?: number;
}

/**
 * A path a fill or stroke paints, in the page's default user space (ISO 32000-1:2008, 8.5.2.1, Table 59).
 * `segments` holds one letter for each segment: `m` begins a subpath at one point, `l` draws a line to one point, `c` a cubic Bézier curve through two control points to an end point, three points in all, and `h` closes the subpath, taking no point. `v` and `y` are given as `c` with the control point they omit written out, and `re` as `m l l l h`. A subpath is closed exactly when it ends in `h`, as `h`, `re`, `s`, `b` and `b*` close it; a fill closes an open subpath without marking it.
 * `points` holds the segments' points in order, x then y, mapped from user space by the transformation matrix at the path's first segment (8.3.4).
 */
export interface PaintPath {
  readonly segments: string;
  readonly points: ReadonlyArray<number>;
  /** The fill rule of the painting operator (8.5.3.3, Table 60): `even-odd` for `f*`, `B*` and `b*`, and `nonzero` for every other, strokes among them. */
  readonly rule: 'nonzero' | 'even-odd';
}

/** The line parameters a stroke is painted with (ISO 32000-1:2008, 8.4.3, Tables 52, 54 and 55), in user space, which the paint's `transform` maps to the page: as `w`, `J`, `j`, `M` and `d`, or a graphics state parameter dictionary's `LW`, `LC`, `LJ`, `ML` and `D`, last set them. */
export interface PaintLine {
  readonly width: number;
  readonly cap: 'butt' | 'round' | 'projecting-square';
  readonly join: 'miter' | 'round' | 'bevel';
  readonly miterLimit: number;
  /** The lengths of the dashes and gaps, empty for a solid line (8.4.3.6). */
  readonly dash: ReadonlyArray<number>;
  readonly dashPhase: number;
}

/**
 * A glyph a text paint draws or a text clip adds: `matrix` maps its glyph space, 1,000 units to the text space unit, to the page's default user space, the product of that scaling and the text rendering matrix Trm (ISO 32000-1:2008, 9.2.4 and 9.4.4), which in vertical writing first moves the glyph's origin 0 to the text position, its origin 1, by the negative of the position vector the font gives (9.7.4.3); `font` is the key `listFonts` gives the font.
 * The glyph is named as the font dictionary names it, without reading the font program: `code` is the character code as a big-endian number; `cid` is the CID a Type 0 font's CMap selects (9.7.6), undefined for a simple font; `gid` is the glyph index a CIDFontType2 font's CIDToGIDMap gives the CID (9.7.4.2), undefined for every other font.
 * `positionKnown` is false after a glyph whose displacement is unknown or a string its font could not split, until a text-positioning operator sets the position again; `matrix` then places the glyph where the position was last known.
 * `outline` is the glyph's outline under `WalkGeometryOptions.glyphOutlines: 'read'`, and undefined under `none`, the default, where a caller treats the area of a text clip as unknown.
 */
export interface PaintGlyph {
  readonly font: string;
  readonly code: number;
  readonly cid: number | undefined;
  readonly gid: number | undefined;
  readonly matrix: readonly [number, number, number, number, number, number];
  readonly positionKnown: boolean;
  readonly outline: PaintGlyphOutline | undefined;
}

/**
 * A glyph's outline as `walkGeometry` reads it under `glyphOutlines: 'read'`, from the program `renderPage` draws the glyph from:
 * - `outline`: `path`, the outline in glyph space, 1,000 units to the text space unit (ISO 32000-1:2008, 9.2.4), which the glyph's `matrix` maps to the page, filled with the nonzero winding number rule (9.2.3), in the encoding `GlyphOutline` gives: TrueType outlines keep their quadratic curves (`q`), and a glyph with no contour, such as a space, has empty `segments` and `points`; `glyph`, the glyph's index in the program; and `program`, `embedded` for the program the font embeds, `provided` for the one `fontProvider` gave.
 * - `unavailable`: where `renderPage` draws a box in place of the glyph, with `reason`: a MissingFontReason the font's program cannot be drawn for, with no program from `fontProvider` that can, `cid-unknown` for a code of a text paint whose CID depends on a predefined CMap that was not supplied, which leaves a text clip without glyphs, `not-kept` for a program that does not fit `maxFontBytes`, or `outline-limit` for an outline past 65,536 points, 16,384 contours or a TrueType composite's limits on components and depth.
 * A glyph whose outline is unavailable adds no warning and leaves the walk `complete`: the paints are those of `walkPaints`, and the reason is on the glyph.
 * Values are frozen. The outline cache keeps each outline with its `path` while it holds it, at most 4 MiB counted, outlines and copies together, under the font and its glyph index, so the glyphs one font gives the same glyph share one value and one `path` (`toBe`) while the cache keeps it; one read again after the cache dropped it, or in another font that embeds the same program, is another value, and one that does not fit the cache with its copy, of more than about 51,000 points, is read again, charged again, at each use.
 */
export type PaintGlyphOutline =
  | { readonly kind: 'outline'; readonly path: GlyphOutline; readonly glyph: number; readonly program: 'embedded' | 'provided' }
  | { readonly kind: 'unavailable'; readonly reason: MissingFontReason | 'cid-unknown' | 'not-kept' | 'outline-limit' };

/**
 * A clipping path, linked to the clip it intersects (ISO 32000-1:2008, 8.5.4): the clip in force is the intersection of a node and its parents, read through `parent`, the outermost last.
 * `kind` says what made it:
 * - `path`: a path `W` or `W*` made, with `path` its points and the rule of `W` or `W*` (8.5.4);
 * - `bbox`: the BBox of a form (8.10.1), tiling pattern cell (8.7.3.1, Table 75), soft-mask group (11.6.5.2) or annotation appearance (12.5.5), under the matrix that maps it to the page, as `path`;
 * - `glyphs`: the glyphs a text object showed in render modes 4 to 7, at its `ET` (9.3.6), with `glyphs`; text in a Type 3 font adds none, since only mode 3 has any effect on it;
 * - `pattern-fill` and `pattern-stroke`: the area a path painted in a tiling pattern's colour fills or strokes, with `path`, and `line` for a stroke: the area the pattern's cell is repeated over (8.7.3.1). The node of the cell's BBox takes it as its parent, so the cell's paints carry it and the clip in force at the paint.
 * `path` is undefined for a `glyphs` node and where a point of the path is not finite in page space; `glyphs` is undefined for every other kind, where a glyph's matrix is not finite, and where the text object showed a string in those modes whose glyphs are not known, for want of a font, or of an Encoding CMap that splits it into codes, so that the glyphs of its other strings would give a smaller clip than the page's; `line` is undefined but for `pattern-stroke`.
 * Nodes are frozen and shared: each paint under a clip carries the same object, and `id` numbers the nodes of a walk from 0 in the order they are given. A form drawn twice gives two nodes for its BBox.
 */
export interface PaintClip {
  readonly id: number;
  readonly kind: 'path' | 'bbox' | 'glyphs' | 'pattern-fill' | 'pattern-stroke';
  readonly path: PaintPath | undefined;
  readonly line: PaintLine | undefined;
  readonly glyphs: ReadonlyArray<PaintGlyph> | undefined;
  readonly parent: PaintClip | undefined;
}

/**
 * The event of a clip node, given where the node is made: a path `W` or `W*` made after the paints of the operator ending the path, as 8.5.4 sets the clip after painting, and alone for `n`; a BBox as the first event of the stream it clips; a text clip at `ET`; and the area of a tiling pattern's paint before the paints of its cell. The fill and the stroke of `B`, `B*`, `b` and `b*` keep their order, fill first, whichever is in a tiling pattern's colour: the area takes that operation's place with the same `path` object, so a `pattern-fill` node comes before the stroke and a `pattern-stroke` node after the fill.
 * `sources`, `markedContent`, `optionalContentGroups` and `transform` are those a paint there would carry: for a BBox, one inside the stream it clips, so that the groups of a form's OC entry (8.11.3.3) and the form's Matrix are in them, and for the area of a tiling pattern's paint, those of that paint. `transform` is undefined where the matrix is not finite, with a `bad-operands` warning unless the node is given without its path or glyphs, whose warning stands for both. `hidden` says whether optional content hides the content around it; the clip applies either way (ISO 32000-1:2008, 8.11.3.1).
 */
export interface GeometryClip {
  readonly operation: 'clip';
  readonly clip: PaintClip;
  readonly sources: ReadonlyArray<PaintSource>;
  readonly markedContent: ReadonlyArray<PaintMarkedContent>;
  readonly optionalContentGroups: ReadonlyArray<PdfReference>;
  readonly transform: PaintCommon['transform'];
  readonly hidden: boolean;
}

/**
 * A transparency group XObject a paint is drawn in (ISO 32000-1:2008, 11.6.6): `reference` names the form XObject, undefined where it is not an indirect object; `isolated` and `knockout` are its group attributes I and K (Table 147); `alpha` and `blendMode` are the nonstroking alpha constant and blend mode in force where it is drawn, which composite the group as a whole (11.6.4.4) and are not folded into those of any group around it; `clip` is the innermost node of the clip in force where it is drawn, which the node of its BBox takes as its parent.
 * One frozen object is made for each draw of a group and shared by every paint of that draw, so two draws of one form give two objects.
 */
export interface PaintTransparencyGroup {
  readonly reference: PdfReference | undefined;
  readonly alpha: number;
  readonly isolated: boolean;
  readonly knockout: boolean;
  readonly blendMode: string;
  readonly clip: PaintClip | undefined;
}

/**
 * A draw of a tiling pattern's cell a paint is in, as the paint that draws the cell, which is no paint of its own (ISO 32000-1:2008, 8.7.3.1): `alphaConstant`, its alpha constant, `CA` for a stroke and `ca` for any other, which composites the cell as an implicit non-isolated group (11.6.7); `overprint`, whether it overprints (8.6.7), where the cell's own paints start from the state of its parent content stream; and `fill`, where it is the stroke of `B`, `B*`, `b` or `b*`, or of text in render mode 2 or 6, and the fill of that operator is a paint, the `sequence` of that fill, with which it composites as one object (11.7.4.4), and undefined for any other.
 * One frozen object is made for each draw of a cell and shared by every paint of that draw.
 */
export interface PaintCell {
  readonly alphaConstant: number;
  readonly overprint: boolean;
  readonly fill: number | undefined;
}

/**
 * A paint with its geometry: `path` for a `fill` or `stroke`, undefined for every other operation, where a point of the path is not finite in page space, and, with no warning, where the painting operator has no current path to paint (ISO 32000-1:2008, 8.5.3); `line` for a `stroke` or `text-stroke`, undefined for every other operation; `clip`, the innermost node of the clip in force, undefined where nothing clips the paint.
 * `image`, for an `image` or `image-mask` paint, is the image XObject it draws, whose samples `LoadedDocument.imageRows` reads; undefined for an inline image (8.9.7) and for every other operation.
 * `imageSubstitute`, for an `image` paint, inline or not, is how the Default colour spaces of the resource dictionaries around it replace the device space its samples are in, or the one that is the base of their Indexed space or the alternate of their Separation or DeviceN space (8.6.5.6): the ICCBased space every dictionary gives; `unknown` where they give different ones, one that is not ICCBased or cannot be read, or a dictionary repeats a key, where a paint in that device space is `unknown` with `default-colour-space`; and undefined where nothing replaces it, for an image in another space, and for every other operation.
 * `transparencyGroups` holds the transparency groups the paint is drawn in, outermost first, empty outside any group; the paint's `alpha` is the product of its own alpha constant and theirs. A soft mask's group is drawn in a context of its own (11.6.5.2), so its paints start with none. A tiling pattern's cell carries those of the paint that draws it, and its paints' `alpha` also carries that paint's alpha constant, and their `blendMode` that paint's blend mode where it is not Normal and none of the groups the cell is drawn in has one other than Normal, even where a group the cell draws has one, since the cell is composited with them as an implicit non-isolated group that no entry gives (11.6.7). The arrays are frozen and shared by the paints drawn in the same draws.
 * `cells` holds the draws of tiling pattern cells the paint is in, outermost first, empty outside any cell, each as the paint that draws the cell (`PaintCell`); a soft mask's group starts with none here too. The arrays are frozen and shared as those of `transparencyGroups` are.
 * `fullTintAlternate`, for a paint whose colour space is Separation, or Indexed over a Separation base (ISO 32000-1:2008, 8.6.6.3), is the colour the space's tint transform gives in its alternate space at tint 1.0 (8.6.6.4), resolved as `PaintColour.alternate` is, whatever tint the paint is painted at; undefined for every other space, for the colorants All and None, where the walk resolves no alternate colour at the painted tint or the transform cannot be evaluated at 1.0, for an image and a shading, whose colour the walk does not resolve, and for text in a Type 3 font, whose colour its glyph procedures give. It is evaluated beside the first alternate colour resolved in the space under each resource chain, so that it reads nothing the walk does not, and the paints in that space share the frozen object.
 * `alphaConstant` is the paint's own alpha constant (11.6.4.4), `CA` for a `stroke` or `text-stroke` and `ca` for every other operation, as gs last set it (8.4.5, Table 58), 1 for an annotation without an appearance: `alpha` without the alphas of `transparencyGroups`. A tiling cell's paint's `alpha` also carries the alpha constant of the paint that draws the cell, which `cells` gives.
 * `glyphs`, for a `text-fill` or `text-stroke` paint, holds the glyphs the string draws, in the order it shows them, and is empty for a string its font could not split; undefined for text in a Type 3 font, whose glyph procedures give its paints (9.6.5), for every other operation, and where the matrix of a glyph is not finite.
 * The fill and the stroke of `B`, `B*`, `b` and `b*` are given one after the other, fill first, with the same `path` object, and those of text in render mode 2 or 6 with the same `glyphs` array. Where one of them is in a tiling pattern's colour, its area is given as a `pattern-fill` or `pattern-stroke` clip node with that path object in its place, and a stroke's cell names the fill's `sequence` in `cells`, for text too, which gives no area.
 */
export type GeometryPaint = PagePaint & {
  readonly path: PaintPath | undefined;
  readonly line: PaintLine | undefined;
  readonly clip: PaintClip | undefined;
  readonly image: PdfReference | undefined;
  readonly imageSubstitute: PaintColorSpace | 'unknown' | undefined;
  readonly transparencyGroups: ReadonlyArray<PaintTransparencyGroup>;
  readonly cells: ReadonlyArray<PaintCell>;
  readonly fullTintAlternate: PaintColour | undefined;
  readonly alphaConstant: number;
  readonly glyphs: ReadonlyArray<PaintGlyph> | undefined;
};

interface Geometry {
  readonly path: PaintPath | undefined;
  readonly line: PaintLine | undefined;
  readonly clip: PaintClip | undefined;
  readonly image: PdfReference | undefined;
  readonly imageSubstitute: PaintColorSpace | 'unknown' | undefined;
  readonly transparencyGroups: ReadonlyArray<PaintTransparencyGroup>;
  readonly cells: ReadonlyArray<PaintCell>;
  readonly fullTintAlternate: PaintColour | undefined;
  readonly alphaConstant: number;
  readonly glyphs: ReadonlyArray<PaintGlyph> | undefined;
}

// The transparency groups and the tiling cells content is drawn in.
type Enclosing = Pick<Geometry, 'transparencyGroups' | 'cells'>;

const NOT_ENCLOSED: Enclosing = { transparencyGroups: Object.freeze([]), cells: Object.freeze([]) };

const finiteMatrix = (matrix: ReadonlyArray<number>): boolean => matrix.every(value => Number.isFinite(value));

const CAPS = ['butt', 'round', 'projecting-square'] as const satisfies ReadonlyArray<PaintLine['cap']>;
const JOINS = ['miter', 'round', 'bevel'] as const satisfies ReadonlyArray<PaintLine['join']>;

// The letter of each segment code, as ASCII.
const LETTER_M = 0x6d;
const LETTER_L = 0x6c;
const LETTER_C = 0x63;
const LETTER_H = 0x68;
const ascii = new TextDecoder();

const letter = (verb: number | undefined): number =>
  verb === PATH_LINE ? LETTER_L : verb === PATH_CURVE ? LETTER_C : verb === PATH_CLOSE ? LETTER_H : LETTER_M;

// The paths, line styles and clips of one walk's paints, and the events of its clip nodes.
class GeometryProjection implements PaintFields<Geometry> {
  private readonly maxPathPoints: number;
  private readonly walk: PaintWalkHandle<GeometryClip>;
  private reported = 0;
  // The projection of each path the interpreter keeps under each rule, undefined where a point is not finite, so that the paints and clips of one path share it and count it once, whatever paths come between them.
  private readonly projections = new WeakMap<RawPath, Map<PaintPath['rule'], PaintPath | undefined>>();
  private readonly lines = new WeakMap<LineStyle, PaintLine>();
  // The interpreter gives each `w`, `J`, `j`, `M` and `gs` a new LineStyle holding the dash array `d` or `D` last set, which is copied once.
  private readonly dashes = new WeakMap<ReadonlyArray<number>, ReadonlyArray<number>>();
  private readonly nodes = new WeakMap<DrawClip, PaintClip>();
  private nextId = 0;
  // The paint events that can still begin a cell: the paint whose cell is being drawn, for each one open, the outermost first, and the latest paint, with the area nodes made for their spaces in a tiling pattern's colour and the bytes held for those, so that a cell finds the paint it is drawn for. Any other paint is dropped, since its clip in force may be one Q has dropped since.
  private readonly paints: Array<PaintEvent> = [];
  private readonly areas: Array<Map<number, PaintClip> | undefined> = [];
  private readonly areaBytes: Array<number> = [];
  private readonly areasHeld: HeldCount | undefined;
  // For each cell or soft-mask group being drawn, the paints its paint found, and the node a clip with no parent there intersects: for a cell, its paint's area or clip; for a soft-mask group, none, as it is drawn in a context of its own (11.6.5.2).
  private readonly cellPaints: Array<number> = [];
  private readonly roots: Array<PaintClip | undefined> = [];
  // The transparency groups and cells of each group, cell and soft-mask group being drawn, the innermost last, and those of the paints in each state a group or cell starts, which the interpreter gives a compositing object of its own; a paint is given at its event's state, since a Type 3 text paint can be given after the group it is shown in ends.
  private readonly chains: Array<Enclosing> = [];
  private readonly groupChains = new WeakMap<GraphicsState['group'], Enclosing>();
  // The event whose fill was given last and the sequence of that fill, for the cell of the stroke the event also paints.
  private filled: PaintEvent | undefined;
  private filledSequence = 0;
  private readonly references = new WeakMap<PdfReference, PdfReference>();
  // The glyphs of the current paint event's show, which the fill and the stroke of render modes 2 and 6 share, given one after the other, dropped at the next paint event, and the bytes held for them.
  private shown: { readonly of: DrawGlyphs; readonly glyphs: ReadonlyArray<PaintGlyph> | undefined; readonly bytes: number } | undefined;
  private readonly glyphsHeld: HeldCount | undefined;
  // Under glyphOutlines `read`, the reader of the glyphs' outlines, and the outline copies text clips were given, each counted once until the walk ends.
  private readonly outlines: PaintGlyphOutlines | undefined;
  private readonly clipOutlines = new WeakSet<GlyphOutline>();
  private readonly clipOutlinesHeld: HeldCount | undefined;

  constructor(maxPathPoints: number, walk: PaintWalkHandle<GeometryClip>, outlines?: (walk: PaintWalkHandle<GeometryClip>) => PaintGlyphOutlines) {
    this.maxPathPoints = maxPathPoints;
    this.walk = walk;
    this.areasHeld = walk.account('The tiling areas');
    this.glyphsHeld = walk.account('The text glyphs');
    this.outlines = outlines?.(walk);
    this.clipOutlinesHeld = outlines === undefined ? undefined : walk.account('The text clip outlines');
  }

  fields(
    operation: PaintOperation,
    event: PaintEvent | undefined,
    shape: DrawShape | undefined,
    sequence: number,
    transform: PaintCommon['transform'],
    owner: number,
  ): Geometry {
    const clip = event === undefined ? undefined : this.clipOf(event.state.drawClip);
    const pathed = (operation === 'fill' || operation === 'stroke') && shape?.kind === 'path';
    const lined = (operation === 'stroke' || operation === 'text-stroke') && event !== undefined;
    const path = pathed ? this.project(shape.path, shape.rule) : undefined;
    // A paint without a transform was reported as such already; another whose path leaves the finite numbers is reported here.
    if (pathed && path === undefined && transform !== undefined) {
      this.walk.damaged(`paint ${String(sequence)} is reported without its path: a point of it is not finite in page space`);
    }
    const image = (operation === 'image' || operation === 'image-mask') && shape?.kind === 'image' ? this.reference(shape.reference) : undefined;
    const { transparencyGroups, cells } = (event === undefined ? this.chains.at(-1) : this.groupChains.get(event.state.group)) ?? NOT_ENCLOSED;
    if (operation === 'fill' || operation === 'text-fill') {
      this.filled = event;
      this.filledSequence = sequence;
    }
    const texted = (operation === 'text-fill' || operation === 'text-stroke') && shape?.kind === 'glyphs';
    const glyphs = texted ? this.shownGlyphs(shape.glyphs) : undefined;
    if (texted && glyphs === undefined && transform !== undefined) {
      this.walk.damaged(`paint ${String(sequence)} is reported without its glyphs: the matrix of one is not finite`);
    }
    return {
      path,
      line: lined ? this.line(event.state.line) : undefined,
      clip,
      image,
      imageSubstitute: operation === 'image' && event !== undefined ? this.walk.imageSubstitute(event) : undefined,
      transparencyGroups,
      cells,
      fullTintAlternate: event === undefined ? undefined : this.walk.fullTintAlternate(event, owner),
      alphaConstant: event === undefined ? 1 : ownPaintAlpha(event, owner),
      glyphs,
    };
  }

  // The glyphs a text paint draws, each placed as drawGlyphAt places it for the renderer, made once for the fill and the stroke of one show.
  private shownGlyphs(of: DrawGlyphs): ReadonlyArray<PaintGlyph> | undefined {
    if (this.shown?.of !== of) {
      this.dropShown();
      // Counted before the copies are made, with each outline copy they hold once as it is given, and given back at once where a glyph's matrix is not finite.
      let bytes = of.shown.glyphs.length * TEXT_GLYPH_BYTES;
      this.glyphsHeld?.reserve(bytes);
      const copies = new Set<GlyphOutline>();
      const glyphs = this.glyphs(
        of.shown.glyphs.length,
        index => drawGlyphAt(of, index),
        (kept, copyBytes) => {
          if (kept === undefined || !copies.has(kept)) {
            if (kept !== undefined) {
              copies.add(kept);
            }
            this.glyphsHeld?.reserve(copyBytes);
            bytes += copyBytes;
          }
        },
      );
      if (glyphs === undefined) {
        this.glyphsHeld?.release(bytes);
      }
      this.shown = { of, glyphs, bytes: glyphs === undefined ? 0 : bytes };
    }
    return this.shown.glyphs;
  }

  private dropShown(): void {
    this.glyphsHeld?.release(this.shown?.bytes ?? 0);
    this.shown = undefined;
  }

  // A frozen copy of a reference the interpreter read, made once for each.
  private reference(reference: PdfReference | undefined): PdfReference | undefined {
    if (reference === undefined) {
      return undefined;
    }
    let copy = this.references.get(reference);
    if (copy === undefined) {
      copy = Object.freeze({ kind: 'reference', objectNumber: reference.objectNumber, generation: reference.generation });
      this.references.set(reference, copy);
    }
    return copy;
  }

  paint(event: PaintEvent): void {
    this.dropShown();
    this.truncate(this.cellPaints.at(-1) ?? 0);
    this.paints.push(event);
    this.areas.push(undefined);
    this.areaBytes.push(0);
  }

  // Keeps the first `length` paints, giving back what the area nodes of the others hold.
  private truncate(length: number): void {
    for (let at = length; at < this.paints.length; at++) {
      this.areasHeld?.release(this.areaBytes[at] ?? 0);
    }
    this.paints.length = this.areas.length = this.areaBytes.length = Math.min(this.paints.length, length);
  }

  // 8.7.3.1: a tiling pattern paints by replicating its cell over the area the path encloses, or its stroke covers, which is reported as a clip node, the cell's BBox node's parent.
  cells(event: PaintEvent, operation: PaintOperation, owner: number, shape: DrawShape | undefined): InterpretControl {
    if ((operation !== 'fill' && operation !== 'stroke') || shape?.kind !== 'path') {
      return undefined;
    }
    // The node's copy of the path in page space, counted before it is made.
    const bytes = CLIP_COPY.node + CLIP_COPY.point * (shape.path.points.length / 2);
    this.areasHeld?.reserve(bytes);
    const node = this.node(
      operation === 'fill' ? 'pattern-fill' : 'pattern-stroke',
      this.project(shape.path, shape.rule),
      operation === 'stroke' ? this.line(event.state.line) : undefined,
      undefined,
      this.clipOf(event.state.drawClip),
    );
    if (this.paints.at(-1) === event) {
      const areas = this.areas.at(-1) ?? new Map<number, PaintClip>();
      areas.set(owner, node);
      this.areas[this.areas.length - 1] = areas;
      this.areaBytes[this.areaBytes.length - 1] = (this.areaBytes.at(-1) ?? 0) + bytes;
    }
    return this.report(node, event, event.state.ctm);
  }

  // Gives the event of a clip node made where `event` happened, under `ctm`.
  private report(clip: PaintClip, event: PaintEvent | Extract<DrawEvent, { readonly kind: 'clip' }>, ctm: GraphicsState['ctm']): InterpretControl {
    const { context, markedContent, optionalContentValues, hidden } = event;
    const { sources } = context;
    const transform = this.walk.transform(sources, ctm);
    if (transform === undefined && (clip.path !== undefined || clip.glyphs !== undefined)) {
      this.walk.damaged(`clip ${String(clip.id)} is reported without its transform: ${this.walk.notFinite(sources)} is not finite`);
    }
    return this.walk.report(sources.length, () => ({
      operation: 'clip',
      clip,
      sources: this.walk.sources(sources),
      markedContent: this.walk.markedContent(markedContent),
      optionalContentGroups: this.walk.optionalContentGroups(markedContent, optionalContentValues),
      transform,
      hidden,
    }));
  }

  readonly draw = (event: DrawEvent): InterpretControl => {
    switch (event.kind) {
      case 'clip': {
        // A clip made after the latest paint, a form's BBox among them, may follow a Q that dropped the paint's clip in force.
        this.truncate(this.cellPaints.at(-1) ?? 0);
        return this.report(this.nodeOf(event.clip), event, event.ctm);
      }
      // The interpreter draws a cell once, clipped by its BBox alone, and the paint's clip bounds where it is repeated; here the cell's clips intersect the paint's area or, without one, the paint's clip, so that a cell's paints carry the clip in force on the page.
      case 'begin-tiling': {
        const at = this.paints.length - 1;
        const paint = this.paints[at];
        this.roots.push(this.areas[at]?.get(event.space) ?? (paint === undefined ? undefined : this.clipOf(paint.state.drawClip)));
        this.cellPaints.push(this.paints.length);
        // The cell is drawn right after its paint, in the groups that paint is drawn in. A fill of the paint's own event is that of the operator whose stroke draws the cell, since a fill in a tiling pattern's colour is not given.
        const { transparencyGroups, cells } = this.chains.at(-1) ?? NOT_ENCLOSED;
        const entry: PaintCell = Object.freeze({
          alphaConstant: event.alpha,
          overprint: paint !== undefined && paintOverprint(paint, event.space),
          fill: paint !== undefined && this.filled === paint ? this.filledSequence : undefined,
        });
        const chain = { transparencyGroups, cells: Object.freeze([...cells, entry]) };
        this.chains.push(chain);
        this.groupChains.set(event.state.group, chain);
        return undefined;
      }
      // ISO 32000-1:2008, 11.6.6: the group's paints are composited in it, and it with its alpha constant and blend mode into the groups around it. Its BBox node is made at its clip event inside the group, after this one, so the entry takes the clip it intersects, made before.
      case 'begin-group': {
        const entry: PaintTransparencyGroup = Object.freeze({
          reference: this.reference(event.reference),
          alpha: event.alpha,
          isolated: event.isolated,
          knockout: event.knockout,
          blendMode: event.blendMode,
          clip: this.clipOf(event.clip),
        });
        const { transparencyGroups, cells } = this.chains.at(-1) ?? NOT_ENCLOSED;
        const chain = { transparencyGroups: Object.freeze([...transparencyGroups, entry]), cells };
        this.chains.push(chain);
        this.groupChains.set(event.state.group, chain);
        return undefined;
      }
      case 'end-group': {
        this.chains.pop();
        return undefined;
      }
      case 'end-tiling': {
        this.roots.pop();
        this.truncate(this.cellPaints.pop() ?? 0);
        this.chains.pop();
        return undefined;
      }
      case 'begin-soft-mask': {
        // The group is drawn at gs, and its paints never read the latest paint, whose clip in force may be one Q has dropped since.
        this.truncate(this.cellPaints.at(-1) ?? 0);
        this.roots.push(undefined);
        this.cellPaints.push(this.paints.length);
        this.chains.push(NOT_ENCLOSED);
        return undefined;
      }
      case 'end-soft-mask': {
        this.roots.pop();
        this.truncate(this.cellPaints.pop() ?? 0);
        this.chains.pop();
        return undefined;
      }
      default: {
        return undefined;
      }
    }
  };

  // The node of the clip in force, where a clip of no node is the clip a cell's or soft-mask group's paints start from.
  private clipOf(clip: DrawClip | undefined): PaintClip | undefined {
    return clip === undefined ? this.roots.at(-1) : this.nodeOf(clip);
  }

  // The node of an interpreter clip, made at its clip event, which comes before any paint or clip under it.
  private nodeOf(clip: DrawClip): PaintClip {
    let node = this.nodes.get(clip);
    if (node === undefined) {
      const parent = this.clipOf(clip.parent);
      node =
        clip.kind === 'path'
          ? this.node(clip.origin === 'bbox' ? 'bbox' : 'path', this.project(clip.path, clip.rule), undefined, undefined, parent)
          : this.node('glyphs', undefined, undefined, clip, parent);
      this.nodes.set(clip, node);
    }
    return node;
  }

  private node(
    kind: PaintClip['kind'],
    path: PaintPath | undefined,
    line: PaintLine | undefined,
    text: Extract<DrawClip, { readonly kind: 'glyphs' }> | undefined,
    parent: PaintClip | undefined,
  ): PaintClip {
    const id = this.nextId++;
    if (kind !== 'glyphs' && path === undefined) {
      this.walk.damaged(`clip ${String(id)} is reported without its path: a point of it is not finite in page space`);
    }
    let glyphs: ReadonlyArray<PaintGlyph> | undefined;
    if (text?.lost === true) {
      // 9.3.6: the outlines of the strings not read are in the clip too, so the glyphs read, or their outlines, would give a clip smaller than the page's.
      this.walk.damaged(`clip ${String(id)} is reported without its glyphs: its text object shows a string that cannot be read`, 'font-unreadable');
    } else if (text !== undefined) {
      // A node is kept until Q drops it, which the walk is not told of, so each outline copy a node holds is counted from the first node given it until the walk ends.
      glyphs = this.glyphs(
        text.glyphs.length,
        index => text.glyphs[index],
        (kept, bytes) => {
          if (kept === undefined || !this.clipOutlines.has(kept)) {
            if (kept !== undefined) {
              this.clipOutlines.add(kept);
            }
            this.clipOutlinesHeld?.reserve(bytes);
          }
        },
      );
      if (glyphs === undefined) {
        this.walk.damaged(`clip ${String(id)} is reported without its glyphs: the matrix of one is not finite`);
      }
    }
    return Object.freeze({ id, kind, path, line, glyphs, parent });
  }

  // ISO 32000-1:2008, 9.2.4 and 9.4.4: glyph space maps to text space by 1/1000, which Trm maps to the page.
  // Each glyph `at` gives is copied as it is read, so that the glyphs it gives are not all kept beside their copies; under glyphOutlines `read`, with its outline, whose public copy `hold` is given the bytes of before it is made (PaintGlyphOutlines `outline`).
  private glyphs(
    count: number,
    at: (index: number) => DrawGlyph | undefined,
    hold: (kept: GlyphOutline | undefined, bytes: number) => void,
  ): ReadonlyArray<PaintGlyph> | undefined {
    const { outlines } = this;
    outlines?.refresh();
    const glyphs: Array<PaintGlyph> = [];
    for (let index = 0; index < count; index++) {
      const drawn = at(index);
      if (drawn === undefined) {
        continue;
      }
      const { font, glyph, matrix, positionKnown } = drawn;
      const [a, b, c, d, e, f] = multiply(GLYPH_SPACE, matrix);
      if (!finiteMatrix([a, b, c, d, e, f])) {
        return undefined;
      }
      const outline = outlines?.outline(
        drawn,
        points => {
          this.count(points);
        },
        hold,
      );
      glyphs.push(
        Object.freeze({
          font: font.key,
          code: glyph.code,
          cid: glyph.cid,
          gid: glyph.gid,
          matrix: Object.freeze([a, b, c, d, e, f] as const),
          positionKnown,
          outline,
        }),
      );
    }
    return Object.freeze(glyphs);
  }

  private project(raw: RawPath, rule: PaintPath['rule']): PaintPath | undefined {
    let projected = this.projections.get(raw);
    if (projected?.has(rule) === true) {
      return projected.get(rule);
    }
    this.count(raw.points.length / 2);
    const { matrix, verbs } = raw;
    const points: Array<number> = Array.from({ length: raw.points.length }, () => 0);
    let finite = true;
    for (let at = 0; at < raw.points.length && finite; at += 2) {
      // ISO 32000-1:2008, 8.3.4: each point is mapped by the matrix at the path's first segment, which cm cannot change inside a path object (8.2).
      const [x, y] = transformPoint(matrix, raw.points[at] ?? Number.NaN, raw.points[at + 1] ?? Number.NaN);
      finite = Number.isFinite(x) && Number.isFinite(y);
      points[at] = x;
      points[at + 1] = y;
    }
    const path = finite ? Object.freeze({ segments: ascii.decode(verbs.map(verb => letter(verb))), points: Object.freeze(points), rule }) : undefined;
    if (projected === undefined) {
      projected = new Map();
      this.projections.set(raw, projected);
    }
    projected.set(rule, path);
    return path;
  }

  // Counts `points` of a path or glyph outline the walk reports against maxPathPoints, before they are mapped or given.
  private count(points: number): void {
    if (this.reported + points > this.maxPathPoints) {
      throw new ResourceLimitError(
        'max-path-points',
        `the paths and glyph outlines of the page have more than maxPathPoints (${String(this.maxPathPoints)}) points`,
      );
    }
    this.reported += points;
  }

  private line(style: LineStyle): PaintLine {
    let line = this.lines.get(style);
    if (line === undefined) {
      line = Object.freeze({
        width: style.width,
        cap: CAPS[style.cap] ?? 'butt',
        join: JOINS[style.join] ?? 'miter',
        miterLimit: style.miterLimit,
        dash: this.dash(style.dash),
        dashPhase: style.dashPhase,
      });
      this.lines.set(style, line);
    }
    return line;
  }

  private dash(lengths: ReadonlyArray<number>): ReadonlyArray<number> {
    let dash = this.dashes.get(lengths);
    if (dash === undefined) {
      dash = Object.freeze([...lengths]);
      this.dashes.set(lengths, dash);
    }
    return dash;
  }
}

/**
 * Walks the paints of a zero-based page as `walkPaints` does with `forms: 'every-draw'`, with the same paints, warnings and result but for what it gives without its geometry, and gives each paint its geometry (`GeometryPaint`): the path of each fill and stroke in the page's default user space, none where the painting operator has no current path, the line parameters of each stroke and glyph stroke, the clip in force, the image XObject each image and image mask draws, the transparency groups and the tiling pattern cells the paint is drawn in, the alternate colour at full tint of a Separation space, the paint's own alpha constant, and the glyphs each text paint draws, each with its matrix to the page, which the walk computes for every glyph of a text paint and does not charge, and, under `glyphOutlines: 'read'`, its outline.
 * `visit` is also given the event of each clip node (`GeometryClip`), which `paints` does not count: each path `W` or `W*` makes, each BBox of a form, tiling pattern cell, soft-mask group and annotation appearance, the glyphs of each text object in render modes 4 to 7 but those in a Type 3 font, which paint in mode 7 and add no clip (ISO 32000-1:2008, 9.3.6), and the area each path painted in a tiling pattern's colour fills or strokes, which is no paint (8.7.3.1). A cell's paints are given once for each paint that draws the pattern, at the cell's position mapped to the page, under the cell's BBox, the paint's area or, for a paint without a path such as text or an image mask, the paint's clip, and the clip in force at the paint; a soft-mask group's clips start from its BBox alone (11.6.5.2).
 * A paint whose path has a point that is not finite in page space, as products of finite `cm` operands can make it, or a glyph whose matrix is not, is given with `path: undefined` or `glyphs: undefined`, a `bad-operands` warning and `complete: false`, so no NaN or infinity reaches `visit`; where its `transform` is undefined, the warning walkPaints gives for that stands for both. A clip node whose path has such a point, or whose glyph has such a matrix, is given without its path or glyphs, with the same warning.
 * The clip node of a text object that shows a string in render modes 4 to 7 that cannot be read, since no font is set, the font cannot be read, or its Encoding CMap or one that CMap uses is not available or cannot be read, is given without glyphs, and so without outlines, with a `font-unreadable` warning and `complete: false`, so that a paint under it is not taken for one under no text clip; `walkPaints`, which gives no clips, neither warns of it nor is incomplete for it.
 * The walk reads what renderers read to draw paths and strokes, under the bounds `renderPage` gives its content interpretation at its default `keptStateScaleBytes`, so it can refuse a page that `walkPaints` reads: the dash arrays `d` sets count against the 65,536 colour values of `graphics-state-operands`; the clipping paths a page keeps at once count against 8,192, and their paths, text clip glyphs and the fonts of those glyphs against 4,718,592 bytes, a path at one byte a verb and 16 a point, past either of which it throws ResourceLimitError `clip-paths`; and the glyphs text in render modes 4 to 7 adds to clips count against 262,144 over the page, past which it throws ResourceLimitError `clip-glyphs`; and the optional content groups of a clip event, also where no paint is under them, count against the 1,000,000 entries of `optional-content-entries`. A clipping path of more than 65,536 segments, which `renderPage` keeps as its verbs alone, keeps its points here and counts them, so a page `renderPage` renders can end here with `clip-paths`.
 * Under a `maxHeldBytes`, the walk's copy of each clipping path kept is counted beside what the content interpreter counts of it, at 640 bytes and 88 for each point, a glyph of a text clip four points, until Q or the end of its stream drops it, and the area node of a tiling pattern's paint at the same figures, from the paint until the next paint or clip node after its cells, the end of the cell or soft-mask group the paint is drawn in, or the end of the walk. The glyphs of a text paint are counted at four points each, from the paint until the next paint event, before they are made.
 * Under `glyphOutlines: 'read'`, the outlines are read as `renderPage` reads them: the font programs are kept under `maxFontBytes`, `fontProvider` is asked for a font whose own program cannot be drawn, and the outline cache keeps 4 MiB counted of outlines with their public copies, the entries of 1,024 fonts, each with renderPage's charges. Under a `maxHeldBytes`, the outline cache is counted at 1.1 times what it counts, as `renderPage` counts it, the font programs as they count, each outline copy a text paint's glyphs hold once more at 320 bytes and 64 a point until the next paint event, and each copy a text clip's glyphs hold once at those figures until the walk ends, since a clip node is kept until `Q`.
 * The paths of paints and clip nodes, and the outlines of glyphs each time a glyph is given one, count against `maxPathPoints`. A `forms` option, `annotations: 'view'`, a `glyphOutlines` other than `none` and `read`, a `fontProvider` that is not a function and a `maxFontBytes` that is not a non-negative safe integer throw InvalidArgumentError, as do the arguments walkPaints refuses.
 * What `fontProvider` throws ends the walk and propagates unchanged: the one exception to walkPaints' rule that damaged content never throws.
 */
export const walkGeometry = (
  document: LoadedDocument,
  pageIndex: number,
  visit: (item: GeometryPaint | GeometryClip) => 'stop' | undefined,
  options: WalkGeometryOptions = {},
): PaintWalk => walkGeometryHeld(document, pageIndex, visit, options, undefined);

/**
 * walkGeometry with `ledger` as the call's held-bytes ledger in place of the one `maxHeldBytes` makes, which it then does not read, so that a test can read what each holder takes and gives back.
 */
export const walkGeometryHeld = (
  document: LoadedDocument,
  pageIndex: number,
  visit: (item: GeometryPaint | GeometryClip) => 'stop' | undefined,
  options: WalkGeometryOptions,
  ledger: HeldBytes | undefined,
): PaintWalk => {
  // The memo of form draws keys a draw apart from the transformation matrix and the clip, so a skipped draw would lose its geometry.
  // A caller without type checking can pass options that are not an object, which the walk reads as walkPaints reads them.
  const given: unknown = options;
  if ((typeof given === 'object' || typeof given === 'function') && given !== null && 'forms' in given && given.forms !== undefined) {
    throw new InvalidArgumentError(`walkGeometry: forms ${shownValue(given.forms)} is not taken; every draw of a form is walked`);
  }
  // The interpreter takes `view` from a caller with a draw handler, as this walk is.
  const annotations: unknown = options.annotations;
  if (annotations === 'view') {
    throw new InvalidArgumentError('walkGeometry: annotations view is not one of printable, none, all');
  }
  const maxPathPoints: unknown = options.maxPathPoints ?? DEFAULT_MAX_PATH_POINTS;
  if (typeof maxPathPoints !== 'number' || !Number.isSafeInteger(maxPathPoints) || maxPathPoints < 0) {
    throw new InvalidArgumentError(`walkGeometry: maxPathPoints ${shownValue(maxPathPoints)} is not a non-negative safe integer`);
  }
  const glyphOutlines: unknown = options.glyphOutlines ?? 'none';
  if (glyphOutlines !== 'none' && glyphOutlines !== 'read') {
    throw new InvalidArgumentError(`walkGeometry: glyphOutlines ${shownValue(glyphOutlines)} is not one of none, read`);
  }
  const fontProvider: unknown = options.fontProvider;
  if (fontProvider !== undefined && typeof fontProvider !== 'function') {
    throw new InvalidArgumentError(`walkGeometry: fontProvider ${shownValue(fontProvider)} is not a function`);
  }
  const maxFontBytes: unknown = options.maxFontBytes;
  if (maxFontBytes !== undefined && (typeof maxFontBytes !== 'number' || !Number.isSafeInteger(maxFontBytes) || maxFontBytes < 0)) {
    throw new InvalidArgumentError(`walkGeometry: maxFontBytes ${shownValue(maxFontBytes)} is not a non-negative safe integer`);
  }
  // The outlines are read as renderPage reads them, the outline cache and the font programs counted at renderPage's multiples.
  const outlines =
    glyphOutlines === 'read'
      ? (walk: PaintWalkHandle<GeometryClip>): PaintGlyphOutlines => {
          const parts = internalsOf(document);
          if (parts === undefined) {
            throw new InvalidArgumentError('the document was not loaded by loadDocument');
          }
          const cache = walk.account('The glyph outline cache', GLYPH_OUTLINE_HELD);
          const programs = walk.account('The glyph outline programs');
          return new PaintGlyphOutlines(
            parts,
            options.fontProvider,
            options.maxFontBytes,
            cache === undefined || programs === undefined ? undefined : { outlines: cache, programs },
          );
        }
      : undefined;
  // The bounds renderPage gives its interpretation at its default keptStateScaleBytes, so that clipping paths kept hold a bounded number of bytes.
  const extension: PaintExtension<Geometry, GeometryClip> = {
    start: walk => new GeometryProjection(maxPathPoints, walk, outlines),
    clips: { maxClipPaths: DRAWN_CLIP_PATHS, maxClipPathBytes: DRAWN_CLIP_PATH_BYTES, copies: CLIP_COPY },
    fullTints: true,
  };
  try {
    return runPaintWalk('walkGeometry', document, pageIndex, visit, options, extension, ledger, () => 'every-draw');
  } catch (error: unknown) {
    // What fontProvider threw, carried out of the interpretation, as renderPage throws it.
    if (error instanceof FontProviderError) {
      throw error.error;
    }
    throw error;
  }
};
