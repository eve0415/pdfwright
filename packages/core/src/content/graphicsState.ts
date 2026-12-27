import type { FontGlyph } from '../font/fontModel.ts';
import type { Matrix } from '../number/matrix.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { FillRule } from './clip.ts';
import type { FontSelection } from './fontSelections.ts';
import type { RawPath } from './rawPath.ts';
import type { DrawGlyph } from './shownGlyphs.ts';

import { IDENTITY } from '../number/matrix.ts';
import { pdfName } from '../object/pdfObject.ts';

import { Clip } from './clip.ts';

/** Whether colour operators take effect: 8.6.8 restricts them "In any glyph description that uses the d1 operator" and "In the content stream of an uncoloured tiling pattern", where they are ignored. */
export type ColourUse = 'used' | 'd1-glyph' | 'uncolored-pattern';

/** A pattern that scn or SCN selected in a Pattern colour space. */
export interface PatternUse {
  readonly name: Uint8Array;
  readonly reference: PdfReference | undefined;
  readonly value: PdfObject | undefined;
  /** The graphics state at the beginning of the content stream whose scn or SCN chose the pattern, the pattern's parent content stream, which ISO 32000-1:2008, 8.7.3.1 installs before a tiling pattern's cell is painted. */
  readonly parentState: GraphicsState;
  /** Whether colour operators take effect in that stream, and so in a coloured cell it paints. */
  readonly parentColour: ColourUse;
}

/** A colour space as a content stream selected it, and the colour set in it. */
export interface ColorSpaceUse {
  /** A family name, or the value a ColorSpace resource names, resolved; undefined when the operand named no resource. */
  readonly space: PdfObject | undefined;
  /** The ColorSpace resource name the operand used; undefined for a family name. */
  readonly resourceName: Uint8Array | undefined;
  /** The colour's components as last set, or the initial colour CS or cs set with the space (ISO 32000-1:2008, 8.6.8, Table 74); empty in a Pattern space until a pattern is set, and in a space that cannot be read. */
  readonly components: ReadonlyArray<number>;
  /** In a Pattern space, the pattern scn or SCN selected. */
  readonly pattern: PatternUse | undefined;
  /** The indirect object the ColorSpace resource refers to, when it is one, which stays the same however often the space is parsed again. */
  readonly reference?: PdfReference;
  /** The document's object revision when `space` was read from `reference`; after an edit, `space` may no longer be what `reference` resolves to. */
  readonly revision?: number;
}

/** A soft mask set by a graphics state parameter dictionary's SMask entry (ISO 32000-1:2008, 11.6.5.2, Table 144). */
export interface SoftMask {
  readonly dictionary: PdfDictionaryEntries;
  /** S, compared by its bytes and never decoded: `Alpha` or `Luminosity`, or undefined when S is absent, not a name, or any other name (ISO 32000-1:2008, 11.6.5.2, Table 144). */
  readonly subtype: 'Alpha' | 'Luminosity' | undefined;
  /** G: the transparency group XObject whose rendering defines the mask. */
  readonly group: PdfReference | undefined;
  /** 11.6.5.2: the group's Matrix concatenated with "the current transformation matrix at the moment the soft mask is established in the graphics state with the gs operator" defines the mask's coordinate system. */
  readonly ctm: Matrix;
}

/** A font a graphics state selected by Tf or gs: its selection, and for a font written directly where it was found, so that it can be found again once the reserve releases the selection's model. */
export interface FontUse {
  readonly selection: FontSelection;
  readonly found: FoundFont | undefined;
}

/** Where Tf or gs found a font written directly: the Resources dictionary of the stream that selected it, the owner of those resources, and the Font resource name or the ExtGState resource name whose Font array holds the font. */
export interface FoundFont {
  readonly resources: PdfDictionaryEntries | undefined;
  readonly owner: string;
  readonly category: 'font' | 'graphics-state';
  readonly name: Uint8Array;
}

/** The graphics state parameters the interpreter keeps (ISO 32000-1:2008, 8.4.1), including the text state (9.3.1), which q and Q save and restore with the rest. */
export interface GraphicsState {
  readonly ctm: Matrix;
  /** The current clipping path in page space (8.5.4), with its curves flattened, evaluated only for a cover handler: for any other it stays the clip the content starts with, whatever W, W* or a form's BBox does. The glyphs that text render modes 4 to 7 add make it unknown, since glyph outlines are not read. */
  readonly clip: Clip;
  readonly fill: ColorSpaceUse;
  readonly stroke: ColorSpaceUse;
  readonly font: FontUse | undefined;
  /** Tfs. */
  readonly fontSize: number;
  /** Tc. */
  readonly characterSpacing: number;
  /** Tw. */
  readonly wordSpacing: number;
  /** Th: Tz divided by 100 (9.3.4). */
  readonly horizontalScaling: number;
  /** TL. */
  readonly leading: number;
  /** Tr, 0 to 7 (9.3.6, Table 106). */
  readonly renderMode: number;
  /** Trise. */
  readonly rise: number;
  /** ca, the nonstroking alpha constant (8.4.5, Table 58). */
  readonly fillAlpha: number;
  /** CA, the stroking alpha constant. */
  readonly strokeAlpha: number;
  /** The current blend mode, a name from 11.3.5, Tables 136 and 137; Compatible reads as Normal. */
  readonly blendMode: string;
  readonly softMask: SoftMask | undefined;
  /** OP, whether stroking overprints (ISO 32000-1:2008, 8.4.5, Table 58; 8.6.7). Like op and OPM, it is read only under `overprint: 'read'` or for a cover handler and keeps its initial value otherwise. */
  readonly strokeOverprint: boolean;
  /** op, whether painting other than stroking overprints; an OP entry with no op entry beside it sets it as well (Table 58). */
  readonly fillOverprint: boolean;
  /** OPM, the overprint mode (8.6.7). An entry that is not a boolean for OP or op, or not the integer 0 or 1 for OPM, is ignored. */
  readonly overprintMode: 0 | 1;
  /**
   * The transfer function TR2, or else TR, last set (ISO 32000-1:2008, 8.4.5, Table 58; 10.4), as written: a function, an array of four, or a name other than Identity and Default; undefined for the identity and for the function in effect at the start of the page, which is none.
   * In a tiling cell it starts as that of the cell's parent stream (8.7.3.1), and `group.transfer` holds the paint's; for a paint in a shading pattern whose ExtGState sets one, it is that one (8.7.4.1, Table 76).
   */
  readonly transfer: PdfDirectObject | undefined;
  /** The line parameters a stroke uses (ISO 32000-1:2008, 8.4.3); kept only for a draw handler, and their initial values otherwise. */
  readonly line: LineStyle;
  /** The clipping paths in force, as a draw handler needs them, innermost first; kept only for a draw handler, and undefined otherwise. */
  readonly drawClip: DrawClip | undefined;
  /** How the transparency groups enclosing the content are composited, a tiling pattern's cell counting as one composited with the transparency of the paint that draws it (ISO 32000-1:2008, 11.6.7): the product of their alpha constants, the first blend mode other than Normal, and whether any of them is soft-masked. Content is seen at `fillAlpha` × `group.alpha`. */
  readonly group: GroupCompositing;
}

/** The line parameters of the graphics state (ISO 32000-1:2008, 8.4.1, Table 52; 8.4.3), as w, J, j, M and d or a graphics state parameter dictionary's LW, LC, LJ, ML and D last set them; a value outside what Table 52 and 8.4.3.6 allow is ignored. */
export interface LineStyle {
  readonly width: number;
  /** 0 butt, 1 round, 2 projecting square (Table 54). */
  readonly cap: number;
  /** 0 miter, 1 round, 2 bevel (Table 55). */
  readonly join: number;
  readonly miterLimit: number;
  /** The dash array, empty for a solid line, and the dash phase (8.4.3.6). */
  readonly dash: ReadonlyArray<number>;
  readonly dashPhase: number;
}

/**
 * One clipping path the current clip is the intersection of, linked to the clip it intersects (ISO 32000-1:2008, 8.5.4): a path W or W* made, a form's BBox under the form's matrix (8.10.1), or the glyphs a text object showed in render modes 4 to 7, whose outlines are combined into one path at ET (9.3.6).
 * A path node's `origin` is `content` for a path W or W* made and `bbox` for the BBox of a form, transparency group, soft mask group or annotation appearance (8.10.1, Table 95; 11.6.5.2; 12.5.5) or of a tiling cell (8.7.3.1, Table 75); a renderer clips by both alike.
 * A glyphs node's `lost` says that the text object also showed a string in a clipping mode that could not be read, so that its clip can be larger than that of `glyphs`, which holds those that were read.
 * Nodes are shared, so a consumer can key what it computes for a clip by the node.
 */
export type DrawClip =
  | { readonly kind: 'path'; readonly path: RawPath; readonly rule: FillRule; readonly origin: 'content' | 'bbox'; readonly parent: DrawClip | undefined }
  | { readonly kind: 'glyphs'; readonly glyphs: ReadonlyArray<DrawGlyph>; readonly lost: boolean; readonly parent: DrawClip | undefined };

/** The compositing of enclosing transparency group XObjects (ISO 32000-1:2008, 11.6.6), which Table 52 says reset the blend mode, soft mask and alpha constants inside them. */
export interface GroupCompositing {
  readonly alpha: number;
  readonly blendMode: string;
  readonly softMasked: boolean;
  /**
   * The transfer function of the paint that draws the tiling cell the content is in, which 11.7.5.2 applies, "in effect at the time of painting the last (topmost) elementary graphics object", where the cell's own state comes from the start of its parent stream (8.7.3.1); the innermost paint's that has one, undefined outside a cell and where none has.
   * Ghostscript 10.05.1 applies the cell's own and Poppler 25.03 the paint's.
   */
  readonly transfer: PdfDirectObject | undefined;
  /** The innermost enclosing group that changes which plates its content prints on; read only for a cover handler, and undefined for any other and where there is none. */
  readonly plateGroup: PlateGroup | undefined;
}

/**
 * A transparency group XObject that changes which plates its content prints on: an isolated one, a knockout one, or one composited in a blend mode other than Normal (ISO 32000-1:2008, 11.4.5, 11.4.6 and 11.6.6).
 * Any other group composites its content with the plates below it as if the content were painted there, so it is left out.
 */
export interface PlateGroup {
  /** The next such group out. */
  readonly parent: PlateGroup | undefined;
  /** The sequence number the events of the group start at: that of every event before the group is smaller. */
  readonly begin: number;
  readonly isolated: boolean;
  readonly knockout: boolean;
  /** The blend mode the group is composited in. */
  readonly blendMode: string;
  /** Whether the group blends in a space of one or three components (Table 147, CS), its own or that of what it is drawn in: every process colour painted there replaces them all, or only its own plates in a renderer that keeps the inks as they are. */
  readonly additive: boolean;
  /** Whether the group blends in a space of its own whose colours are converted to other inks where the group is composited, so that what its content leaves on one plate can end on each process plate; not so in a group or page that is additive. */
  readonly converted: boolean;
}

const INITIAL_COLOR: ColorSpaceUse = { space: pdfName('DeviceGray'), resourceName: undefined, components: [0], pattern: undefined };

// ISO 32000-1:2008, 8.4.1, Table 52 and 9.3.1, Table 104: the initial values of the parameters kept.
export const INITIAL_STATE: GraphicsState = {
  ctm: IDENTITY,
  clip: Clip.NONE,
  fill: INITIAL_COLOR,
  stroke: INITIAL_COLOR,
  font: undefined,
  fontSize: 0,
  characterSpacing: 0,
  wordSpacing: 0,
  horizontalScaling: 1,
  leading: 0,
  renderMode: 0,
  rise: 0,
  fillAlpha: 1,
  strokeAlpha: 1,
  blendMode: 'Normal',
  softMask: undefined,
  // Table 52: overprint off, overprint mode 0.
  strokeOverprint: false,
  fillOverprint: false,
  overprintMode: 0,
  transfer: undefined,
  // Table 52: line width 1.0, cap and join 0, miter limit 10.0, a solid line.
  line: { width: 1, cap: 0, join: 0, miterLimit: 10, dash: [], dashPhase: 0 },
  drawClip: undefined,
  group: { alpha: 1, blendMode: 'Normal', softMasked: false, transfer: undefined, plateGroup: undefined },
};

/** The state a transparency group XObject starts in where `state` draws it, `plateGroup` being the innermost group its content is then in. Table 52: blend mode, soft mask and alpha constants reset "at the beginning of execution of a transparency group XObject"; the group is composited with the blend mode and soft mask in force where it is drawn, and 11.6.4.4 says "The nonstroking alpha constant shall also be applied when painting a transparency group’s results onto its backdrop". */
export const enterGroup = (state: GraphicsState, plateGroup: PlateGroup | undefined): GraphicsState => ({
  ...state,
  group: {
    alpha: state.group.alpha * state.fillAlpha,
    blendMode: state.group.blendMode === 'Normal' ? state.blendMode : state.group.blendMode,
    softMasked: state.group.softMasked || state.softMask !== undefined,
    // 11.7.5.2: "the rendering parameters associated with a group object are ignored".
    transfer: state.group.transfer,
    plateGroup,
  },
  fillAlpha: 1,
  strokeAlpha: 1,
  blendMode: 'Normal',
  softMask: undefined,
});

/**
 * The displacement a glyph moves the text position by, in unscaled text space, before the next glyph (ISO 32000-1:2008, 9.4.4):
 * tx = ((w0 − Tj/1000) × Tfs + Tc + Tw) × Th in horizontal writing and ty = (w1 − Tj/1000) × Tfs + Tc + Tw in vertical writing, where 9.3.4 says horizontal scaling applies to Tc and Tw only "If the writing mode is horizontal".
 * TJ numbers are applied apart from the glyph (see `adjustmentDisplacement`). Undefined when the font gives no width or vertical metrics for the glyph.
 */
export const glyphDisplacement = (glyph: FontGlyph, writingMode: 0 | 1, state: GraphicsState): readonly [number, number] | undefined => {
  // 9.3.3: word spacing applies to "the single-byte character code 32", which the font model flags.
  const wordSpacing = glyph.wordSpace ? state.wordSpacing : 0;
  if (writingMode === 1) {
    if (glyph.vertical === undefined) {
      return undefined;
    }
    return [0, glyph.vertical.w1 * state.fontSize + state.characterSpacing + wordSpacing];
  }
  if (glyph.width === undefined) {
    return undefined;
  }
  return [(glyph.width * state.fontSize + state.characterSpacing + wordSpacing) * state.horizontalScaling, 0];
};

/** The displacement of a TJ number: Table 109, "This amount shall be subtracted from the current horizontal or vertical coordinate, depending on the writing mode", in thousandths of text space, scaled by Th only horizontally (9.3.4). */
export const adjustmentDisplacement = (adjustment: number, writingMode: 0 | 1, state: GraphicsState): readonly [number, number] =>
  writingMode === 1 ? [0, (-adjustment / 1000) * state.fontSize] : [(-adjustment / 1000) * state.fontSize * state.horizontalScaling, 0];
