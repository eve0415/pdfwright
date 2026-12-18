import type { InspectWarningCode } from '../content/inspectWarning.ts';
import type { InterpretOptions } from '../content/interpreter.ts';
import type { OptionalContentReading, OptionalContentSelection } from '../content/optionalContent.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PagePlacement } from '../document/pageGeometry.ts';
import type { CMapProvider } from '../font/cmap/cmapProvider.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { PdfDictionaryEntries } from '../object/pdfObject.ts';
import type { DeviceSpace, RenderSize } from './page/deviceSpace.ts';
import type { FontProvider } from './page/drawText.ts';
import type { RenderWarning, RenderWarningKind } from './page/renderWarnings.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { createColorTransform } from '../color/createColorTransform.ts';
import { srgbColorSource } from '../color/srgbSource.ts';
import { HELD_FONTS_HELD } from '../content/fontSelections.ts';
import { CLIP_PATHS_HELD, DEFAULT_KEPT_CONTENT_BYTES, interpretPage, KEPT_GRAPHICS_STATES } from '../content/interpreter.ts';
import { OptionalContent, selectedGroups } from '../content/optionalContent.ts';
import { holdDocument, nestHeld } from '../document/documentHeld.ts';
import { heldBytesCap, internalsOf, processedBytesCap, withCappedDocumentOperation } from '../document/documentInternals.ts';
import { HeldBytes } from '../document/heldBytes.ts';
import { inherited } from '../document/loadedPage.ts';
import { currentMeter } from '../document/operation.ts';
import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { FONT_CACHE_HELD } from '../font/boundedFonts.ts';
import { FontCache } from '../font/fontCache.ts';
import { dictionaryOf } from '../font/fontValues.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { pdfName } from '../object/pdfObject.ts';

import { MAX_COLORANT_NAME_BYTES, MAX_OMITTED_COLORANTS, OmittedColorants } from './colour/omittedColorants.ts';
import { KEPT_SPACES_HELD, RenderColours } from './colour/renderColour.ts';
import { compositeOntoPaper } from './composite.ts';
import { GLYPH_OUTLINE_HELD } from './glyph/glyphOutlineCache.ts';
import { ImageReads } from './image/imageReads.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledBound, scaledCount } from './keptStateScale.ts';
import { ClipChain } from './page/clipChain.ts';
import { deviceSpace } from './page/deviceSpace.ts';
import { PageDrawer } from './page/drawPage.ts';
import { FontProviderError, TextDrawer } from './page/drawText.ts';
import { MissingAppearances } from './page/missingAppearances.ts';
import { PaintColours, SHADING_HELD } from './page/paintColour.ts';
import { RenderCharges } from './page/renderCharges.ts';
import { PendingWarnings, RenderWarnings } from './page/renderWarnings.ts';
import { MAX_PATH_SEGMENTS } from './path.ts';
import { readPageGeometry } from './readPageGeometry.ts';
import { RenderMemory } from './renderMemory.ts';
import { Frames } from './transparency/frames.ts';
import { SoftMasks } from './transparency/softMasks.ts';
import { TransferTables } from './transparency/transfer.ts';

export type { MissingFontReason } from './page/drawText.ts';

const RESOURCES = pdfName('Resources').bytes;

/** A page boundary renderPage can draw: the page is drawn inside the box, intersected with the MediaBox (ISO 32000-1:2008, 14.11.2). */
export type RenderBox = 'CropBox' | 'MediaBox' | 'BleedBox' | 'TrimBox' | 'ArtBox';

/** A colorant's name as `omitColorants` takes it: its bytes with `#xx` escapes decoded, as `listColorants` gives `ColorantUse.name`, or a string, which stands for its UTF-8 bytes, as a Separation's name given as a string is written. */
export type ColorantName = string | Uint8Array;

/** Options for renderPage. */
export interface RenderPageOptions {
  /** The size of the result, by default `{ kind: 'fit', width: 1024, height: 1024 }`. */
  readonly size?: RenderSize;
  /** The page boundary drawn, by default `CropBox`. */
  readonly box?: RenderBox;
  /** `default` (the default) hides the optional content the document's default configuration turns off; `print` does so too, except that a group whose usage dictionary has a Print PrintState takes that state, as some renderers print it; `ignore` draws everything; an `OptionalContentSelection` turns on the listed groups whose references `on` holds and turns off every other, reading membership dictionaries, OC entries and the configuration's Intent as `default` does (ISO 32000-1:2008, 8.11.4.3, Table 101). `ignore` is not every group on, since a membership dictionary with policy AllOff or a visibility expression `[/Not …]` hides its content when every group is on. */
  readonly optionalContent?: 'default' | 'ignore' | 'print' | OptionalContentSelection;
  /** Which annotations' normal appearances are drawn over the page: those displayed on a screen, neither Hidden nor NoView (`view`, the default), those that print (`printable`), or none. Each annotation of an Annots array an edit set, written in a page dictionary an edit set or as an object an edit set or added, is charged 1,024 processed bytes before it is read, since no parse charges it. */
  readonly annotations?: 'view' | 'printable' | 'none';
  /** `honour` (the default) converts device colours through the document's output intent profile; `ignore` reads none. */
  readonly outputIntent?: 'honour' | 'ignore';
  /** A CMYK ICC profile that converts DeviceCMYK where neither a DefaultCMYK space nor an honoured output intent applies, in place of the built-in default CMYK profile. */
  readonly defaultCmykProfile?: Uint8Array;
  /** `paper` (the default) composites the page onto opaque white, as the page group is composited onto the paper (ISO 32000-1:2008, 11.4.7); `transparent` leaves it on transparent black. */
  readonly background?: 'paper' | 'transparent';
  /** Colorants whose paints are left out, as if the page did not paint them, at most 256 names of at most 127 bytes each, compared with the names of Separation and DeviceN spaces exactly, byte for byte: a paint in a Separation space whose colorant is named, or in a DeviceN space all of whose colorants other than None are named, is not drawn, and a DeviceN space only some of whose colorants are named is drawn with their tints at 0, as docs/rendering.md describes. Paints drawn while a soft mask's group is drawn, the forms, groups and soft masks inside it included, are drawn as without the option, since ISO 32000-1:2008, 11.7.3 makes no spot colorant available there. Process colours are never left out, whatever the names, so naming Cyan leaves out a Separation space named Cyan and not DeviceCMYK's cyan. A string must be well formed, without a lone surrogate. Empty, the default, leaves out nothing. */
  readonly omitColorants?: ReadonlyArray<ColorantName>;
  /** Gives a font program for a font whose own program cannot be drawn, called once per font and request; what it throws propagates from renderPage unchanged. */
  readonly fontProvider?: FontProvider;
  /** Supplies predefined CMaps that Type 0 fonts name, as for text extraction. */
  readonly cmapProvider?: CMapProvider;
  /** The most pixels the page buffer may hold, by default 2,097,152; past it ResourceLimitError `max-render-pixels` is thrown before anything is allocated. An area whose RGBA bytes, four a pixel, would pass 2^53 − 1 throws `max-render-pixels` whatever this is, so any value above 2,251,799,813,685,247 acts as that value, and a page buffer this admits that the engine cannot allocate throws ResourceLimitError `allocation-failed`. */
  readonly maxPixels?: number;
  /** The most bytes the rendering buffers other than the page's may hold at once, by default 33,554,432 (32 MiB); an object whose buffers would pass it is skipped with a `paint-not-drawn` warning, an image whose own buffers would pass it is drawn as a grey placeholder with an `image-over-limit` warning, a transparency group whose buffer would pass it is drawn directly, and unmasked when it has a soft mask, and a soft mask whose buffers would pass it is not applied, each with a `transparency-approximated` warning. */
  readonly maxRenderBytes?: number;
  /**
   * The most bytes the call may hold at once as its holders count them, a non-negative safe integer, capped by the document's own `LoadOptions.maxHeldBytes`; absent, the default, the document's cap alone bounds the call, and without one nothing does. A call made while another bounded call on the document runs, such as a render from `fontProvider`, also counts what it holds of its own in the enclosing call's bound, which bounds it even without a bound of its own, and what the document holds is counted once, in the outermost call (CWE-770). It counts the page's pixels, the drawing buffers `maxRenderBytes` counts, the caches the call keeps across paints, at the multiples of what they count that docs/rendering.md gives, what the content interpreter holds of operands, shown glyphs, dash arrays, fonts, clipping paths and kept content, and what the document holds during the call: its caches of parsed objects and decoded object streams and, for a document read from a RandomAccessSource, its cache of pages and its index of `endstream` keywords, as full as they are, and its cross-reference index, the warnings it kept when loadDocument returned and its edited objects, as they are when the call starts. The count is of deterministic figures, not of the heap, so identical input and options are counted identically, and docs/rendering.md lists what it leaves out.
   * When a reservation does not fit, the document's caches first drop what they keep, least recently used first, to be read and charged again when next needed. A reservation of one paint's drawing buffers that still does not fit skips that paint with a `paint-not-drawn` warning whose reason is `max-held-bytes`, as `maxRenderBytes` does, an image's drawing it as the grey placeholder with an `image-over-limit` warning, a transparency group's buffer drawing the group directly and a soft mask's leaving the paints under it unmasked, each with a `transparency-approximated` warning; any other ends the page with ResourceLimitError `max-held-bytes`, whose detail names the holder, which every tolerant reader lets through (`mustPropagate`).
   */
  readonly maxHeldBytes?: number;
  /** The most bytes the call may process, capped by the document's own limit; beside the content and objects read and the drawing work, each warning of the content interpreter of a kind a render warning reports, repeats included, is charged one byte for each UTF-16 code unit of its detail. */
  readonly maxProcessedBytes?: number;
  /** The content operations the page may execute, counting those of a form, tiling pattern cell, Type 3 glyph procedure, soft-mask group or annotation appearance each time it is drawn, by default 10,000,000 as for `walkPaints`; past it ResourceLimitError `max-operations` ends the page. Lowering it bounds the time spent on content that draws little or nothing, such as operators the renderer ignores, which the processed-bytes meter charges only their bytes. */
  readonly maxOperations?: number;
  /** The decoded content bytes the page may lex, counting a form's, tiling pattern cell's, glyph procedure's, soft-mask group's or annotation appearance's content each time it is drawn, by default 268,435,456 (256 MiB) as for `walkPaints`; past it ResourceLimitError `max-content-bytes` ends the page. Lowering it bounds the content read, comments and other bytes that make no operation included. */
  readonly maxContentBytes?: number;
  /** The glyphs the page's text may show, counting text in a form, tiling pattern cell, Type 3 glyph procedure, soft-mask group or annotation appearance each time it is drawn, by default 1,000,000 as for `walkPaints`; past it ResourceLimitError `max-glyphs` ends the page. Lowering it bounds the glyphs drawn, and so the outlines read and filled for them. */
  readonly maxGlyphs?: number;
  /** The most bytes the decoded font programs the call holds may count, by default 25,165,824 (24 MiB), each program counted at 1,024 bytes beside its data, with a CFF program's charset and Font DICTs, and, as reading its glyphs parses or keeps them, its cmap subtable lookups, post names and refused glyphs and, for a TrueType program, 56 bytes for each unit of the component glyphs it keeps for reuse, at most 65,536 units (3,670,016 bytes); past it the least recently used embedded program is dropped and read again, at its charge, when it is needed, and a single program that alone counts more is not drawn, its glyphs drawn as boxes with a `font-not-drawn` warning. */
  readonly maxFontBytes?: number;
  /**
   * The most bytes the quantized DCT coefficients of one JPEG image may hold while it is decoded, by default 41,943,040 (40 MiB): a progressive JPEG, or a sequential one in several scans, keeps every coefficient of the image until its last scan, 128 bytes for each 8 by 8 block of each component, so the default admits about 14 megapixels with 4:2:0 sampling, 7 with three components unsampled, 5.2 in CMYK and 21 in grey. The bound is checked before the coefficients are allocated; an image drawn reduced far enough that each cell of its grid spans at least 8 samples of every component's own grid, 8 × Hmax / Hi of its samples across and 8 × Vmax / Vi down for each component's sampling factors, eightfold when no component is subsampled, is decoded at an eighth of its size, 2 bytes a block, and one past the bound that is not is drawn as a grey placeholder with an `image-over-limit` warning. A JPEG in one sequential scan keeps no coefficients. A positive safe integer.
   * An image's samples are read row by row and never held whole, so their size is not bounded by an option: its declared size counts against the document's `maxImageBytes`, which ends the page past it. Its filters are decoded as a stream as the rows are read, the buffers of a chain other than a lone FlateDecode without a predictor counted against `maxRenderBytes`, except the filters before a DCTDecode filter, whose output the JPEG decoder reads whole: that output is decoded whole within the document's `maxDecodedBytes`, past which the image is drawn as a grey placeholder with an `image-over-limit` warning.
   */
  readonly maxCoefficientBytes?: number;
  /**
   * Which FlateDecode or LZWDecode predictor rows an image's data is decoded with: `within-image-row`, the default, those no longer than the image's row, for every predictor in a chain decoded as a stream, an image whose predictor row is longer being drawn as a grey placeholder with an `image-over-limit` warning whose reason is `predictor-row-bytes`; `any`, every one. The filters before a DCTDecode filter produce JPEG data rather than the image's rows and are decoded whole within `maxDecodedBytes`, so their predictors are decoded in either mode.
   * ISO 32000-1:2008, 7.4.4.3, Table 8 gives a predictor its own Colors, BitsPerComponent and Columns, so its rows can differ from the image's; an image whose predictor rows are shorter is drawn in either mode.
   */
  readonly predictorRows?: 'within-image-row' | 'any';
  /**
   * The scale, in bytes, of the bounds on the state a call keeps across paints, by default 33,554,432 (32 MiB), a non-negative safe integer: it bounds nothing itself, and the byte bounds it scales add up to 36.5 MiB at the default; every bound it scales is multiplied by `keptStateScaleBytes / 33,554,432` and rounded down, a count of entries kept at least 1, so that at the default every bound is the one docs/rendering.md gives. It scales the colour resolver's 16 MiB of kept spaces, which is also the most one colour space may count before it is refused with a `colour-space-unreadable` warning whose reason is `color-space-bytes`, and its 256 spaces, 1,024 converted colours and 32,768 key characters; the 4 MiB of kept shading colours in 64 shadings, which is also the most building one shading's Functions or one soft mask's transfer function may count before it is refused with `shading-function-bytes`; the 4 MiB of kept transfer tables in 256; the 4 MiB glyph outline cache; the 4 MiB of decoded form, soft-mask group and annotation appearance content kept for later draws, which track at most 8,192 streams for keeping, each counted at 512 bytes of records; the entries of 1,024 fonts, the readings of 1,024 image dictionaries and the field types of 1,024 parent fields kept; the 4,096 graphics states `gs` read that are kept; and the 8,192 clipping paths a page keeps at once and the 4,718,592 bytes their paths, text clip glyphs and the fonts of those glyphs may count, past which ResourceLimitError `clip-paths` ends the page.
   * A lower value makes the caches drop and read again sooner, at their charge, and refuses a colour space, a shading's Functions or a transfer function that counts more than its scaled bound, and ends a page that keeps more clipping paths than their scaled bounds, as each does past its default, and can make the colour resolver, which keeps a space by its object but warns under the name the space was first met by (its resource name, the family name an inline image or a shading gives it, or none for a transparency group's colour space), warn again for a space it dropped and reads again under another name, and can make an image XObject that the document's parsed-object cache drops and parses again count against the document's `maxImageBytes` again, so that near that limit a page can end with `max-image-bytes` at one value and not at another; whether a colour space is drawn or refused never depends on the spaces resolved before it; at 0 every byte bound is 0, so that no colour space but a device space given as a name and replaced by no Default space, or the Pattern space given as a name, is drawn, no shading Function or transfer function is built, nothing is kept in the byte-bounded caches, and a page that keeps a clipping path, the BBox of a form drawn among them, ends with `clip-paths`.
   * A value above the default raises each bound in proportion, and the memory it holds with it, so that at the largest safe integer the state kept is bounded in practice only by `maxProcessedBytes`, `maxOperations` and the content; the colour resolver's 1,024 warnings, the page's warnings and the content interpreter's 16 MiB of fonts keep their bounds at every value.
   */
  readonly keptStateScaleBytes?: number;
}

/** A rendered page: `width` by `height` pixels of 8-bit sRGB with straight alpha, four bytes a pixel, rows top to bottom, and what was drawn otherwise than the page describes. */
export interface RenderedPage {
  readonly width: number;
  readonly height: number;
  /** The width of the rotated box drawn, in points: default user space units multiplied by the UserUnit (ISO 32000-1:2008, 7.7.3.3, Table 30), as `LoadedPage.geometry` gives it. */
  readonly pageWidth: number;
  /** The height of the rotated box drawn, in points, as `LoadedPage.geometry` gives it. */
  readonly pageHeight: number;
  readonly rgba: Uint8ClampedArray<ArrayBuffer>;
  readonly warnings: ReadonlyArray<RenderWarning>;
}

/**
 * The bytes the paths, text clip glyphs and the fonts of those glyphs may count at once, `maxClipPathBytes` of the interpretation, at the default keptStateScaleBytes, which scales it: 4.5 MiB, past which ResourceLimitError `clip-paths` ends the page.
 * It exceeds the largest clipping path the renderer draws, 4,325,393 bytes: MAX_PATH_SEGMENTS curves, each in a subpath of its own, two verb bytes and four points of 16 bytes each, and a last move of 17 bytes, so that no clipping path that can be drawn ends a page alone; text clips count 164 bytes a glyph and each font of their glyphs at least 768 bytes once for each text object (DrawFont `counted`), so that more than 28,771 glyphs kept in clips at once end the page, and fewer beside their fonts: 28,765 glyphs in one Helvetica written directly in the page's resources, which counts 1,181 bytes.
 */
const RENDER_CLIP_PATH_BYTES = 4_718_592;

/** The clipping paths a page keeps at once, `maxClipPaths` of the interpretation, at the default keptStateScaleBytes, which scales it: 8,192: measured on Node 26, the clipping paths kept hold up to about 10.2 MiB of records between the interpreter's nodes and the renderer's records, as 8,191 triangle clips do, and 8,191 clipping rectangles about 7.5 MiB with their paths, about 960 bytes each, beside a mask for a node that is not a rectangle, which maxRenderBytes reserves; past it ResourceLimitError `clip-paths` ends the page. */
const RENDER_CLIP_PATHS = 8192;

/** The limits a render gives the content interpretation beside the document's own. */
export type RenderInterpretation = Pick<
  InterpretOptions,
  'maxClipPaths' | 'maxClipPathBytes' | 'maxDrawnClipSegments' | 'maxDrawnPathSegments' | 'maxKeptContentBytes' | 'maxKeptGraphicsStates'
>;

// The limits renderPage gives the content interpretation under `keptStateScaleBytes`, which scales the clipping paths kept, their bytes, the content kept and the graphics states kept.
const renderInterpretation = (keptStateScaleBytes: number): RenderInterpretation => ({
  maxClipPaths: scaledCount(RENDER_CLIP_PATHS, keptStateScaleBytes),
  maxClipPathBytes: scaledBound(RENDER_CLIP_PATH_BYTES, keptStateScaleBytes),
  maxDrawnClipSegments: MAX_PATH_SEGMENTS,
  maxDrawnPathSegments: MAX_PATH_SEGMENTS,
  maxKeptContentBytes: scaledBound(DEFAULT_KEPT_CONTENT_BYTES, keptStateScaleBytes),
  maxKeptGraphicsStates: scaledCount(KEPT_GRAPHICS_STATES, keptStateScaleBytes),
});

const BOXES: ReadonlySet<unknown> = new Set<RenderBox>(['CropBox', 'MediaBox', 'BleedBox', 'TrimBox', 'ArtBox']);
const OPTIONAL_CONTENT: ReadonlySet<unknown> = new Set(['default', 'ignore', 'print']);
const ANNOTATIONS: ReadonlySet<unknown> = new Set(['view', 'printable', 'none']);
const OUTPUT_INTENT: ReadonlySet<unknown> = new Set(['honour', 'ignore']);
const BACKGROUND: ReadonlySet<unknown> = new Set(['paper', 'transparent']);
const PREDICTOR_ROWS: ReadonlySet<unknown> = new Set(['within-image-row', 'any']);
// The coefficient bytes one JPEG image may hold while it is decoded, when the caller gives no maxCoefficientBytes.
const DEFAULT_COEFFICIENT_BYTES = 41_943_040;

const DEFAULT_SIZE: RenderSize = { kind: 'fit', width: 1024, height: 1024 };

// An option refused, named by its path below the options, or the options themselves.
const refused = (name: string, value: unknown, expected: string): InvalidArgumentError =>
  new InvalidArgumentError(`renderPage: ${name} ${shownValue(value)} is not ${expected}`, 'render-options', name === 'options' ? name : `options.${name}`);

const oneOf = <T extends string>(name: string, value: unknown, allowed: ReadonlySet<unknown>, fallback: T, isT: (value: unknown) => value is T): T => {
  if (value === undefined) {
    return fallback;
  }
  if (!allowed.has(value) || !isT(value)) {
    throw refused(name, value, `one of ${[...allowed].join(', ')}`);
  }
  return value;
};

const count = (name: string, value: unknown): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw refused(name, value, 'a non-negative safe integer');
  }
  return value;
};

const positiveCount = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw refused(name, value, 'a positive safe integer');
  }
  return value;
};

const sizeOf = (value: unknown): RenderSize => {
  if (value === undefined) {
    return DEFAULT_SIZE;
  }
  if (typeof value !== 'object' || value === null || !('kind' in value)) {
    throw refused('size', value, 'a resolution or fit size');
  }
  if (value.kind === 'resolution') {
    const pixelsPerInch = 'pixelsPerInch' in value ? value.pixelsPerInch : undefined;
    if (typeof pixelsPerInch !== 'number' || !Number.isFinite(pixelsPerInch) || pixelsPerInch <= 0) {
      throw refused('size.pixelsPerInch', pixelsPerInch, 'a positive finite number');
    }
    return { kind: 'resolution', pixelsPerInch };
  }
  if (value.kind === 'fit') {
    return {
      kind: 'fit',
      width: positiveCount('size.width', 'width' in value ? value.width : undefined),
      height: positiveCount('size.height', 'height' in value ? value.height : undefined),
    };
  }
  throw refused('size.kind', value.kind, 'one of resolution, fit');
};

// An option refused whose value is a string, quoted where it has at most 127 code units and otherwise shown by its length alone, so that the message does not grow with the string.
const refusedString = (name: string, value: string, expected: string): InvalidArgumentError =>
  value.length > MAX_COLORANT_NAME_BYTES
    ? new InvalidArgumentError(
        `renderPage: ${name}, a string of ${String(value.length)} UTF-16 code units, is not ${expected}`,
        'render-options',
        `options.${name}`,
      )
    : refused(name, value, expected);

// A plain view of the bytes a Uint8Array item holds, refused with `detached-input` naming the item where its buffer is detached or the view is out of bounds of a shrunk resizable buffer.
const borrowedName = (name: string, item: Uint8Array): Uint8Array => {
  try {
    return borrowBytes(item);
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError && error.reason === 'detached-input') {
      throw new InvalidArgumentError(`renderPage: ${name} ${error.message}`, 'detached-input', `options.${name}`);
    }
    throw error;
  }
};

// The colorant names `omitColorants` holds, each as its bytes, copied, or undefined when it names none; each item is read once, and none before its length is checked.
const omittedNames = (value: unknown): Array<Uint8Array> | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw typeof value === 'string'
      ? refusedString('omitColorants', value, 'an array of colorant names')
      : refused('omitColorants', value, 'an array of colorant names');
  }
  const { length } = value;
  if (length > MAX_OMITTED_COLORANTS) {
    throw refused('omitColorants', value, `an array of at most ${String(MAX_OMITTED_COLORANTS)} colorant names`);
  }
  const names: Array<Uint8Array> = [];
  for (let index = 0; index < length; index++) {
    const item: unknown = value[index];
    const name = `omitColorants[${String(index)}]`;
    let bytes: Uint8Array;
    if (typeof item === 'string') {
      // UTF-8 has at least one byte for each UTF-16 code unit, so a longer string is refused before it is encoded.
      if (item.length > MAX_COLORANT_NAME_BYTES) {
        throw refusedString(name, item, `a colorant name of at most ${String(MAX_COLORANT_NAME_BYTES)} bytes`);
      }
      if (!item.isWellFormed()) {
        throw refused(name, item, 'a well-formed string');
      }
      bytes = new TextEncoder().encode(item);
    } else if (isUint8Array(item)) {
      // The bytes are read through the intrinsic typed array getters, so that a subclass or an overridden property cannot change the length checked or what is copied.
      const view = borrowedName(name, item);
      if (view.length > MAX_COLORANT_NAME_BYTES) {
        throw refused(name, item, `a colorant name of at most ${String(MAX_COLORANT_NAME_BYTES)} bytes`);
      }
      bytes = view.slice();
    } else {
      throw refused(name, item, 'a string or a Uint8Array');
    }
    if (bytes.length > MAX_COLORANT_NAME_BYTES) {
      throw refused(name, item, `a colorant name of at most ${String(MAX_COLORANT_NAME_BYTES)} bytes`);
    }
    names.push(bytes);
  }
  return names.length === 0 ? undefined : names;
};

const refusedProfile = (message: string): InvalidArgumentError =>
  new InvalidArgumentError(`renderPage: defaultCmykProfile ${message}`, 'render-options', 'options.defaultCmykProfile');

// The resolver's conversion of DeviceCMYK, built here so that a profile that cannot convert DeviceCMYK to sRGB is refused before anything is drawn; a ResourceLimitError met reading it propagates, and every other error refuses the option.
const cmykProfileOf = (value: unknown): IccProfile | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!isUint8Array(value)) {
    throw refused('defaultCmykProfile', value, 'a Uint8Array');
  }
  let profile: IccProfile;
  let inputChannels: number;
  try {
    profile = parseIccProfile(value);
    if (profile.header.colorSpace !== 'CMYK') {
      const space = profile.header.colorSpace;
      throw refusedProfile(`is a ${typeof space === 'string' ? space : `${String(space.colorants)}-colour`} profile, not a CMYK profile`);
    }
    const transform = createColorTransform({ kind: 'icc', profile }, srgbColorSource().profile, {
      intent: 'relativeColorimetric',
      blackPointCompensation: true,
    });
    ({ inputChannels } = transform);
    if (inputChannels === 4) {
      transform.convert(new Float64Array(4), new Float64Array(3));
    }
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError || (error instanceof InvalidArgumentError && error.reason === 'render-options')) {
      throw error;
    }
    throw refusedProfile(`cannot convert DeviceCMYK to sRGB: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (inputChannels !== 4) {
    throw refusedProfile('does not convert four components');
  }
  return profile;
};

interface Checked {
  readonly size: RenderSize;
  readonly box: RenderBox;
  readonly optionalContent: 'ignore' | OptionalContentReading;
  readonly annotations: 'view' | 'printable' | 'none';
  readonly outputIntent: 'honour' | 'ignore';
  readonly background: 'paper' | 'transparent';
  readonly defaultCmykProfile: IccProfile | undefined;
  readonly fontProvider: FontProvider | undefined;
  readonly maxPixels: number | undefined;
  readonly maxRenderBytes: number | undefined;
  readonly maxHeldBytes: number | undefined;
  readonly maxFontBytes: number | undefined;
  readonly maxCoefficientBytes: number;
  readonly predictorRows: 'within-image-row' | 'any';
  readonly keptStateScaleBytes: number;
  readonly content: ContentLimits;
  readonly omitColorants: ReadonlyArray<Uint8Array> | undefined;
}

// The limits of the content interpretation a caller gave, each absent where the option is absent, so that the interpretation's default applies.
type ContentLimits = Pick<InterpretOptions, 'maxOperations' | 'maxContentBytes' | 'maxGlyphs'>;

const contentLimit = (options: RenderPageOptions, name: keyof ContentLimits): number | undefined => count(name, options[name]);

// ContentLimits as contentLimits builds it, one limit at a time.
type GivenContentLimits = { -readonly [Name in keyof ContentLimits]: ContentLimits[Name] };

const contentLimits = (options: RenderPageOptions): ContentLimits => {
  const limits: GivenContentLimits = {};
  const maxOperations = contentLimit(options, 'maxOperations');
  if (maxOperations !== undefined) {
    limits.maxOperations = maxOperations;
  }
  const maxContentBytes = contentLimit(options, 'maxContentBytes');
  if (maxContentBytes !== undefined) {
    limits.maxContentBytes = maxContentBytes;
  }
  const maxGlyphs = contentLimit(options, 'maxGlyphs');
  if (maxGlyphs !== undefined) {
    limits.maxGlyphs = maxGlyphs;
  }
  return limits;
};

const isBox = (value: unknown): value is RenderBox => BOXES.has(value);
const isOptionalContent = (value: unknown): value is 'default' | 'ignore' | 'print' => OPTIONAL_CONTENT.has(value);
const isAnnotations = (value: unknown): value is 'view' | 'printable' | 'none' => ANNOTATIONS.has(value);
const isOutputIntent = (value: unknown): value is 'honour' | 'ignore' => OUTPUT_INTENT.has(value);
const isBackground = (value: unknown): value is 'paper' | 'transparent' => BACKGROUND.has(value);
const isPredictorRows = (value: unknown): value is 'within-image-row' | 'any' => PREDICTOR_ROWS.has(value);

// A selection is checked and copied before anything is drawn, as the inspectors do.
const optionalContentOf = (value: unknown): 'ignore' | OptionalContentReading =>
  typeof value === 'object' && value !== null
    ? selectedGroups(value, refused)
    : oneOf('optionalContent', value, OPTIONAL_CONTENT, 'default', isOptionalContent);

// A caller without type checking can pass anything, so every option is checked before anything is drawn.
const checked = (options: RenderPageOptions): Checked => {
  const fontProvider: unknown = options.fontProvider;
  if (fontProvider !== undefined && typeof fontProvider !== 'function') {
    throw refused('fontProvider', fontProvider, 'a function');
  }
  const cmapProvider: unknown = options.cmapProvider;
  if (
    cmapProvider !== undefined &&
    (typeof cmapProvider !== 'object' || cmapProvider === null || !('cmap' in cmapProvider) || typeof cmapProvider.cmap !== 'function')
  ) {
    throw refused('cmapProvider', cmapProvider, 'an object with a cmap function');
  }
  const result: Checked = {
    size: sizeOf(options.size),
    box: oneOf('box', options.box, BOXES, 'CropBox', isBox),
    optionalContent: optionalContentOf(options.optionalContent),
    annotations: oneOf('annotations', options.annotations, ANNOTATIONS, 'view', isAnnotations),
    outputIntent: oneOf('outputIntent', options.outputIntent, OUTPUT_INTENT, 'honour', isOutputIntent),
    background: oneOf('background', options.background, BACKGROUND, 'paper', isBackground),
    fontProvider: options.fontProvider,
    maxPixels: count('maxPixels', options.maxPixels),
    maxRenderBytes: count('maxRenderBytes', options.maxRenderBytes),
    // heldBytesCap reads maxHeldBytes once the call starts, and would read a null as absent, so it is checked here in its turn.
    maxHeldBytes: count('maxHeldBytes', options.maxHeldBytes),
    maxFontBytes: count('maxFontBytes', options.maxFontBytes),
    maxCoefficientBytes:
      options.maxCoefficientBytes === undefined ? DEFAULT_COEFFICIENT_BYTES : positiveCount('maxCoefficientBytes', options.maxCoefficientBytes),
    predictorRows: oneOf('predictorRows', options.predictorRows, PREDICTOR_ROWS, 'within-image-row', isPredictorRows),
    keptStateScaleBytes: count('keptStateScaleBytes', options.keptStateScaleBytes) ?? DEFAULT_KEPT_STATE_SCALE_BYTES,
    content: contentLimits(options),
    omitColorants: omittedNames(options.omitColorants),
    defaultCmykProfile: undefined,
  };
  return { ...result, defaultCmykProfile: cmykProfileOf(options.defaultCmykProfile) };
};

interface Forwarded {
  readonly kind: RenderWarningKind;
  readonly subject: string;
}

// The interpreter's details start with the operator that raised them and where it stands, `Do at offset 12 of content stream 0`, and a font's with the font's key, which holds no whitespace and is `objectNumber.generation`, `direct:` followed by the owner's `objectNumber.generation` and the resource name in hexadecimal, or for a font set by a graphics state's Font entry the same with `:ExtGState:` after the owner and the name, empty when the graphics state is indirect.
const AT_OPERATOR = /^(\S+) at offset \d+ of [^:]*(?:: |$)/u;
const MISSING_RESOURCE = /^\S+ at offset \d+ of [^:]*: the (\S+) resource ([^]*) is not (?:defined|a stream|a dictionary)$/u;
const FONT_DETAIL = /^font (\S+): /u;

// The subject a forwarded warning deduplicates under: the font's key, so that it joins the renderer's own `font-not-drawn` for that font, the resource's category and name, or the operator, each without the content offset, so that a repeat is one warning.
const fontSubject = (detail: string): string | undefined => FONT_DETAIL.exec(detail)?.[1];

const resourceSubject = (detail: string): string => {
  const [, category, name] = MISSING_RESOURCE.exec(detail) ?? [];
  return category === undefined || name === undefined ? detail.replace(AT_OPERATOR, '') : `resource:${category}:${name}`;
};

const operatorSubject = (detail: string): string => {
  const operator = AT_OPERATOR.exec(detail)?.[1];
  return operator === undefined ? detail : `operator:${operator}`;
};

// Charges reading a forwarded warning to the running operation's meter before the renderer reads it: one byte for each UTF-16 code unit of its detail, which finding its subject and key reads whole, for every warning forwarded, a repeat of a kept key and one past the kept keys included, so that a page of many such warnings is charged the work of reading them beside the content that raised them.
const chargeRead = (detail: string): void => {
  currentMeter().charge(detail.length);
};

// The render warning that reports an interpreter warning, charged as chargeRead charges it, or undefined for one that says nothing was left out, charged nothing: an unknown operator, unbalanced marked content, a font's widths or Unicode mapping, and what optional content reading recovered from.
// A font's `font-unreadable` and `cmap-unavailable` for its Encoding (the other `cmap-unavailable` is the CID-to-Unicode map, which only text extraction reads) leave glyphs undrawn, a missing resource, an operator skipped for its operands, a form that draws itself and unreadable content leave what they name undrawn.
const forwarded = (code: InspectWarningCode, detail: string): Forwarded | undefined => {
  switch (code) {
    case 'content-unreadable':
    case 'content-cycle':
      chargeRead(detail);
      return { kind: 'content-unreadable', subject: detail };
    case 'resource-missing':
      chargeRead(detail);
      return { kind: 'content-unreadable', subject: resourceSubject(detail) };
    case 'bad-operands':
      chargeRead(detail);
      return { kind: 'content-unreadable', subject: operatorSubject(detail) };
    case 'font-unreadable':
      chargeRead(detail);
      return { kind: 'font-not-drawn', subject: fontSubject(detail) ?? detail };
    case 'cmap-unavailable': {
      const subject = detail.includes(': the predefined CMap ') ? fontSubject(detail) : undefined;
      if (subject === undefined) {
        return undefined;
      }
      chargeRead(detail);
      return { kind: 'font-not-drawn', subject };
    }
    default:
      return undefined;
  }
};

// The page's resources, own or inherited (ISO 32000-1:2008, 7.8.3), read at the first call and given again, what reading them threw included, at each later one, so that the page tree is walked for them once per renderPage call however many soft mask groups have no Resources of their own.
const pageResourcesOnce = (parts: DocumentInternals, pageIndex: number): (() => PdfDictionaryEntries | undefined) => {
  let read: { readonly resources: PdfDictionaryEntries | undefined } | { readonly error: unknown } | undefined;
  return () => {
    if (read === undefined) {
      try {
        const page = parts.pages[pageIndex];
        const found = page === undefined ? undefined : inherited(parts.objects, page, { key: RESOURCES });
        read = { resources: dictionaryOf(found === undefined ? undefined : parts.objects.deref(found.value)) };
      } catch (error: unknown) {
        read = { error };
      }
    }
    if ('error' in read) {
      throw read.error;
    }
    return read.resources;
  };
};

const render = (
  parts: DocumentInternals,
  document: LoadedDocument,
  pageIndex: number,
  options: RenderPageOptions,
  observe: (memory: RenderMemory) => void,
  given: RenderInterpretation | undefined,
  ledger: HeldBytes | undefined,
): RenderedPage => {
  const settings = checked(options);
  const { keptStateScaleBytes } = settings;
  const interpretation = given ?? renderInterpretation(keptStateScaleBytes);
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= parts.pages.length) {
    throw new InvalidArgumentError(
      `renderPage: pageIndex ${shownValue(pageIndex)} is not a page index from 0 to ${String(parts.pages.length - 1)}`,
      'render-page-index',
      'pageIndex',
    );
  }
  const { maxPixels, maxRenderBytes } = settings;
  const maxHeldBytes = heldBytesCap('renderPage', options, parts);
  const held = ledger ?? new HeldBytes(maxHeldBytes === undefined ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: 'renderPage' });
  const unnest = nestHeld(parts, held);
  try {
    const memory = new RenderMemory({ maxPixels, maxRenderBytes }, held);
    // The holders other than the render buffers take through the ledger only while it has a bound, its own or that of a call it runs inside, so that without one they do no counting work and nothing they decide depends on it.
    const holding = held.limited ? held : undefined;
    observe(memory);
    const geometry = readPageGeometry(document, pageIndex, settings.box);
    const device = deviceSpace(geometry, settings.size, memory);
    const { width, height } = device;
    const release = holding === undefined ? undefined : holdDocument(parts, holding, width * height * 4);
    try {
      return paintPage(parts, pageIndex, options, settings, interpretation, memory, holding, geometry, device);
    } finally {
      release?.();
    }
  } finally {
    unnest();
  }
};

// Draws the page's content and chosen annotations into a new page buffer, with the holders other than the render buffers taking through `holding` when it is given.
const paintPage = (
  parts: DocumentInternals,
  pageIndex: number,
  options: RenderPageOptions,
  settings: Checked,
  interpretation: RenderInterpretation,
  memory: RenderMemory,
  holding: HeldBytes | undefined,
  geometry: PagePlacement,
  device: DeviceSpace,
): RenderedPage => {
  const { keptStateScaleBytes } = settings;
  const { width, height } = device;
  const rgba = allocate(Uint8ClampedArray, width * height * 4, 'the page buffer');
  // ISO 32000-1:2008, 11.4.7: the page group is an isolated group composited onto the paper, so the page is drawn onto a transparent buffer, which a page on paper is composited onto opaque white at the end; a paint blended with what lies below it sees the page's own content there, never the paper.
  const warnings = new RenderWarnings();
  const warn = warnings.add.bind(warnings);
  const { outputIntent, defaultCmykProfile } = settings;
  const omitColorants = settings.omitColorants === undefined ? undefined : new OmittedColorants(settings.omitColorants, parts);
  const colours = new RenderColours(parts, {
    outputIntent,
    defaultCmykProfile,
    omitColorants,
    keptStateScaleBytes,
    held: holding?.account('The colour resolver', KEPT_SPACES_HELD),
  });
  const charges = new RenderCharges();
  const frames = new Frames({ rgba, width, height, memory, charges, colours, masks: new SoftMasks(memory), pageBox: device.page, warn });
  const surface = {
    target: frames.target,
    memory,
    charges,
    guard: { left: -1, top: -1, right: width + 1, bottom: height + 1 },
  };
  const root = { rect: device.page };
  const text = new TextDrawer(
    parts,
    settings.fontProvider,
    warn,
    settings.maxFontBytes,
    keptStateScaleBytes,
    holding === undefined
      ? undefined
      : { outlines: holding.account('The glyph outline cache', GLYPH_OUTLINE_HELD), programs: holding.account('The font programs') },
  );
  const chain = new ClipChain(surface, root, device.matrix, text, warn);
  const paints = new PaintColours(colours, parts, warn, keptStateScaleBytes, holding?.account('The shading outputs', SHADING_HELD));
  const transfers = new TransferTables(parts, keptStateScaleBytes, holding?.account('The transfer tables'));
  const drawer = new PageDrawer({
    surface,
    frames,
    device: device.matrix,
    root,
    chain,
    paints,
    text,
    colours,
    document: parts,
    warn,
    maxCoefficientBytes: settings.maxCoefficientBytes,
    predictorRows: settings.predictorRows,
    images: new ImageReads(parts, keptStateScaleBytes),
    masks: frames.masks,
    transfers,
    pageResources: pageResourcesOnce(parts, pageIndex),
    omitColorants,
  });
  const missing = new MissingAppearances(parts, pageIndex, keptStateScaleBytes);
  const pending = new PendingWarnings();
  const fonts = new FontCache(
    parts,
    options.cmapProvider,
    'least-recently-used',
    'rendering',
    holding?.account('The font metrics lookups'),
    holding?.account('The font cache', FONT_CACHE_HELD),
  );
  const optionalContent =
    settings.optionalContent === 'ignore' ? 'ignore' : new OptionalContent(parts, settings.optionalContent, holding?.account('The optional content'));
  try {
    interpretPage(parts, pageIndex, {
      fonts,
      optionalContent,
      held: holding?.account('The content interpretation'),
      kept:
        holding === undefined
          ? undefined
          : {
              clips: holding.account('The clipping paths', CLIP_PATHS_HELD),
              content: holding.account('The kept content'),
              fonts: holding.account('The dropped fonts kept', HELD_FONTS_HELD),
            },
      annotations: settings.annotations,
      forms: 'every-draw',
      ...settings.content,
      ...interpretation,
      missingAppearance: event => {
        missing.add(event);
        return undefined;
      },
      draw: event => {
        drawer.draw(event);
        return undefined;
      },
      warning: ({ code, detail, reason }) => {
        const found = forwarded(code, detail);
        if (found !== undefined) {
          pending.add(found.kind, found.subject, detail, reason);
        }
      },
    });
    drawer.finish();
  } finally {
    try {
      drawer.release();
      frames.release();
    } finally {
      chain.release();
      text.releaseHeld();
      colours.releaseHeld();
      paints.releaseHeld();
      transfers.releaseHeld();
      fonts.releaseHeld();
      if (optionalContent !== 'ignore') {
        optionalContent.releaseHeld();
      }
    }
  }
  if (settings.background === 'paper') {
    compositeOntoPaper(rgba);
  }
  paints.drain();
  pending.addTo(warnings);
  for (const { reason, detail } of missing.warnings()) {
    warnings.addForwarded('annotation-not-drawn', reason, detail, reason);
  }
  return { width, height, pageWidth: geometry.width, pageHeight: geometry.height, rgba, warnings: warnings.list() };
};

/**
 * Renders page `pageIndex` of `document` to 8-bit sRGB pixels with straight alpha, rows top to bottom, inside one document operation: the page box chosen by `box`, rotated by the page's Rotate and scaled by its UserUnit (ISO 32000-1:2008, 14.11.2, Table 30), at the size `size` gives, with the content interpreted as the page's content streams and the chosen annotations' appearances describe it.
 * Paints in the colorants `omitColorants` names are left out, as if the page did not paint them, except inside a soft mask's group (ISO 32000-1:2008, 11.7.3).
 * Paths, text and clips are drawn with anti-aliasing; paints and transparency groups are blended under their blend modes (ISO 32000-1:2008, 11.3.5) in sRGB, a transparency group below alpha 1, under a soft mask, under a blend mode other than Normal or isolated is composited as a unit, and soft masks a graphics state sets are applied (ISO 32000-1:2008, 11.4, 11.6), shadings are drawn point by point and tiling patterns from their cells (8.7.3, 8.7.4), while knockout groups are approximated, and so are patterns where they cannot be drawn so, images are decoded and drawn over the pixels whose centres they cover, enlarged by the nearest sample unless they request interpolation and reduced by box averaging, those that cannot be decoded as grey placeholders, and a font whose program cannot be drawn is drawn from `fontProvider` or as grey boxes, each with a warning.
 * Each page can hold at most 65,536 dash and colour values in arrays of more than 4 values created by content across its current and saved graphics states in all open streams, with shared arrays counted once. Past that it throws ResourceLimitError `graphics-state-operands`.
 * Throws InvalidArgumentError with reason `render-document` for a document this library did not load, `render-page-index` for a page index that is not a page, and `render-options` for options that are not an object (an array included) and an option outside its domain, a limit option of `null` among them, and `detached-input` for an `omitColorants` item whose buffer is detached or that is out of bounds of a shrunk resizable buffer, its `argument` naming the page index, the option or the item, such as `options.size.width`; ResourceLimitError `max-render-pixels` before anything is allocated for a page past `maxPixels`, `allocation-failed` for the page buffer `maxPixels` granted or a buffer `maxRenderBytes` granted that the engine refuses to allocate, `max-held-bytes` for a reservation other than a paint's drawing buffers that `maxHeldBytes`, the document's `LoadOptions.maxHeldBytes` or the bound of a call on the document this one runs inside refuses once the document's caches have dropped what they keep, and for the processed-bytes meter, the interpreter's limits and the colour resolver's; and what `fontProvider` throws, unchanged. An object past a limit that bounds one object, `maxHeldBytes` refusing its drawing buffers included, or that cannot be read, is skipped with a `paint-not-drawn` warning, except that a transparency group whose buffer would pass `maxRenderBytes` or `maxHeldBytes` is drawn directly, and unmasked when it has a soft mask, and a soft mask past such a limit or that cannot be read is not applied and the paints under it are drawn unmasked, each with a `transparency-approximated` warning; a soft mask whose clip in force at its gs fails so as the mask begins is warned of with `paint-not-drawn` instead, and nothing under that clip is drawn.
 */
export const renderPage = (document: LoadedDocument, pageIndex: number, options: RenderPageOptions = {}): RenderedPage =>
  renderPageObserved(document, pageIndex, options, () => undefined);

/** renderPage, giving `observe` the call's render memory once it is made, so that a test can read what stays reserved after the call returns or throws. */
export const renderPageObserved = (
  document: LoadedDocument,
  pageIndex: number,
  options: RenderPageOptions,
  observe: (memory: RenderMemory) => void,
): RenderedPage => renderPageInterpreted(document, pageIndex, options, observe, undefined);

/**
 * renderPageObserved with `interpretation` in place of the limits renderPage gives the content interpretation, which `keptStateScaleBytes` scales when it is undefined, so that a test can compare a render with and without one of them, and with `held` as the call's held-bytes ledger in place of the one `maxHeldBytes` makes, which it then does not read, so that a test can read what each holder takes and gives back.
 * A ledger with a bound of its own makes the caches kept across paints and the content interpreter's holders take through it as well as the render buffers.
 */
export const renderPageInterpreted = (
  document: LoadedDocument,
  pageIndex: number,
  options: RenderPageOptions,
  observe: (memory: RenderMemory) => void,
  interpretation: RenderInterpretation | undefined,
  held?: HeldBytes,
): RenderedPage => {
  const given: unknown = options;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    throw refused('options', given, 'an object');
  }
  // An absent maxProcessedBytes takes the document's limit, as processedBytesCap reads it; every limit option refuses null, which is not an absent limit.
  count('maxProcessedBytes', options.maxProcessedBytes);
  try {
    return withCappedDocumentOperation(document, processedBytesCap('renderPage', options), () => {
      const parts = internalsOf(document);
      if (parts === undefined) {
        throw new InvalidArgumentError('renderPage: the document was not loaded by loadDocument', 'render-document');
      }
      return render(parts, document, pageIndex, options, observe, interpretation, held);
    });
  } catch (error: unknown) {
    if (error instanceof FontProviderError) {
      throw error.error;
    }
    throw error;
  }
};
