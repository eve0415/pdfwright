import type { EncodedGlyphRun, GlyphCluster } from '../font/embed/glyphRun.ts';
import type { PreparedText } from '../font/embed/textRun.ts';
import type { MissingGlyph } from '../font/fontFile/horizontalRun.ts';
import type { Length } from '../length/length.ts';
import type { Rational } from '../number/decimal.ts';
import type { DeviceColor } from './color.ts';
import type { PdfFont } from './fontRecord.ts';
import type { PdfForm } from './formRecord.ts';
import type { PdfGroup } from './group.ts';
import type { IccBased, IccColor } from './iccBased.ts';
import type { PdfImage } from './image.ts';
import type { PathCommand } from './pathShape.ts';
import type { Separation } from './separation.ts';
import type { PdfShading } from './shading.ts';
import type { TextBuilder, TextStateKnowledge } from './textObject.ts';
import type { PdfOptionalContentGroup } from './writeOptionalContent.ts';

import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { optionReader } from '../error/optionReader.ts';
import { ValidationError } from '../error/validationError.ts';
import { formatLength } from '../length/length.ts';
import { decimalRational, formatRational } from '../number/decimal.ts';
import { formatNumber } from '../number/formatNumber.ts';

import { copyColor, inColorRange } from './color.ts';
import { arcCommands, ellipseCommands } from './pathShape.ts';
import { writeTextObject } from './textObject.ts';

/** A PDF content operand expressed as a JavaScript number or exact `Length`; ISO 32000-1:2008, 8.3 defines the current user-space units. */
export type ContentNumber = number | Length;

const toRational = (value: ContentNumber): Rational => (typeof value === 'number' ? decimalRational(value) : value);

/**
 * A mask that a transparency group gives what is painted while it is set (ISO 32000-1:2008, 11.5 and 11.6.5.2): the group's alpha, or the luminosity of its colours over `backdrop`, which hides at 0 and shows at 1.
 * The group is laid out in the user space current when the mask is set, whatever transforms follow, and outside its bounding box the mask is 0, or the luminosity of `backdrop`.
 */
export type SoftMask =
  | { readonly kind: 'alpha'; readonly group: PdfGroup }
  | {
      readonly kind: 'luminosity';
      /** A group of this document created with a `colorSpace`, which the luminosity is computed in. */
      readonly group: PdfGroup;
      /** The colour the group is composited over, its components from 0 to 1 in the group's colour space; black by default. */
      readonly backdrop?: ReadonlyArray<number>;
    };

/** Optional graphics-state changes for opacity, blend mode, overprint, and soft mask; omitted entries keep their current values, alpha is bounded to 0–1, and ISO 32000-1:2008, 8.4.5 and 11.6 define their effects. */
export interface GraphicsStateOptions {
  /** Fill opacity from 0 to 1. */
  fillAlpha?: number;
  /** Stroke opacity from 0 to 1. */
  strokeAlpha?: number;
  /** Blend mode for subsequent painting, one of the 16 standard blend modes of ISO 32000-1:2008, 11.3.5, Tables 136 and 137; any other value, `Compatible` included, throws InvalidArgumentError with reason `graphics-state-options` and argument `options.blendMode` before anything is written or the graphics state changes. */
  blendMode?:
    | 'Normal'
    | 'Multiply'
    | 'Screen'
    | 'Overlay'
    | 'Darken'
    | 'Lighten'
    | 'ColorDodge'
    | 'ColorBurn'
    | 'HardLight'
    | 'SoftLight'
    | 'Difference'
    | 'Exclusion'
    | 'Hue'
    | 'Saturation'
    | 'Color'
    | 'Luminosity';
  /** Whether fills overprint underlying separations; a value that is not a boolean is refused as an unknown `blendMode` is, with argument `options.overprintFill`. */
  overprintFill?: boolean;
  /** Whether strokes overprint underlying separations; a value that is not a boolean is refused with argument `options.overprintStroke`. */
  overprintStroke?: boolean;
  /** PDF overprint mode 0 or 1 (ISO 32000-1:2008, 8.4.5, Table 58); any other value is refused with argument `options.overprintMode`. */
  overprintMode?: 0 | 1;
  /** Masks subsequent painting, or stops with `'None'`. A luminosity mask whose group has no `colorSpace`, and a `backdrop` that is not a colour of it, throw ValidationError with reason `soft-mask`, and a group of another document throws ValidationError. */
  softMask?: SoftMask | 'None';
}

// A form starts from the graphics state of the content that invokes it (ISO 32000-1:2008, 8.10.1), so until it sets a parameter itself the value is 'inherited'; the text state parameters are part of the graphics state (9.3.1).
export interface CurrentGraphicsState extends TextStateKnowledge {
  fillColor: DeviceColor | Separation | IccColor | 'inherited';
  strokeColor: DeviceColor | Separation | IccColor | 'inherited';
  overprintFill: boolean | 'inherited';
  overprintStroke: boolean | 'inherited';
  overprintMode: 0 | 1 | 'inherited';
}

export type BlendingSpace = 'DeviceCMYK' | 'DeviceRGB' | 'DeviceGray' | 'inherited';

// Whether one condition of an invisible white paint holds, or depends on the state the form inherits.
export type WhiteCondition = boolean | 'inherited';

// A paint in a form that is invisible white if every inherited condition turns out true where the form is placed.
export interface WhiteRequirement {
  readonly stroking: boolean;
  readonly color: WhiteCondition;
  readonly overprint: WhiteCondition;
  readonly mode: WhiteCondition;
  readonly space: WhiteCondition;
}

/**
 * Acknowledgment for paint that may disappear under white overprint; omission is false, and unacknowledged cases raise ValidationError with reason `invisible-overprint` under ISO 32000-1:2008, 8.6.7.
 * All-zero DeviceCMYK, its components taken as written with the content's fraction digits, counts as white, and so does an all-zero colour in a four-component ICCBased space, on the assumption of a reader that converts that space to its CMYK device, where 8.6.5.7 and 8.6.7 apply overprint mode 1 to it; a reader that does not lets the zero paint knock out (11.7.4.3, Table 148).
 */
export interface PaintOptions {
  /** Allows painting that overprint settings may make invisible. */
  acknowledgeInvisibleOverprint?: boolean;
}

// What a finished content stream tells a caller that places it as a form.
export interface ContentSummary {
  readonly whiteRequirements: ReadonlyArray<WhiteRequirement>;
  // The deepest q/Q nesting the content reaches, counted from the start of the stream.
  readonly depth: number;
}

export interface ContentHooks {
  registerGraphicsState?: (options: GraphicsStateOptions) => string;
  registerSeparation?: (separation: Separation) => string;
  registerIccSpace?: (space: IccBased) => string;
  registerShading?: (shading: PdfShading) => string;
  registerImage?: (image: PdfImage) => string;
  imageMask?: (image: PdfImage) => boolean;
  groupSummary?: (group: PdfGroup) => ContentSummary;
  // Refuses a mask this document cannot write; the mask returned keeps nothing of the caller's.
  softMask?: (mask: SoftMask) => SoftMask;
  registerGroup?: (group: PdfGroup) => string;
  registerForm?: (form: PdfForm) => { readonly name: string; readonly reset: string };
  registerOptionalContentGroup?: (group: PdfOptionalContentGroup) => string;
  registerFont?: (font: PdfFont) => string;
  prepareText?: (font: PdfFont, text: string, placeMarks: boolean, missingGlyph: MissingGlyph) => PreparedText;
  prepareGlyphs?: (font: PdfFont, clusters: ReadonlyArray<GlyphCluster>) => EncodedGlyphRun;
  // The blending colour space paint is composited in; DeviceCMYK when omitted.
  blendingSpace?: BlendingSpace;
  // True for a form, which starts from the graphics state of whatever content invokes it (ISO 32000-1:2008, 8.10.1).
  inheritsState?: boolean;
  // True for content appended after a page's content without isolating it, which continues with whatever text state that content left.
  inheritsTextState?: boolean;
  maxDepth?: number;
}

/**
 * Adds move, line, cubic curve, rectangle, and close operators to a path using `ContentNumber` coordinates under ISO 32000-1:2008, 8.5.2, and circles, ellipses and arcs built from them.
 * PDF has no arc operator, so `circle`, `ellipse` and `arc` write cubic Bézier curves (8.5.2.2); a quarter turn is one curve, whose largest radial error is 2.7253 × 10⁻⁴ of the radius.
 * A non-finite number throws InvalidArgumentError, as for the other operators, and a radius that is negative at the written precision throws ValidationError; nothing is written when either is thrown.
 */
export interface PathBuilder {
  moveTo: (...coordinates: [ContentNumber, ContentNumber]) => PathBuilder;
  lineTo: (...coordinates: [ContentNumber, ContentNumber]) => PathBuilder;
  curveTo: (...coordinates: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber]) => PathBuilder;
  rect: (...coordinates: [ContentNumber, ContentNumber, ContentNumber, ContentNumber]) => PathBuilder;
  close: () => PathBuilder;
  /** Appends a circle about (`cx`, `cy`) as a closed subpath, as `rect` does: a move to (`cx` + `r`, `cy`), four curves counter-clockwise with control distance 4(√2 − 1)/3 × `r`, and a close. */
  circle: (...shape: [cx: ContentNumber, cy: ContentNumber, r: ContentNumber]) => PathBuilder;
  /** Appends an ellipse about (`cx`, `cy`) with radius `rx` along x and `ry` along y as a closed subpath, in the same way as `circle`; rotate it with `content.transform`. */
  ellipse: (...shape: [cx: ContentNumber, cy: ContentNumber, rx: ContentNumber, ry: ContentNumber]) => PathBuilder;
  /**
   * Appends an arc of radius `r` about (`cx`, `cy`) from `startAngle` through `sweepAngle`, both in degrees, measured from the positive x axis, a positive sweep turning towards the positive y axis (counter-clockwise in user space).
   * It begins with a line from the current point to the arc's start, or with a move there when the path has no current point, and adds one curve for each piece of at most 90°; a sweep of 0 writes only that line or move, and a sweep beyond ±360° draws one full turn.
   * Piece ends at multiples of 90° lie exactly on the axes, and the arc leaves its subpath open.
   */
  arc: (...shape: [cx: ContentNumber, cy: ContentNumber, r: ContentNumber, startAngle: number, sweepAngle: number]) => PathBuilder;
}

/** Writes page or form graphics operators, including paths, colour, images, and groups; invalid numeric or paint states raise ValidationError, including reason `invisible-overprint`, under ISO 32000-1:2008, 8.4–8.7. Between building a path and painting or clipping it, only `path` may be used, as Figure 9 of 8.2 allows; any other operation throws ValidationError with reason `text-object`, or `optional-content-scope` for `optionalContent`, and writes nothing. A callback that returns with a path neither painted nor clipped is refused with reason `text-object`, as one that leaves a save without its restore is refused. */
export interface ContentBuilder {
  save: () => void;
  restore: () => void;
  transform: (...matrix: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber]) => void;
  path: (draw: (path: PathBuilder) => PathBuilder) => void;
  fill: (rule: 'nonzero' | 'evenodd', options?: PaintOptions) => void;
  stroke: (options?: PaintOptions) => void;
  fillAndStroke: (rule: 'nonzero' | 'evenodd', options?: PaintOptions) => void;
  clip: (rule: 'nonzero' | 'evenodd') => void;
  /** Sets the line width with the w operator (ISO 32000-1:2008, 8.4.3.2); a negative width throws ValidationError, and 0 is written as given, which 8.4.3.2 defines as the thinnest line the device can render. */
  lineWidth: (width: ContentNumber) => void;
  lineJoin: (join: 'miter' | 'round' | 'bevel') => void;
  lineCap: (cap: 'butt' | 'round' | 'square') => void;
  miterLimit: (limit: ContentNumber) => void;
  dash: (array: Array<ContentNumber>, phase: ContentNumber) => void;
  /**
   * Sets the nonstroking colour (ISO 32000-1:2008, 8.6.8); a Separation takes a tint in 0–1, and a device or ICCBased colour none, which throws ValidationError.
   * An ICCBased colour whose space another document created throws ValidationError with reason `foreign-color-space`, and a device or ICCBased colour with another number of components than its space has, or with a component outside 0 to 1, throws reason `color-components`.
   * A colour of any other kind throws InvalidArgumentError with reason `color-kind`. Nothing is written and the current colour stays when any of these is thrown.
   */
  fillColor: (color: DeviceColor | Separation | IccColor, tint?: number) => void;
  /** Sets the stroking colour as `fillColor` sets the nonstroking one, with the same refusals. */
  strokeColor: (color: DeviceColor | Separation | IccColor, tint?: number) => void;
  /** Sets the graphics state parameters `options` names through an ExtGState (ISO 32000-1:2008, 8.4.5); an unknown `blendMode` or `overprintMode`, or an overprint flag that is not a boolean, throws InvalidArgumentError with reason `graphics-state-options`, and nothing is written. */
  graphicsState: (options: GraphicsStateOptions) => void;
  /**
   * Paints a gradient over everything the current clipping path admits, in the current user space and without the current colour (ISO 32000-1:2008, 8.7.4.2), so clip to the shape it fills first, inside a `save` and `restore`.
   * The current opacity, blend mode and soft mask apply to it. Overprint mode 1 does not, since a gradient's colours are computed (8.6.7), so an all-zero DeviceCMYK colour in it knocks out.
   * Throws ValidationError with reason `text-object` inside an open path or text object and `foreign-shading` for a shading of another document.
   */
  shading: (shading: PdfShading) => void;
  /** Paints an image XObject into the unit square under `matrix`; a stencil paints with the current nonstroking colour (ISO 32000-1:2008, 8.9.5.1, Table 89), so it takes `PaintOptions` as a fill does, and an image with its own colour space ignores them. */
  image: (image: PdfImage, matrix: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber], options?: PaintOptions) => void;
  /**
   * Draws a placed page under `matrix` and the current clip and transform. Match the target page's blending colour space to the source page group's explicit blending space.
   * Resets fill and stroke colour spaces and values, line width, caps, joins, miter limit and dashes, rendering intent, overprint and its mode, blend mode, soft mask, stroking and nonstroking alpha, alpha-is-shape, and text knockout, character spacing, word spacing, horizontal scaling, leading, rise and rendering mode.
   * Stroke adjustment, smoothness, flatness, halftone, transfer, black generation and undercolour removal keep the inherited device settings. The caller's graphics state is restored after the draw.
   * Throws ValidationError with reason `text-object` inside an open path or text object and `foreign-form` for a form from another document. A non-finite or singular matrix, including one that becomes singular when rounded, throws InvalidArgumentError with reason `invalid-form-matrix`.
   */
  form: (form: PdfForm, matrix: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber]) => void;
  group: (group: PdfGroup, matrix: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber], options?: PaintOptions) => void;
  /**
   * Draws optional content inside BDC and EMC (ISO 32000-1:2008, 8.11.3.2 and 14.6.2). Groups may nest, and the callback uses the current graphics state.
   * Start between paths and text objects, finish any path in the callback, and balance graphics state saves within it. A violation throws ValidationError with reason `optional-content-scope` or, inside a text object, `text-object`.
   * A group from another document throws ValidationError with reason `foreign-optional-content-group`. If the callback throws, the containing draw cannot be saved.
   */
  optionalContent: (group: PdfOptionalContentGroup, draw: (content: ContentBuilder) => void) => void;
  /**
   * Writes a text object, BT and ET around what `draw` writes (ISO 32000-1:2008, 9.4).
   * Inside it only text operations, `fillColor`, `strokeColor` and `graphicsState` may be used, as Figure 9 of 8.2 allows; any other operation, a nested `text` included, throws ValidationError reason `text-object`.
   * Where the content inherits its text state, in a group or in content appended without isolation, the first `show` writes the initial character spacing, horizontal scaling, rise and rendering mode for those the content has not set.
   */
  text: (draw: (text: TextBuilder) => void) => void;
}

export interface FinishedContent {
  readonly data: Uint8Array;
  readonly summary: ContentSummary;
}

// The drawing operations go to the caller's callback; finish stays with the document, which calls it once the callback returns.
export interface ContentSession {
  readonly content: ContentBuilder;
  readonly finish: () => FinishedContent;
}

const EMPTY_SUMMARY: ContentSummary = { whiteRequirements: [], depth: 0 };

// A condition of a form's paint where the form is placed: what the form set itself, or what it inherits from the caller.
const settledCondition = (condition: WhiteCondition, caller: WhiteCondition): WhiteCondition => (condition === 'inherited' ? caller : condition);

const INHERITED_TEXT: TextStateKnowledge = { characterSpacing: 'inherited', horizontalScaling: 'inherited', rise: 'inherited', renderMode: 'inherited' };

// ISO 32000-1:2008, 9.3.1, Table 104: character spacing 0, horizontal scaling 100, rise 0 and rendering mode 0 at the start of a page.
const INITIAL_TEXT: TextStateKnowledge = { characterSpacing: '0', horizontalScaling: '100', rise: '0', renderMode: '0' };

const INHERITED_STATE: CurrentGraphicsState = {
  fillColor: 'inherited',
  strokeColor: 'inherited',
  overprintFill: 'inherited',
  overprintStroke: 'inherited',
  overprintMode: 'inherited',
  ...INHERITED_TEXT,
};

// ISO 32000-1:2008, 8.4.1, Tables 52 and 53: the initial colour is black in DeviceGray, both overprint flags are false and the overprint mode is 0.
const INITIAL_STATE: CurrentGraphicsState = {
  fillColor: { kind: 'DeviceGray', components: [0] },
  strokeColor: { kind: 'DeviceGray', components: [0] },
  overprintFill: false,
  overprintStroke: false,
  overprintMode: 0,
  ...INITIAL_TEXT,
};

/** What tells a soft mask apart from others in one content stream: its group by an ordinal `groups` gives it, since handles have no text of their own. */
export const softMaskKey = <Group extends object>(
  mask: { readonly kind: SoftMask['kind']; readonly group: Group; readonly backdrop?: ReadonlyArray<number> | undefined } | 'None' | undefined,
  groups: Map<Group, number>,
): string | undefined => {
  if (mask === undefined || mask === 'None') {
    return mask;
  }
  let ordinal = groups.get(mask.group);
  if (ordinal === undefined) {
    ordinal = groups.size;
    groups.set(mask.group, ordinal);
  }
  return JSON.stringify([mask.kind, ordinal, mask.backdrop]);
};

const graphicsStateOption = optionReader('graphicsState', 'graphics-state-options');

const validFlag = (name: string, value: unknown): void => {
  if (value !== undefined && typeof value !== 'boolean') {
    throw graphicsStateOption.refused(name, value, 'true or false');
  }
};

const validAlpha = (value: number | undefined): boolean => value === undefined || (Number.isFinite(value) && value >= 0 && value <= 1);

// ISO 32000-1:2008, 8.4.5, Table 58: "Specifying an OP entry shall set both parameters unless there is also an op entry in the same graphics state parameter dictionary", and for op, "If this entry is absent, the OP entry, if any, shall also set this parameter."
// So op alone sets only the fill flag, while the stroke flag alone needs op beside OP to keep the fill flag. A missing flag is filled in only from a value this content set itself: a form cannot know a flag it inherits, so it writes op alone and refuses OP alone.
const overprintFlags = (options: GraphicsStateOptions, state: CurrentGraphicsState): Pick<GraphicsStateOptions, 'overprintFill' | 'overprintStroke'> => {
  const { overprintFill, overprintStroke } = options;
  if (overprintFill === undefined) {
    if (overprintStroke === undefined) {
      return {};
    }
    if (state.overprintFill === 'inherited') {
      throw new ValidationError(
        'inside a group, overprintStroke also needs overprintFill: OP alone sets both flags, and a group cannot know the fill flag it inherits',
      );
    }
    return { overprintFill: state.overprintFill, overprintStroke };
  }
  if (overprintStroke !== undefined) {
    return { overprintFill, overprintStroke };
  }
  if (state.overprintStroke === 'inherited') {
    return { overprintFill };
  }
  return { overprintFill, overprintStroke: state.overprintStroke };
};

// ISO 32000-1:2008, 11.3.5.2 and 11.3.5.3, Tables 136 and 137: the standard blend modes, as case-sensitive names (7.3.5).
const BLEND_MODES = {
  Normal: true,
  Multiply: true,
  Screen: true,
  Overlay: true,
  Darken: true,
  Lighten: true,
  ColorDodge: true,
  ColorBurn: true,
  HardLight: true,
  SoftLight: true,
  Difference: true,
  Exclusion: true,
  Hue: true,
  Saturation: true,
  Color: true,
  Luminosity: true,
} as const satisfies Record<NonNullable<GraphicsStateOptions['blendMode']>, true>;

const normalizeGraphicsState = (options: GraphicsStateOptions, state: CurrentGraphicsState, checkMask: (mask: SoftMask) => SoftMask): GraphicsStateOptions => {
  // Checked before the state writes below, so a refused call leaves the graphics state as it was; the typeof check keeps a non-string that converts to a mode's name out, since Object.hasOwn converts its key.
  const mode: unknown = options.blendMode;
  if (mode !== undefined && !(typeof mode === 'string' && Object.hasOwn(BLEND_MODES, mode))) {
    throw new InvalidArgumentError('blendMode must be one of the 16 standard blend modes', 'graphics-state-options', 'options.blendMode');
  }
  validFlag('overprintFill', options.overprintFill);
  validFlag('overprintStroke', options.overprintStroke);
  // ISO 32000-1:2008, 8.4.5, Table 58 and 8.6.7 define overprint modes 0 and 1 alone.
  const overprintMode: unknown = options.overprintMode;
  if (overprintMode !== undefined && overprintMode !== 0 && overprintMode !== 1) {
    throw graphicsStateOption.refused('overprintMode', overprintMode, '0 or 1');
  }
  if (!validAlpha(options.fillAlpha)) {
    throw new ValidationError('fill alpha must be in [0, 1]');
  }
  if (!validAlpha(options.strokeAlpha)) {
    throw new ValidationError('stroke alpha must be in [0, 1]');
  }
  const softMask = options.softMask === undefined || options.softMask === 'None' ? options.softMask : checkMask(options.softMask);
  const normalized: GraphicsStateOptions = overprintFlags(options, state);
  if (options.fillAlpha !== undefined) {
    normalized.fillAlpha = options.fillAlpha;
  }
  if (options.strokeAlpha !== undefined) {
    normalized.strokeAlpha = options.strokeAlpha;
  }
  if (options.blendMode !== undefined) {
    normalized.blendMode = options.blendMode;
  }
  if (options.overprintMode !== undefined) {
    normalized.overprintMode = options.overprintMode;
  }
  if (softMask !== undefined) {
    normalized.softMask = softMask;
  }
  if (normalized.overprintFill !== undefined) {
    state.overprintFill = normalized.overprintFill;
  }
  if (normalized.overprintStroke !== undefined) {
    state.overprintStroke = normalized.overprintStroke;
  }
  if (options.overprintMode !== undefined) {
    state.overprintMode = options.overprintMode;
  }
  return normalized;
};

/** Wraps content in q and Q to save and restore the graphics state (ISO 32000-1:2008, 8.4.2). */
export const isolateContent = (data: Uint8Array): Uint8Array => {
  const isolated = allocate(Uint8Array, data.length + 4, 'the isolated content');
  isolated.set([0x71, 0x0a], 0);
  isolated.set(data, 2);
  isolated.set([0x51, 0x0a], data.length + 2);
  return isolated;
};

// ISO 32000-1:2008, 8.6.8, Table 74: the nonstroking and stroking operators that set each device colour.
const DEVICE_OPERATORS = {
  DeviceCMYK: ['k', 'K'],
  DeviceRGB: ['rg', 'RG'],
  DeviceGray: ['g', 'G'],
} as const satisfies Record<DeviceColor['kind'], readonly [string, string]>;

export const createContentBuilder = (fractionDigits: number, hooks: ContentHooks = {}): ContentSession => {
  const commands: Array<string> = [];
  let finished = false;
  // A failed callback can leave a text object or a marked-content sequence open.
  let broken: ValidationError | undefined;
  const ensureWhole = (): void => {
    if (broken !== undefined) {
      throw broken;
    }
  };
  const ensureOpen = (): void => {
    if (finished) {
      throw new ValidationError('content can be drawn only inside its draw callback');
    }
    ensureWhole();
  };
  const push = (command: string): void => {
    ensureOpen();
    commands.push(command);
  };
  let depth = 0;
  let optionalContentSaveDepth: number | undefined;
  let deepest = 0;
  // ISO 32000-1:2008, Annex C, Table C.1 limits graphics state nesting to 28 levels.
  const maxDepth = hooks.maxDepth ?? 28;
  const reach = (level: number): void => {
    if (level > maxDepth) {
      throw new ValidationError('graphics state nesting exceeds 28 levels');
    }
    deepest = Math.max(deepest, level);
  };
  let state: CurrentGraphicsState = { ...(hooks.inheritsState === true ? INHERITED_STATE : INITIAL_STATE) };
  if (hooks.inheritsTextState === true) {
    state = { ...state, ...INHERITED_TEXT };
  }
  let inText = false;
  // Whether a path construction operator has been written that no painting or clipping operator has ended yet: ISO 32000-1:2008, 8.2, Figure 9 allows a text object only between path objects.
  let pathOpen = false;
  // ISO 32000-1:2008, 8.2, Figure 9: a text object holds text operators and the general graphics state and colour operators, and nothing else.
  const outsideText = (): void => {
    ensureOpen();
    if (inText) {
      throw new ValidationError('inside a text object only text operations, fillColor, strokeColor and graphicsState may be used', 'text-object');
    }
  };
  // ISO 32000-1:2008, 8.2, Figure 9: only path construction, painting and clipping operators may stand in a path object, so external objects, shadings, text objects and every change of the graphics state stand between path objects.
  const afterPath = (refusal: string): void => {
    ensureOpen();
    if (pathOpen) {
      throw new ValidationError(`${refusal} while a path is being constructed; paint or clip it first`, 'text-object');
    }
  };
  const outsidePath = (refusal: string): void => {
    outsideText();
    afterPath(refusal);
  };
  const STATE_CHANGE = 'the graphics state cannot be saved, restored or changed';
  const betweenPaths = (): void => {
    if (pathOpen) {
      throw new ValidationError('finish the path before crossing an optional content boundary', 'optional-content-scope');
    }
  };
  const blendingSpace = hooks.blendingSpace ?? 'DeviceCMYK';
  const whiteRequirements = new Map<string, WhiteRequirement>();
  const stack: Array<CurrentGraphicsState> = [];
  const localStates = new Map<string, string>();
  const maskGroups = new Map<object, number>();
  const localSeparations = new Map<Separation, string>();
  const localIccSpaces = new Map<IccBased, string>();
  const localImages = new Map<PdfImage, string>();
  const localGroups = new Map<PdfGroup, string>();
  const localFonts = new Map<PdfFont, string>();
  const number = (value: ContentNumber): string => (typeof value === 'number' ? formatNumber(value, fractionDigits) : formatLength(value, fractionDigits));
  // The determinant is exact at the precision of the emitted matrix.
  const scaled = (value: string): bigint => {
    const [whole = '', fraction = ''] = value.split('.');
    return BigInt(whole + fraction.padEnd(fractionDigits, '0'));
  };
  const line = (operator: string, operands: ReadonlyArray<ContentNumber>): string =>
    `${operands.map(value => number(value)).join(' ')}${operands.length === 0 ? '' : ' '}${operator}\n`;
  const emit = (operator: string, operands: Array<ContentNumber> = []): void => {
    push(line(operator, operands));
  };
  // Formats every operator of a shape before writing any, so an operand that cannot be written leaves the content as it was.
  const emitShape = (commands: ReadonlyArray<PathCommand>): void => {
    const lines = commands.map(([operator, operands]) => line(operator, operands));
    for (const text of lines) {
      push(text);
    }
    pathOpen = true;
  };
  const nonnegative = (value: ContentNumber, name: string): void => {
    if (Number(number(value)) < 0) {
      throw new ValidationError(`${name} must be non-negative`);
    }
  };
  const separationName = (separation: Separation): string => {
    let name = localSeparations.get(separation);
    if (name === undefined) {
      name = hooks.registerSeparation?.(separation) ?? `CS${String(localSeparations.size + 1)}`;
      localSeparations.set(separation, name);
    }
    return name;
  };
  const iccSpaceName = (space: IccBased): string => {
    let name = localIccSpaces.get(space);
    if (name === undefined) {
      if (hooks.registerIccSpace === undefined) {
        throw new ValidationError('an ICCBased colour needs content of the document that created its space', 'foreign-color-space');
      }
      name = hooks.registerIccSpace(space);
      localIccSpaces.set(space, name);
    }
    return name;
  };
  // Writes a colour's operators and gives the colour checked, with components of its own, which becomes the current colour.
  const paintColor = (color: DeviceColor | Separation | IccColor, tint: number | undefined, stroking: boolean): DeviceColor | Separation | IccColor => {
    // A caller without type checking can pass any kind, and indexing the operator table with one it lacks would write `undefined` as the operator.
    const kind: string = color.kind;
    if (kind !== 'Separation' && kind !== 'ICCBased' && !Object.hasOwn(DEVICE_OPERATORS, kind)) {
      throw new InvalidArgumentError('colour kind is not DeviceGray, DeviceRGB, DeviceCMYK, Separation or ICCBased', 'color-kind', 'color');
    }
    if (color.kind === 'ICCBased') {
      if (tint !== undefined) {
        throw new ValidationError('an ICCBased colour does not accept a tint');
      }
      // A colour built by hand rather than by its space's `color`, or the space passed in place of a colour, can carry any number of components, and ISO 32000-1:2008, 8.6.8, Table 74 gives scn one operand per component of the current space.
      const given: { readonly space: unknown; readonly components: unknown } = color;
      const { space } = given;
      const components = Array.isArray(given.components) ? [...color.components] : [];
      // The check calls no method of the space, which can be any object until its document is found to hold it.
      if (
        typeof space !== 'object' ||
        space === null ||
        !('components' in space) ||
        components.length !== space.components ||
        !components.every(component => inColorRange(component))
      ) {
        throw new ValidationError('an ICCBased colour needs as many components in [0, 1] as its space has', 'color-components');
      }
      const operands = line(stroking ? 'SCN' : 'scn', components);
      const name = iccSpaceName(color.space);
      push(`/${name} ${stroking ? 'CS' : 'cs'}\n`);
      push(operands);
      return { kind: 'ICCBased', space: color.space, components };
    }
    if (color.kind === 'Separation') {
      if (tint === undefined || !Number.isFinite(tint) || tint < 0 || tint > 1) {
        throw new ValidationError('separation tint must be in [0, 1]');
      }
      push(`/${separationName(color)} ${stroking ? 'CS' : 'cs'}\n`);
      emit(stroking ? 'SCN' : 'scn', [tint]);
      return color;
    }
    if (tint !== undefined) {
      throw new ValidationError('device colour does not accept a tint');
    }
    const checked = copyColor(color);
    const [nonstroking, stroke] = DEVICE_OPERATORS[checked.kind];
    emit(stroking ? stroke : nonstroking, [...checked.components]);
    return checked;
  };
  const currentConditions = (stroking: boolean): WhiteRequirement => {
    const color = stroking ? state.strokeColor : state.fillColor;
    return {
      stroking,
      color:
        color === 'inherited'
          ? 'inherited'
          : (color.kind === 'DeviceCMYK' || (color.kind === 'ICCBased' && color.space.components === 4)) &&
            // The operand written, since a tint too small for the fraction digits is written as 0.
            color.components.every(component => Number(number(component)) === 0),
      overprint: stroking ? state.overprintStroke : state.overprintFill,
      mode: state.overprintMode === 'inherited' ? 'inherited' : state.overprintMode === 1,
      space: blendingSpace === 'inherited' ? 'inherited' : blendingSpace === 'DeviceCMYK',
    };
  };
  // ISO 32000-1:2008, 8.6.7: "When the overprint mode is 1 (also called nonzero overprint mode), a tint value of 0.0 for a source colour component shall leave the corresponding component of the previously painted colour unchanged."
  // 8.6.7 applies that when the current colour space is DeviceCMYK "(or is implicitly converted to DeviceCMYK)", and 8.6.5.7 says that under that implicit conversion of a CIE-based space the nonzero overprint mode "shall determine the interpretation of colour component values in the space", and 11.7.4.3 applies it only where the group colour space is DeviceCMYK too, so there an all-zero paint in DeviceCMYK or in a four-component ICCBased space, with overprint on, prints on no plate.
  // A writer cannot know whether a reader converts implicitly (8.6.5.7, NOTE 3), and one that does not lets the zero ICCBased paint knock out (11.7.4.3, Table 148); the ICCBased case is refused on the assumption of a reader that matches the profile to its CMYK device.
  // A condition a form inherits is kept as a requirement and settled where the form is placed.
  // Throws for a paint that is invisible white, and returns what records a requirement that depends on inherited state, so that a caller can record it only once the paint is written.
  const assess = (...[requirement, options, message]: [WhiteRequirement, PaintOptions | undefined, string]): (() => void) => {
    const conditions = [requirement.color, requirement.overprint, requirement.mode, requirement.space];
    if (conditions.includes(false) || options?.acknowledgeInvisibleOverprint === true) {
      return () => undefined;
    }
    if (conditions.every(condition => condition === true)) {
      throw new ValidationError(message, 'invisible-overprint');
    }
    return () => {
      whiteRequirements.set(JSON.stringify(requirement), requirement);
    };
  };
  const WHITE_MESSAGE =
    'Writer policy: all-zero DeviceCMYK or four-component ICCBased colour with overprint mode 1 leaves underlying colorants unchanged and prints on no plate; pass acknowledgeInvisibleOverprint: true to acknowledge';
  const assessPaint = (stroking: boolean, options?: PaintOptions): (() => void) => assess(currentConditions(stroking), options, WHITE_MESSAGE);
  const assessGroup = (summary: ContentSummary, options?: PaintOptions): Array<() => void> =>
    summary.whiteRequirements.map(requirement => {
      const current = currentConditions(requirement.stroking);
      return assess(
        {
          stroking: requirement.stroking,
          color: settledCondition(requirement.color, current.color),
          overprint: settledCondition(requirement.overprint, current.overprint),
          mode: settledCondition(requirement.mode, current.mode),
          space: settledCondition(requirement.space, current.space),
        },
        options,
        'Writer policy: all-zero DeviceCMYK or four-component ICCBased colour inside this group gets overprint mode 1 from the graphics state here and prints on no plate; pass acknowledgeInvisibleOverprint: true to acknowledge',
      );
    });
  const pathBuilder: PathBuilder = {
    // ISO 32000-1:2008, 8.5.2, Table 59 defines m, l, c, re, and h as path construction operators.
    moveTo: (...coordinates): PathBuilder => {
      outsideText();
      emit('m', coordinates);
      pathOpen = true;
      return pathBuilder;
    },
    lineTo: (...coordinates): PathBuilder => {
      outsideText();
      emit('l', coordinates);
      pathOpen = true;
      return pathBuilder;
    },
    curveTo: (...coordinates): PathBuilder => {
      outsideText();
      emit('c', coordinates);
      pathOpen = true;
      return pathBuilder;
    },
    rect: (...coordinates): PathBuilder => {
      outsideText();
      emit('re', coordinates);
      pathOpen = true;
      return pathBuilder;
    },
    close: (): PathBuilder => {
      outsideText();
      emit('h');
      pathOpen = true;
      return pathBuilder;
    },
    circle: (cx, cy, r): PathBuilder => {
      outsideText();
      nonnegative(r, 'circle radius');
      emitShape(ellipseCommands(cx, cy, r, r));
      return pathBuilder;
    },
    ellipse: (cx, cy, rx, ry): PathBuilder => {
      outsideText();
      nonnegative(rx, 'ellipse radius');
      nonnegative(ry, 'ellipse radius');
      emitShape(ellipseCommands(cx, cy, rx, ry));
      return pathBuilder;
    },
    // A path under construction has a current point (ISO 32000-1:2008, 8.5.2.1), which the arc joins with a line, as PostScript's arc operator does.
    arc: (cx, cy, r, startAngle, sweepAngle): PathBuilder => {
      outsideText();
      nonnegative(r, 'arc radius');
      emitShape(arcCommands(cx, cy, r, startAngle, sweepAngle, pathOpen ? 'l' : 'm'));
      return pathBuilder;
    },
  };
  const content: ContentBuilder = {
    save: (): void => {
      outsidePath(STATE_CHANGE);
      reach(depth + 1);
      depth++;
      stack.push({ ...state });
      emit('q');
    },
    restore: (): void => {
      outsidePath(STATE_CHANGE);
      if (depth === optionalContentSaveDepth) {
        throw new ValidationError('a graphics state save must be restored in the scope that made it', 'optional-content-scope');
      }
      if (depth === 0) {
        throw new ValidationError('graphics state restore has no matching save');
      }
      depth--;
      const previous = stack.pop();
      if (previous !== undefined) {
        state = previous;
      }
      emit('Q');
    },
    // ISO 32000-1:2008, 8.4.4, Table 57 writes cm with six separate numeric operands.
    transform: (...matrix): void => {
      outsidePath(STATE_CHANGE);
      emit('cm', matrix);
    },
    path: (draw): void => {
      outsideText();
      draw(pathBuilder);
    },
    // ISO 32000-1:2008, 8.5.3.1, Table 60 defines f, f*, S, B, and B* as path-painting operators.
    fill: (rule, options): void => {
      outsideText();
      const record = assessPaint(false, options);
      emit(rule === 'evenodd' ? 'f*' : 'f');
      record();
      pathOpen = false;
    },
    stroke: (options): void => {
      outsideText();
      const record = assessPaint(true, options);
      emit('S');
      record();
      pathOpen = false;
    },
    fillAndStroke: (rule, options): void => {
      outsideText();
      const recordFill = assessPaint(false, options);
      const recordStroke = assessPaint(true, options);
      emit(rule === 'evenodd' ? 'B*' : 'B');
      recordFill();
      recordStroke();
      pathOpen = false;
    },
    clip: (rule): void => {
      outsideText();
      // ISO 32000-1:2008, 8.5.4 applies W or W* before the path-ending n operator.
      emit(rule === 'evenodd' ? 'W*' : 'W');
      emit('n');
      pathOpen = false;
    },
    lineWidth: (width): void => {
      outsidePath(STATE_CHANGE);
      // ISO 32000-1:2008, 8.4.3.2 allows width 0 for the thinnest device line but says device-dependent hairlines should not be used.
      nonnegative(width, 'line width');
      emit('w', [width]);
    },
    // ISO 32000-1:2008, 8.4.4, Table 57 defines j, J, M, and d as graphics state operators.
    lineJoin: (join): void => {
      outsidePath(STATE_CHANGE);
      emit('j', [{ miter: 0, round: 1, bevel: 2 }[join]]);
    },
    lineCap: (cap): void => {
      outsidePath(STATE_CHANGE);
      emit('J', [{ butt: 0, round: 1, square: 2 }[cap]]);
    },
    miterLimit: (limit): void => {
      outsidePath(STATE_CHANGE);
      // ISO 32000-1:2008, 8.4.3.5: "The miter limit shall impose a maximum on the ratio of the miter length to the line width"; that ratio is 1 / sin(φ / 2), never below 1.
      if (Number(number(limit)) < 1) {
        throw new ValidationError('miter limit must be at least 1');
      }
      emit('M', [limit]);
    },
    dash: (array, phase): void => {
      outsidePath(STATE_CHANGE);
      // ISO 32000-1:2008, 8.4.3.6 permits an empty array for a solid line, but a nonempty dash array shall not be all zero.
      for (const value of array) {
        nonnegative(value, 'dash length');
      }
      if (array.length > 0 && !array.some(value => Number(number(value)) > 0)) {
        throw new ValidationError('dash array must contain a positive length after rounding');
      }
      nonnegative(phase, 'dash phase');
      push(`[${array.map(value => number(value)).join(' ')}] ${number(phase)} d\n`);
    },
    fillColor: (color, tint): void => {
      afterPath(STATE_CHANGE);
      state.fillColor = paintColor(color, tint, false);
    },
    strokeColor: (color, tint): void => {
      afterPath(STATE_CHANGE);
      state.strokeColor = paintColor(color, tint, true);
    },
    graphicsState: (options): void => {
      afterPath(STATE_CHANGE);
      const normalized = normalizeGraphicsState(options, state, mask => {
        if (hooks.softMask === undefined) {
          throw new ValidationError('a soft mask needs content of the document that created its group', 'soft-mask');
        }
        const checked = hooks.softMask(mask);
        // The mask's group is a form of its own, painted with what follows (ISO 32000-1:2008, 11.6.5.2).
        reach(depth + 1 + (hooks.groupSummary?.(checked.group) ?? EMPTY_SUMMARY).depth);
        return checked;
      });
      const key = JSON.stringify([
        normalized.fillAlpha,
        normalized.strokeAlpha,
        normalized.blendMode,
        normalized.overprintStroke,
        normalized.overprintFill,
        normalized.overprintMode,
        softMaskKey(normalized.softMask, maskGroups),
      ]);
      let name = localStates.get(key);
      if (name === undefined) {
        name = hooks.registerGraphicsState?.(normalized) ?? `GS${String(localStates.size + 1)}`;
        localStates.set(key, name);
      }
      push(`/${name} gs\n`);
    },
    shading: (shading): void => {
      outsidePath('a shading cannot be painted');
      const name = hooks.registerShading?.(shading);
      if (name === undefined) {
        throw new ValidationError('a shading needs content of the document that created it', 'foreign-shading');
      }
      push(`/${name} sh\n`);
    },
    image: (image, matrix, options): void => {
      outsidePath('an image cannot be drawn');
      const record = hooks.imageMask?.(image) === true ? assessPaint(false, options) : undefined;
      reach(depth + 1);
      let name = localImages.get(image);
      if (name === undefined) {
        name = hooks.registerImage?.(image) ?? `Im${String(localImages.size + 1)}`;
        localImages.set(image, name);
      }
      // ISO 32000-1:2008, 8.9.4 paints an image XObject into the unit square under the current transformation matrix.
      emit('q');
      emit('cm', matrix);
      push(`/${name} Do\n`);
      emit('Q');
      record?.();
    },
    form: (form, matrix): void => {
      outsidePath('a form cannot be drawn');
      if (matrix.some(value => (typeof value === 'number' ? !Number.isFinite(value) : value.denominator <= 0n))) {
        throw new InvalidArgumentError('form matrix must consist of finite numbers', 'invalid-form-matrix');
      }
      const [a, b, c, d, e, f] = matrix;
      const [ax, ay, bx, by] = [toRational(a), toRational(b), toRational(c), toRational(d)] as const;
      if (ax.numerator * by.numerator * ay.denominator * bx.denominator === ay.numerator * bx.numerator * ax.denominator * by.denominator) {
        throw new InvalidArgumentError('form matrix must be invertible', 'invalid-form-matrix');
      }
      const [writtenA, writtenB, writtenC, writtenD] = [
        formatRational(ax, fractionDigits),
        formatRational(ay, fractionDigits),
        formatRational(bx, fractionDigits),
        formatRational(by, fractionDigits),
      ] as const;
      if (scaled(writtenA) * scaled(writtenD) === scaled(writtenB) * scaled(writtenC)) {
        throw new InvalidArgumentError('form matrix must be invertible at the written precision', 'invalid-form-matrix');
      }
      const transform = [writtenA, writtenB, writtenC, writtenD, number(e), number(f)].join(' ');
      reach(depth + 2);
      const resource = hooks.registerForm?.(form);
      if (resource === undefined) {
        throw new ValidationError('a placed form needs a target document', 'foreign-form');
      }
      // ISO 32000-1:2008, 8.4.2 and 8.5.2: the path is outside the saved graphics state. End it before Q restores the caller's clip.
      push(`q\n${transform} cm\n/${resource.reset} gs\n0 g\n0 G\n0 Tc\n0 Tw\n100 Tz\n0 TL\n0 Ts\n0 Tr\n/${resource.name} Do\nn\nQ\n`);
    },
    group: (group, matrix, options): void => {
      outsidePath('a group cannot be drawn');
      const summary = hooks.groupSummary?.(group) ?? EMPTY_SUMMARY;
      // The placement's own q, then Do, which ISO 32000-1:2008, 8.10.1 says "Saves the current graphics state", then the form's own nesting.
      reach(depth + 2 + summary.depth);
      const records = assessGroup(summary, options);
      let name = localGroups.get(group);
      if (name === undefined) {
        name = hooks.registerGroup?.(group) ?? `Fm${String(localGroups.size + 1)}`;
        localGroups.set(group, name);
      }
      emit('q');
      emit('cm', matrix);
      push(`/${name} Do\n`);
      emit('Q');
      for (const record of records) {
        record();
      }
    },
    optionalContent: (group, draw): void => {
      outsideText();
      betweenPaths();
      const name = hooks.registerOptionalContentGroup?.(group);
      if (name === undefined) {
        throw new ValidationError('optional content needs a group created by this document', 'foreign-optional-content-group');
      }
      const previous = optionalContentSaveDepth;
      optionalContentSaveDepth = depth;
      // ISO 32000-1:2008, 8.11.3.2 and 14.6.2: the OC tag takes a named property list and brackets complete graphics objects.
      push(`/OC /${name} BDC\n`);
      try {
        draw(content);
        betweenPaths();
        if (depth !== optionalContentSaveDepth) {
          throw new ValidationError('balance graphics state saves inside optional content', 'optional-content-scope');
        }
        emit('EMC');
      } catch (error: unknown) {
        broken ??= new ValidationError('an optional content callback left its marked-content sequence open', 'optional-content-scope');
        throw error;
      } finally {
        optionalContentSaveDepth = previous;
      }
    },
    text: (draw): void => {
      outsidePath('a text object cannot start');
      inText = true;
      try {
        writeTextObject(
          {
            push,
            number,
            state: () => state,
            registerFont: font => {
              let name = localFonts.get(font);
              if (name === undefined) {
                name = hooks.registerFont?.(font) ?? `F${String(localFonts.size + 1)}`;
                localFonts.set(font, name);
              }
              return name;
            },
            prepareText: (font, text, placeMarks, missingGlyph) => {
              if (hooks.prepareText === undefined) {
                throw new ValidationError('this content has no document to encode text with');
              }
              return hooks.prepareText(font, text, placeMarks, missingGlyph);
            },
            prepareGlyphs: (font, clusters) => {
              if (hooks.prepareGlyphs === undefined) {
                throw new InvalidArgumentError('glyph drawing needs an embedded font', 'glyph-font');
              }
              return hooks.prepareGlyphs(font, clusters);
            },
            checkFill: options => assessPaint(false, options),
          },
          draw,
        );
      } catch (error: unknown) {
        broken ??= new ValidationError('a text callback threw, leaving its text object open, so the content can draw nothing more', 'text-object');
        throw error;
      } finally {
        inText = false;
      }
    },
  };

  Object.freeze(content);
  return {
    content,
    finish: (): FinishedContent => {
      ensureWhole();
      // ISO 32000-1:2008, 8.4.1, Tables 52 and 53: the path is no part of the graphics state, so the Q written after this content would leave it to the next paint.
      if (pathOpen) {
        throw new ValidationError('a path was neither painted nor clipped; paint it, or clip with it, before the callback returns', 'text-object');
      }
      if (depth !== 0) {
        throw new ValidationError('graphics state save and restore must be balanced');
      }
      finished = true;
      return {
        data: new TextEncoder().encode(commands.join('')),
        summary: { whiteRequirements: [...whiteRequirements.values()], depth: deepest },
      };
    },
  };
};
