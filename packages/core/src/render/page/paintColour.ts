import type { ColorSpaceUse, PaintEvent } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount, HeldMultiplier } from '../../error/heldCount.ts';
import type { WorkMeter } from '../../error/workBudget.ts';
import type { FontSource } from '../../font/fontValues.ts';
import type { FunctionResolver, PdfFunction } from '../../function/pdfFunction.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { ColourConverter, NamedColorants, RenderColours, RenderSpace } from '../colour/renderColour.ts';
import type { ShadeOptions, ShadingPlan } from '../shading/shadeBand.ts';
import type { RenderWarningKind, RenderWarningReason } from './renderWarnings.ts';
import type { HoldingStream } from './warningSubject.ts';

import { IDENTITY, multiply } from '../../content/matrix.ts';
import { countedObject, FAILED_EVALUATION_BYTES } from '../../content/tintTransform.ts';
import { allocate, allocateBytes } from '../../error/allocation.ts';
import { HeldMirror } from '../../error/heldCount.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { unreadable } from '../../error/unreadable.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { decodeStream } from '../../filter/decodeStream.ts';
import { pdfFunctionReader } from '../../function/pdfFunction.ts';
import { dictionaryOf, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { functionEvaluationCost } from '../functionEvaluationCost.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledBound, scaledCount } from '../keptStateScale.ts';
import { GRID_SAMPLES, LINE_SAMPLES } from '../shading/shadeBand.ts';

import { CONVERSION_BYTES } from './renderCharges.ts';
import { quotedName } from './renderWarnings.ts';
import { holdingStream, referenceSubject } from './warningSubject.ts';

const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const SHADING = pdfName('Shading').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const FUNCTION = pdfName('Function').bytes;
const DOMAIN = pdfName('Domain').bytes;
const BACKGROUND = pdfName('Background').bytes;
const BBOX = pdfName('BBox').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const MATRIX = pdfName('Matrix').bytes;
const COORDS = pdfName('Coords').bytes;
const EXTEND = pdfName('Extend').bytes;
const DECODE = pdfName('Decode').bytes;
const BITS_PER_COORDINATE = pdfName('BitsPerCoordinate').bytes;
const BITS_PER_COMPONENT = pdfName('BitsPerComponent').bytes;
const BITS_PER_FLAG = pdfName('BitsPerFlag').bytes;
const VERTICES_PER_ROW = pdfName('VerticesPerRow').bytes;

/** An sRGB colour as three bytes. */
export type Srgb = readonly [red: number, green: number, blue: number];

/** The flat colour a coloured tiling pattern and a mesh shading without Background are drawn in. */
export const MIDDLE_GREY: Srgb = [128, 128, 128];

/** The subject of a pattern's warning and the words that name the pattern in its detail, its resource name by the first 256 bytes a warning quotes. */
export interface NamedPattern {
  readonly subject: string;
  readonly object: string;
}

/**
 * A shading as one paint draws it: what it draws (ShadingPlan), the Background and BBox of a shading pattern (ShadeOptions), and the one colour it is drawn in where it cannot be drawn point by point, its Function at the middle of its Domain for types 1 to 3 and its Background, or sRGB 128 128 128, for a mesh.
 * For a shading pattern, `toPage` maps the pattern's space to the page's default space, its Matrix followed by the CTM at the start of the pattern's parent content stream (ISO 32000-1:2008, 8.7.2), and `named` gives the subject and words a warning names the pattern by, read only for a warning; for a shading `sh` paints both are undefined, and the shading is placed by the CTM in force at the paint.
 */
export interface ShadingPaint {
  readonly kind: 'shading';
  readonly plan: ShadingPlan;
  readonly options: ShadeOptions;
  readonly flat: Srgb;
  readonly toPage: Matrix | undefined;
  readonly named: (() => NamedPattern) | undefined;
}

/**
 * A tiling pattern as one paint draws it: the cell the content interpreter draws after the paint, and the one colour it is drawn in where its cell cannot be drawn, sRGB 128 128 128 for a coloured pattern and the colour scn gave in its underlying space for an uncoloured one (ISO 32000-1:2008, 8.7.3.3); `named` gives the subject and words a warning names the pattern by, read only for a warning.
 */
export interface TilingPaint {
  readonly kind: 'tiling';
  readonly flat: Srgb;
  /** Whether the pattern is uncoloured (PaintType 2), whose cell gives shapes alone, painted in `flat`. */
  readonly uncoloured: boolean;
  readonly named: () => NamedPattern;
}

/** The colour a paint's part is drawn in: sRGB, a shading pattern's shading, a tiling pattern, `omitted` where the colorants `omitColorants` names leave it out, or undefined where it paints nothing. */
export type PaintColour = Srgb | ShadingPaint | TilingPaint | 'omitted' | undefined;

/** The reasons of the limits that bound one PDF function rather than the call, and of the bound on what building the functions of one shading, or one soft mask's transfer function, may count: a function past one cannot be built or evaluated, and the shading that names it is skipped, or the soft mask that names it fails. */
export const FUNCTION_LIMITS: ReadonlySet<string> = new Set([
  'function-cycle',
  'function-depth',
  'function-objects',
  'sampled-function-entries',
  'calculator-procedure-depth',
  'calculator-stack-values',
  'calculator-tokens',
  'shading-function-bytes',
]);

// A shading's Functions built, each with the processed bytes one evaluation charges, whether they were an array of one function for each component, and what building them counted; or the error that ended building them.
type BuiltFunctions =
  | {
      readonly kind: 'built';
      readonly functions: ReadonlyArray<{ readonly evaluate: PdfFunction; readonly cost: number }>;
      readonly array: boolean;
      readonly bytes: number;
    }
  | { readonly kind: 'failed'; readonly error: Error };

// What a shading's Functions gave at each of its samples, `width` numbers a sample, with the processed bytes each function's evaluation charges, the sRGB the samples were last converted to and the number of the space that converted them (`ordinalOf`), and the bytes the entry is counted as holding.
interface EvaluatedColour {
  readonly kind: 'evaluated';
  readonly outputs: Float64Array;
  readonly width: number;
  readonly costs: ReadonlyArray<number>;
  readonly bytes: number;
  converted: { readonly space: number; readonly table: Uint8Array } | undefined;
}

// The colour of a shading, or the error that ended building or evaluating its Functions, which the next paint throws again, with the bytes that entry is counted as holding.
type ShadingColour = EvaluatedColour | { readonly kind: 'failed'; readonly error: Error; readonly bytes: number };

// The inputs a shading's Function is sampled at: how many, and each of them.
interface SampleInputs {
  readonly count: number;
  readonly at: (index: number) => ReadonlyArray<number>;
}

// Errors that mean one function cannot be used, whatever the call goes on to do.
const isFunctionFailure = (error: unknown): error is Error =>
  error instanceof ParseError || error instanceof UnsupportedFeatureError || (error instanceof ResourceLimitError && FUNCTION_LIMITS.has(error.reason));

// The shadings one call keeps the colour of, at the default keptStateScaleBytes, which scales it.
const KEPT_SHADINGS = 64;
/** What the kept shading outputs and the shading build running may count together, and what building the functions of one shading, or a soft mask's transfer function (`chargedFunction`), may count before it is refused with `shading-function-bytes`, at the default keptStateScaleBytes, which scales it: 4 MiB. */
export const KEPT_SHADING_BYTES = 4_194_304;
/** What a held-bytes ledger with a bound of its own counts the kept shading outputs at: 1.025 times what they count, the 4.1 MiB they were measured to hold at 4 MiB counted (PaintColours). */
export const SHADING_HELD: HeldMultiplier = { numerator: 41, denominator: 40 };
// What an entry of evaluated outputs is counted as holding besides 8 bytes for each number and 3 for each sRGB sample it keeps, and what an entry of an error is.
const EVALUATED_BYTES = 768;
const NUMBER_BYTES = 8;
const SRGB_BYTES = 3;
const FAILED_BYTES = 256;
const FILTER = pdfName('Filter').bytes;

// What building the functions of one shading has counted, `room` told of each new total so that it can refuse the build or make room for it.
class BuildBytes {
  private counted = 0;
  private readonly room: (bytes: number) => void;

  constructor(room: (bytes: number) => void) {
    this.room = room;
  }

  get bytes(): number {
    return this.counted;
  }

  set bytes(value: number) {
    this.counted = value;
    this.room(value);
  }
}

/** The error kept for a shading, its stack read once so that the error holds it as a string: until then an engine may hold the functions and receivers of the frames it was thrown through, a built function and its decoded samples among them. */
export const settled = (error: Error): Error => {
  const { stack } = error;
  return stack === undefined ? error : Object.assign(error, { stack });
};

const pastBuildBytes = (maxBytes: number): ResourceLimitError =>
  new ResourceLimitError('shading-function-bytes', `the functions of the shading count more than ${String(maxBytes)} bytes while they are built`);

// The meter a function stream's filters charge their output to while a shading's functions, or a soft mask's transfer function, are built: it charges the running operation's meter too, and refuses with `shading-function-bytes` once the output would pass `room`, what the build has left, before a filter writes it, keeping the operation meter's own error where that meter has no more room.
class BuildOutputMeter implements WorkMeter {
  used = 0;
  private readonly room: number;
  private readonly bound: number;
  private readonly operation: WorkMeter;

  constructor(room: number, bound: number, operation: WorkMeter) {
    this.room = room;
    this.bound = bound;
    this.operation = operation;
  }

  get remaining(): number {
    return Math.max(0, Math.min(this.room - this.used, this.operation.remaining));
  }

  charge(bytes: number): void {
    const left = this.room - this.used;
    if (bytes > left && left < this.operation.remaining) {
      throw pastBuildBytes(this.bound);
    }
    this.operation.charge(bytes);
    this.used += bytes;
  }

  refuse(): never {
    if (this.room - this.used < this.operation.remaining) {
      throw pastBuildBytes(this.bound);
    }
    return this.operation.refuse();
  }

  poll(): void {
    this.operation.poll();
  }

  pollWhenDue(pending?: number): void {
    this.operation.pollWhenDue(pending);
  }
}

/** A function stream's decoded data and the bytes its filters wrote, 0 where they wrote none or where their output was not metered. */
export interface DecodedStream {
  readonly data: Uint8Array;
  readonly written: number;
}

/** Throws again what decoding a stream threw, with `prefix` before its message: a ParseError or UnsupportedFeatureError as one of its class with its reason and, for a ParseError, its offset, so that the warning of what the stream fails says why (ISO 32000-1:2008, 7.3.8.2, Table 5, and 7.4); any other error as it was thrown. No cause is kept, since a kept failure is counted as holding one error. */
export const rethrowUndecodable = (prefix: string, error: unknown): never => {
  if (error instanceof ParseError) {
    throw new ParseError(`${prefix}: ${error.message}`, error.offset, error.reason);
  }
  if (error instanceof UnsupportedFeatureError) {
    throw new UnsupportedFeatureError(`${prefix}: ${error.message}`, error.reason);
  }
  throw error;
};

/**
 * A function stream decoded under `document`'s limits, its filters' output charged to the running operation through a meter that refuses with ResourceLimitError `shading-function-bytes`, naming `bound`, once that output would pass `room`, what the build has left of `bound`, before a filter writes it. A stream that cannot be decoded throws the ParseError or UnsupportedFeatureError decoding threw, with its reason and, for a ParseError, its offset, its message after `a function stream cannot be decoded: ` (ISO 32000-1:2008, 7.3.8.2, Table 5, and 7.4).
 */
export const meteredFunctionStream = (document: FontSource, object: PdfObject & { readonly kind: 'stream' }, room: number, bound: number): DecodedStream => {
  const { objects, maxDecodedBytes } = document;
  const meter = currentMeter();
  const outputMeter = new BuildOutputMeter(room, bound, meter);
  try {
    const data = decodeStream(object, {
      maxDecodedBytes,
      joinIdentity: objects.store.joinStream,
      meter,
      outputMeter,
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; the function reader reports what it lacks.
      },
      deref: value => objects.deref(value),
    });
    return { data, written: outputMeter.used };
  } catch (error: unknown) {
    return rethrowUndecodable('a function stream cannot be decoded', error);
  }
};

/** What building a function counts for a stream it decoded: an unfiltered stream its own length, and a filtered one every byte its filters wrote, the output of each filter in its chain and of each predictor, so that a chain whose middle output is larger than its last counts both, or the whole buffer its data is a view of where that is more, as where no filter wrote it. */
export const functionStreamBytes = (filtered: boolean, { data, written }: DecodedStream): number =>
  filtered ? Math.max(written, data.buffer.byteLength) : data.byteLength;

// How the functions of a shading are read: `resolve` counts an object each time it is read, `quiet` only the first time.
interface FunctionReads {
  readonly resolve: FunctionResolver;
  readonly quiet: FunctionResolver;
}

// Where the space a pattern paints in comes from: the space the content interpreter appended to the paint's spaces, if any, or the pattern itself for a space the paint does not list.
type PaintedSpace = { readonly kind: 'listed'; readonly use: ColorSpaceUse | undefined } | { readonly kind: 'unlisted' };

/** The content stream that holds a paint, as `holdingStream` names it, or with the form, pattern or font that drew it named by its reference alone when the resources that would give its name cannot be read. */
export const paintStream = (document: DocumentInternals, event: PaintEvent): HoldingStream => {
  try {
    return holdingStream(document, event.context, event.resourceChain);
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return holdingStream(document, event.context, []);
  }
};

// The value at `index` of `count` evenly spaced from `start` to `end`, both included, (start × (count − 1 − index) + end × index) / (count − 1), so that the ends are exact and the middle of an odd count is (start + end) / 2.
const between = (start: number, end: number, index: number, count: number): number => (start * (count - 1 - index) + end * index) / (count - 1);

// A mesh shading's stream (ISO 32000-1:2008, 8.7.4.5.5 to 8.7.4.5.8) decoded under `document`'s limits, its filters' output charged to the running operation; a stream that cannot be decoded throws as `meteredFunctionStream` does, its message after `a mesh shading's stream cannot be decoded: `.
const shadingStream = (document: FontSource, object: PdfObject & { readonly kind: 'stream' }): Uint8Array => {
  const { objects, maxDecodedBytes } = document;
  try {
    return decodeStream(object, {
      maxDecodedBytes,
      joinIdentity: objects.store.joinStream,
      meter: currentMeter(),
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; the mesh reader reports what it lacks.
      },
      deref: value => objects.deref(value),
    });
  } catch (error: unknown) {
    return rethrowUndecodable("a mesh shading's stream cannot be decoded", error);
  }
};

const unpack = (packed: number): Srgb => [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];

/**
 * The sRGB colours of paints, through the call's colour resolver, with the resolver's warnings forwarded after every resolution and conversion; the resolver records each kind and detail once and at most 1,024 warnings, so a warning it meets again is not forwarded again.
 * A tiling pattern gives a TilingPaint, which the caller draws from the pattern's cell, or in its flat colour where it cannot: sRGB 128 128 128 for a coloured one and the colour scn gave in its base space for an uncoloured one. A shading pattern gives its shading (ShadingPaint), which the caller draws point by point, or in its flat colour where it cannot.
 *
 * The Functions of a shading are built at its first paint, evaluated at its samples and dropped, decoded samples and all; what is kept is the outputs, the sRGB they convert to and what each function's evaluation charges, or the error that ended the build or the evaluation, so that a paint of the shading again builds, evaluates and converts nothing, and charges one evaluation of each function, or a failed evaluation. Converting the samples charges CONVERSION_BYTES for each, at the first paint and again where the space of a paint is not the one that converted them, as where another Default space applies or the resolver has dropped the space.
 * Kept are at most 64 shadings (KEPT_SHADINGS), counted at 4 MiB (KEPT_SHADING_BYTES) at most together with the build running: an entry of outputs at 768 bytes, 8 for each output and each function and 3 for each sample's sRGB, an entry of an error at 256 bytes, its stack read so that it holds a string rather than the frames it was thrown through, and either, for a shading that is not an indirect object and is kept under its parsed dictionary, at what that dictionary is counted as holding (`countedObject`), since the entry holds it. Past either bound the least recently used are dropped, and an entry that alone counts more than 4 MiB is not kept, so that the bound holds whatever a shading counts. Measured on Node 26, an entry of the 257 outputs of one function holds about 3.4 KiB, about 650 bytes beside its numbers and its sRGB, where it is counted at 3,603, and an entry of an error about 1.4 KiB with its stack, so the kept entries hold at most about 4.1 MiB. Everything kept is dropped when the document's objects are edited, and a shading dropped is built and charged again at its next paint.
 * These figures are those at the default renderPage `keptStateScaleBytes`, which scales the 64 shadings and the 4 MiB, the bound on a build included (`scaledBound`, the count of shadings kept at least 1).
 * With `held`, the kept entries take through it what they count once the entries that make room for one are dropped and before it is kept, giving back what is dropped, and everything at `releaseHeld`; a build running is not taken, since its functions are dropped once evaluated.
 * Building one shading counts its function objects, calculator programs and the objects they read as the colour resolver counts those of a tint transform (`build`), and the data of each stream: an unfiltered stream at its own length, and a filtered one at every byte its filters write, the output of each filter in its chain and of each predictor, so that a chain whose middle output is larger than its last counts both. It refuses the shading with ResourceLimitError `shading-function-bytes`, kept as failed, as soon as that count passes 4 MiB, before it reads more or a filter writes more: the filters charge their output through a meter that refuses the write that would take the count past 4 MiB, while the stream is decoded under the document's own maxDecodedBytes, whose refusal, like the processed-bytes meter's, ends the call. The kept entries are dropped, least recently used first, while they and the build would count more than 4 MiB together. What a build holds beyond its count is the decoder's working buffers while a filter writes, up to about three times the output that filter is writing, which can reach what the build has left, and the function objects of the function it is building, which are counted at 3,072 bytes each once the function reader has built that function: measured on Node 26 at under 1 KiB each, and under 2.3 MiB for the 2,275 exponential functions in one stitching function whose reading alone counts 4 MiB.
 */
export class PaintColours {
  private readonly colours: RenderColours;
  private readonly document: DocumentInternals;
  private readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void;
  // The colour of each shading painted, by the reference of a shading that is an indirect object, which stays the same however often the document parses it again, and by the dictionary of a direct one, least recently used first, and the bytes they are counted as holding.
  private shadings = new Map<PdfDictionaryEntries | string, ShadingColour>();
  private heldBytes = 0;
  private readonly held: HeldMirror;
  private revision: number;
  // What each object a shading's functions read is counted as holding (`countedObject`), walked once for each parsed object, a stream known by its dictionary, since each build decodes it into a new object; an edit stores new objects and changes none in place, so a count kept for an object stays true.
  private readonly counted = new WeakMap<object, number>();
  // The number of each space that has converted a shading's samples, and of the dictionary of each mesh painted that is not an indirect object (`ordinalOf`).
  private readonly objectNumbers = new WeakMap<object, number>();
  private numbered = 0;
  // How many of the resolver's warnings have been forwarded.
  private forwarded = 0;
  // KEPT_SHADING_BYTES and KEPT_SHADINGS scaled by `keptStateScaleBytes`.
  private readonly maxBytes: number;
  private readonly maxShadings: number;

  /** `keptStateScaleBytes` is renderPage's option of that name, DEFAULT_KEPT_STATE_SCALE_BYTES by default. */
  constructor(
    colours: RenderColours,
    document: DocumentInternals,
    warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void,
    keptStateScaleBytes: number = DEFAULT_KEPT_STATE_SCALE_BYTES,
    held?: HeldCount,
  ) {
    this.colours = colours;
    this.document = document;
    this.warn = warn;
    this.held = new HeldMirror(held);
    this.revision = document.objects.objectRevision;
    this.maxBytes = scaledBound(KEPT_SHADING_BYTES, keptStateScaleBytes);
    this.maxShadings = scaledCount(KEPT_SHADINGS, keptStateScaleBytes);
  }

  /** Gives back what the kept entries took through `held`, when the call ends. */
  releaseHeld(): void {
    this.held.to(0);
  }

  /** The bytes the kept outputs of shadings are counted as holding: at most 4 MiB, in at most 64 shadings, at the default keptStateScaleBytes. */
  get keptBytes(): number {
    return this.heldBytes;
  }

  /** Forwards the resolver's warnings added since the last call, leaving its list as it is; each warning's subject is its detail. */
  drain(): void {
    const { warnings } = this.colours;
    while (this.forwarded < warnings.length) {
      const warning = warnings[this.forwarded];
      this.forwarded++;
      if (warning !== undefined) {
        this.warn(warning.kind, warning.detail, warning.detail, warning.reason);
      }
    }
  }

  /**
   * The space of `use` resolved, its warnings named as `spaceName` names it, those raised since forwarded.
   * `event` is the paint that names the space, if any, whose content stream names a space, or a Default space replacing it, that is not an indirect object; `colorants` says whether the colorants `omitColorants` names are left out, by default as the resolver's `paintColorants` says for a paint. The space is given with the reference it was read from while that reference still resolves to it, at the document's current object revision, so that a space refused for what it counts is found again by it.
   */
  private resolve(
    use: ColorSpaceUse,
    resources: PdfDictionaryEntries | undefined,
    event?: PaintEvent,
    colorants?: NamedColorants,
  ): ReturnType<RenderColours['resolve']> {
    const name = this.spaceName(use, event);
    const space = this.colours.resolve(
      use.space,
      resources,
      name === undefined ? undefined : { name, stream: event === undefined ? undefined : () => paintStream(this.document, event).description },
      colorants,
      use.revision === this.document.objects.objectRevision ? use.reference : undefined,
    );
    this.drain();
    return space;
  }

  // How a colour warning names a space, given as a function that the resolver calls only when it needs the name, which alone reads its bytes, 256 at most: a ColorSpace resource by its name and reference, `/CS1 (12 0 R)`, or one that is not an indirect object by its name and the content stream of the paint, since streams may each list a different space under one name; a space given by its family name, or written directly in a shading, by that family name; undefined for a space with no family name to name it by.
  private spaceName(use: ColorSpaceUse, event: PaintEvent | undefined): (() => string) | undefined {
    if (use.resourceName !== undefined) {
      const { resourceName, reference } = use;
      const name = (): string => `/${quotedName(resourceName)}`;
      if (reference !== undefined) {
        return () => `${name()} (${referenceSubject(reference)})`;
      }
      return event === undefined ? name : () => `${name()}, which has no object number, in ${paintStream(this.document, event).description}`;
    }
    const family = use.space?.kind === 'array' ? use.space.items[0] : use.space;
    if (family?.kind !== 'name') {
      return undefined;
    }
    return () => quotedName(family.bytes);
  }

  /** The colour space at `index` of an image paint resolved, as `colourOf` resolves it, its warnings forwarded; undefined when the paint lists no space there. */
  spaceOf(event: PaintEvent, index: number): RenderSpace | undefined {
    const use = event.colorSpaces[index];
    return use === undefined ? undefined : this.resolve(use, event.resources, event);
  }

  /** `space`, the ColorSpace of an image's soft mask, which is not a paint, resolved against the image paint's resources as `spaceOf` resolves a space given by its family, its warnings forwarded, but with the colorants `omitColorants` names drawn (NamedColorants `drawn`), so that the mask is read as without that option. */
  givenSpaceOf(event: PaintEvent, space: PdfObject): RenderSpace {
    return this.resolve({ space, resourceName: undefined, components: [], pattern: undefined }, event.resources, event, 'drawn');
  }

  /** A colour's components converted by `space` to sRGB, the resolver's warnings forwarded. */
  convert(space: ColourConverter, components: ReadonlyArray<number>): Srgb {
    const packed = space.toSrgb(components);
    this.drain();
    return unpack(packed);
  }

  private read(value: PdfObject | undefined): PdfObject | undefined {
    return value?.kind === 'reference' ? this.document.objects.deref(value) : value;
  }

  /**
   * The colour space at `index` of a paint in sRGB; `omitted` when the colorants `omitColorants` names leave it out, the space itself, or the one a pattern paints in, resolving to `omitted`; or undefined when it paints nothing: a space that resolves to none or cannot be read, a Pattern space with no pattern or one that is neither a tiling nor a shading pattern.
   * A pattern warning's subject is the pattern's reference, or for a pattern that is not an indirect object the content stream that holds the paint; for a paint left out it is not raised.
   */
  colourOf(event: PaintEvent, index: number): PaintColour {
    const use = event.colorSpaces[index];
    if (use === undefined) {
      return undefined;
    }
    // The space a pattern paints in is appended after the paint's own spaces.
    const appended = event.spaceOf.findIndex((own, at) => own === index && at !== index);
    return this.useColour(use, { kind: 'listed', use: appended < 0 ? undefined : event.colorSpaces[appended] }, event);
  }

  /**
   * The fill colour of the graphics state a paint happened in, in sRGB, resolved against the paint's resources, whether or not the paint lists the fill space; undefined as for `colourOf`.
   * A pattern is given as `colourOf` gives it, a shading pattern as its shading in the shading's own ColorSpace (ISO 32000-1:2008, 8.7.4.1).
   */
  fillOf(event: PaintEvent): PaintColour {
    return this.useColour(event.state.fill, { kind: 'unlisted' }, event);
  }

  private useColour(use: ColorSpaceUse, painted: PaintedSpace, event: PaintEvent): PaintColour {
    const { resources } = event;
    const space = this.resolve(use, resources, event);
    if (space.kind === 'colour') {
      return this.convert(space, use.components);
    }
    if (space.kind === 'omitted') {
      return 'omitted';
    }
    if (space.kind !== 'pattern' || use.pattern === undefined) {
      return undefined;
    }
    const pattern = use.pattern;
    const value = pattern.value?.kind === 'reference' ? this.read(pattern.value) : pattern.value;
    const dictionary = value?.kind === 'stream' ? value.dictionary : dictionaryOf(value);
    const type = numberOf(this.read(dictionary?.get(PATTERN_TYPE)));
    // A pattern is named as the stream whose scn chose it names it; one that is not an indirect object is keyed by the stream that holds the paint, so that its warning is one for that stream.
    const named = (kind: string) => (): NamedPattern => {
      if (pattern.reference !== undefined) {
        return { subject: referenceSubject(pattern.reference), object: `the ${kind} /${quotedName(pattern.name)} (${referenceSubject(pattern.reference)})` };
      }
      const stream = paintStream(this.document, event);
      return { subject: `pattern:${stream.key}`, object: `the ${kind} /${quotedName(pattern.name)}, which has no object number, in ${stream.description}` };
    };
    const paintedUse = painted.kind === 'listed' ? painted.use : undefined;
    if (type === 1) {
      const uncoloured = numberOf(this.read(dictionary?.get(PAINT_TYPE))) === 2;
      const tiling = (flat: Srgb): TilingPaint => ({ kind: 'tiling', flat, uncoloured, named: named('tiling pattern') });
      // ISO 32000-1:2008, 8.7.3.3: an uncoloured pattern's cell is painted in the colour scn gave in the underlying space, resolved where scn gave it, with that stream's Default spaces (8.6.5.6).
      if (!uncoloured) {
        return tiling(MIDDLE_GREY);
      }
      if (paintedUse !== undefined) {
        const base = this.resolve(paintedUse, resources, event);
        return base.kind === 'colour' ? tiling(this.convert(base, paintedUse.components)) : base.kind === 'omitted' ? 'omitted' : undefined;
      }
      const { underlying } = space;
      return underlying === undefined || underlying === 'omitted' ? underlying : tiling(this.convert(underlying, use.components));
    }
    if (type === 2) {
      // ISO 32000-1:2008, 8.7.2 and 8.7.4.1, Table 76: the pattern matrix maps pattern space, where the shading lies, to the default space of the pattern's parent content stream.
      const matrix = this.numbers(dictionary?.get(MATRIX), 6);
      const toPage = multiply(
        matrix !== undefined ? [matrix[0] ?? 0, matrix[1] ?? 0, matrix[2] ?? 0, matrix[3] ?? 0, matrix[4] ?? 0, matrix[5] ?? 0] : IDENTITY,
        pattern.parentState.ctm,
      );
      const shading = dictionary?.get(SHADING);
      const shadingUse = painted.kind === 'listed' ? paintedUse : this.shadingSpace(shading);
      return shadingUse === undefined
        ? undefined
        : this.shadingPaint(shading, shadingUse, resources, { toPage, named: named('shading pattern') }, undefined, event);
    }
    return undefined;
  }

  // The ColorSpace of a shading as a paint would list it, or undefined when the shading is not a dictionary or stream.
  private shadingSpace(shading: PdfObject | undefined): ColorSpaceUse | undefined {
    const object = this.read(shading);
    const dictionary = object?.kind === 'stream' ? object.dictionary : dictionaryOf(object);
    return dictionary === undefined
      ? undefined
      : { space: this.read(dictionary.get(COLOR_SPACE)), resourceName: undefined, components: [], pattern: undefined };
  }

  /**
   * A shading as a paint draws it, in its ColorSpace `use` resolved against `resources`; `omitted` when the colorants `omitColorants` names leave that space out, before the shading's functions are built, or undefined when the space paints nothing.
   * Types 1 to 3, and a mesh with a Function, sample their Functions: type 1 at GRID_SAMPLES × GRID_SAMPLES points of its Domain ([0 1 0 1] by default), types 2 and 3 at LINE_SAMPLES values of t across their Domain ([0 1] by default) and a mesh at LINE_SAMPLES values of t across the Decode range of t, each sample converted to sRGB; each evaluation is charged as the content interpreter charges a function's (ISO 32000-1:2008, 8.7.4.5.2 to 8.7.4.5.8), and a paint whose outputs are kept charges one evaluation of each function. A mesh's data is decoded when it is drawn.
   * `pattern` gives a shading pattern's matrix and names, with which its Background (Table 78: Background applies only to a shading pattern) and BBox are drawn; a shading `sh` paints is drawn without its Background, and its BBox is the caller's to apply. `reference` is the indirect object the shading was read from, if any, under which its functions are kept; `event` is the paint, if any, whose content stream names a Default space that is not an indirect object in a warning.
   * A shading that cannot be read throws ParseError: one that is not a dictionary or stream, a ShadingType other than 1 to 7, a type 1 to 3 shading with no Function, a type 2 or 3 shading whose Coords are not 4 or 6 numbers, a mesh shading that is not a stream, and a Function array that does not hold one function for each colour component.
   */
  shadingPaint(
    shading: PdfObject | undefined,
    use: ColorSpaceUse,
    resources: PdfDictionaryEntries | undefined,
    pattern: { readonly toPage: Matrix; readonly named: () => NamedPattern } | undefined,
    reference: PdfReference | undefined = shading?.kind === 'reference' ? shading : undefined,
    event?: PaintEvent,
  ): ShadingPaint | 'omitted' | undefined {
    const object = this.read(shading);
    const dictionary = object?.kind === 'stream' ? object.dictionary : dictionaryOf(object);
    if (dictionary === undefined) {
      throw new ParseError('the shading is not a dictionary or stream', 0);
    }
    const type = numberOf(this.read(dictionary.get(SHADING_TYPE)));
    const space = this.resolve(use, resources, event);
    if (space.kind !== 'colour') {
      return space.kind === 'omitted' ? 'omitted' : undefined;
    }
    if (type !== 1 && type !== 2 && type !== 3 && type !== 4 && type !== 5 && type !== 6 && type !== 7) {
      throw new ParseError('the ShadingType is not 1 to 7', 0);
    }
    const background = pattern === undefined ? undefined : this.numbers(dictionary.get(BACKGROUND), space.components);
    const options: ShadeOptions = {
      background: background !== undefined ? this.convert(space, background) : undefined,
      box: pattern === undefined ? undefined : this.shadingBox(shading),
    };
    const shaded = (plan: ShadingPlan, flat: Srgb): ShadingPaint => ({ kind: 'shading', plan, options, flat, toPage: pattern?.toPage, named: pattern?.named });
    const key =
      reference === undefined
        ? { shading: dictionary, bytes: object === undefined ? 0 : this.countOf(object) }
        : { shading: referenceSubject(reference), bytes: 0 };
    const entry = dictionary.get(FUNCTION);
    if (type === 4 || type === 5 || type === 6 || type === 7) {
      if (object?.kind !== 'stream') {
        throw new ParseError('the mesh shading is not a stream', 0);
      }
      const decode = this.leading(dictionary.get(DECODE), 4 + 2 * space.components) ?? [];
      // ISO 32000-1:2008, 8.7.4.5.5, Table 82: with a Function each vertex carries one parametric value t, whose Decode range is the Function's input.
      const line = entry === undefined ? undefined : this.line(key, entry, space, [decode[4] ?? 0, decode[5] ?? 1]);
      const bits = (name: Uint8Array): number => numberOf(this.read(dictionary.get(name))) ?? 0;
      const plan: ShadingPlan = {
        kind: 'mesh',
        type,
        identity: `${String(this.document.objects.objectRevision)} ${reference === undefined ? `direct ${String(this.ordinalOf(dictionary))}` : referenceSubject(reference)} ${String(this.ordinalOf(space))}`,
        data: () => shadingStream(this.document, object),
        coordinateBits: bits(BITS_PER_COORDINATE),
        componentBits: bits(BITS_PER_COMPONENT),
        flagBits: bits(BITS_PER_FLAG),
        verticesPerRow: bits(VERTICES_PER_ROW),
        decode,
        values: line === undefined ? space.components : 1,
        line,
        convert: values => this.convert(space, values),
      };
      return shaded(plan, options.background ?? MIDDLE_GREY);
    }
    if (entry === undefined) {
      throw new ParseError('the shading has no Function', 0);
    }
    if (type === 1) {
      const [x0 = 0, x1 = 1, y0 = 0, y1 = 1] = this.leading(dictionary.get(DOMAIN), 4) ?? [];
      const matrix = this.numbers(dictionary.get(MATRIX), 6);
      // ISO 32000-1:2008, 8.7.4.5.2, Table 79: Domain gives the rectangle [x0 x1 y0 y1] of the Function's inputs, and Matrix maps it to shading space.
      const grid = this.sampled(key, entry, space, {
        count: GRID_SAMPLES * GRID_SAMPLES,
        at: index => [between(x0, x1, index % GRID_SAMPLES, GRID_SAMPLES), between(y0, y1, Math.floor(index / GRID_SAMPLES), GRID_SAMPLES)],
      });
      const centre = ((GRID_SAMPLES * GRID_SAMPLES - 1) / 2) * 3;
      return shaded(
        {
          kind: 'function',
          domain: [x0, x1, y0, y1],
          matrix: matrix !== undefined ? [matrix[0] ?? 0, matrix[1] ?? 0, matrix[2] ?? 0, matrix[3] ?? 0, matrix[4] ?? 0, matrix[5] ?? 0] : IDENTITY,
          grid,
        },
        [grid[centre] ?? 0, grid[centre + 1] ?? 0, grid[centre + 2] ?? 0],
      );
    }
    const coords = this.numbers(dictionary.get(COORDS), type === 2 ? 4 : 6);
    // ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4, Tables 80 and 81: Coords holds [x0 y0 x1 y1] for an axial shading and [x0 y0 r0 x1 y1 r1] for a radial one.
    if (coords === undefined) {
      throw new ParseError(`the Coords of a shading of type ${String(type)} are not ${type === 2 ? '4' : '6'} numbers`, 0);
    }
    const [t0 = 0, t1 = 1] = this.leading(dictionary.get(DOMAIN), 2) ?? [];
    const extend = this.read(dictionary.get(EXTEND));
    const extended = (index: number): boolean => {
      const value = extend?.kind === 'array' ? this.read(extend.items[index]) : undefined;
      return value?.kind === 'boolean' && value.value;
    };
    const line = this.line(key, entry, space, [t0, t1]);
    const middle = ((LINE_SAMPLES - 1) / 2) * 3;
    return shaded({ kind: type === 2 ? 'axial' : 'radial', coords, extend: [extended(0), extended(1)], line }, [
      line[middle] ?? 0,
      line[middle + 1] ?? 0,
      line[middle + 2] ?? 0,
    ]);
  }

  // The sRGB bytes of a shading's Function at LINE_SAMPLES values of t from `range`'s first to its second.
  private line(
    key: { readonly shading: PdfDictionaryEntries | string; readonly bytes: number },
    entry: PdfDirectObject,
    space: ColourConverter,
    [t0, t1]: readonly [number, number],
  ): Uint8Array {
    return this.sampled(key, entry, space, { count: LINE_SAMPLES, at: index => [between(t0, t1, index, LINE_SAMPLES)] });
  }

  // The sRGB bytes, three a sample, of a shading's Function at each of `inputs`, converted by `space`, or as an earlier paint of the shading converted them by it, after checking that a Function array holds one function for each colour component (ISO 32000-1:2008, 8.7.4.5.2 to 8.7.4.5.7, Tables 79 to 84) before any is built.
  private sampled(
    key: { readonly shading: PdfDictionaryEntries | string; readonly bytes: number },
    entry: PdfDirectObject,
    space: ColourConverter,
    inputs: SampleInputs,
  ): Uint8Array {
    const functions = this.read(entry);
    if (functions === undefined) {
      throw new ParseError('the shading has no Function', 0);
    }
    if (functions.kind === 'array' && functions.items.length !== space.components) {
      throw new ParseError(
        `the shading's Function array holds ${String(functions.items.length)} functions for ${String(space.components)} colour components`,
        0,
      );
    }
    const colour = this.evaluate(key, entry, inputs, space.components);
    const spaceNumber = this.ordinalOf(space);
    if (colour.converted?.space === spaceNumber) {
      return colour.converted.table;
    }
    const { outputs, width } = colour;
    currentMeter().charge(inputs.count * CONVERSION_BYTES);
    const table = allocateBytes(inputs.count * SRGB_BYTES, 'the sRGB samples of a shading');
    for (let index = 0; index < inputs.count; index++) {
      table.set(this.convert(space, Array.from(outputs.subarray(index * width, index * width + width))), index * SRGB_BYTES);
    }
    colour.converted = { space: spaceNumber, table };
    return table;
  }

  // A number that no other space or dictionary has had, by which what is kept for a shading knows it without holding it, since the colour resolver bounds the spaces it keeps and may have dropped it; a WeakRef would hold it until the call returns.
  private ordinalOf(object: object): number {
    let number = this.objectNumbers.get(object);
    if (number === undefined) {
      number = this.numbered++;
      this.objectNumbers.set(object, number);
    }
    return number;
  }

  /** A shading's BBox in shading space as left, bottom, right and top (ISO 32000-1:2008, 8.7.4.5.1, Table 78), or undefined when it has none or it is not four numbers. */
  shadingBox(shading: PdfObject | undefined): readonly [number, number, number, number] | undefined {
    const object = this.read(shading);
    const dictionary = object?.kind === 'stream' ? object.dictionary : dictionaryOf(object);
    const [x0, y0, x1, y1] = this.numbers(dictionary?.get(BBOX), 4) ?? [];
    return x0 !== undefined && y0 !== undefined && x1 !== undefined && y1 !== undefined
      ? [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
      : undefined;
  }

  // An array of `count` finite numbers, or undefined for any other value; one of another length is not read.
  private numbers(value: PdfObject | undefined, count: number): Array<number> | undefined {
    const array = this.read(value);
    return array?.kind === 'array' && array.items.length === count ? this.leading(array, count) : undefined;
  }

  // The first `count` items of an array, or all of a shorter one, where each is a finite number, or undefined; the items after them are not read, so that a longer array costs a paint no more.
  private leading(value: PdfObject | undefined, count: number): Array<number> | undefined {
    const array = this.read(value);
    if (array?.kind !== 'array') {
      return undefined;
    }
    const values: Array<number> = [];
    for (const item of array.items.slice(0, count)) {
      const number = numberOf(this.read(item));
      if (number === undefined || !Number.isFinite(number)) {
        return undefined;
      }
      values.push(number);
    }
    return values;
  }

  // The outputs of the Function of a shading at each of `inputs`, `components` numbers for each. The first paint builds the functions, evaluates them at each input, charging what the content interpreter charges for one evaluation of each function it holds, and keeps only what they gave, or the error of a build or an evaluation that fails, so that a shading painted again repeats none of that work and charges one evaluation of each function; `key` names the entry and adds what holding it takes.
  // An evaluation that gives other than `components` outputs fails with a ParseError (ISO 32000-1:2008, 8.7.4.5.2 to 8.7.4.5.7, Tables 79 to 84: the Function gives one output for each colour component), and outputs that would count more than the build bound together with what building the functions counted, 8 bytes each, fail with `shading-function-bytes` before they are made, the kept entries making room for both.
  private evaluate(
    key: { readonly shading: PdfDictionaryEntries | string; readonly bytes: number },
    entry: PdfDirectObject,
    inputs: SampleInputs,
    components: number,
  ): EvaluatedColour {
    if (this.document.objects.objectRevision !== this.revision) {
      this.revision = this.document.objects.objectRevision;
      this.shadings = new Map();
      this.heldBytes = 0;
      this.held.to(0);
    }
    const { shading } = key;
    const meter = currentMeter();
    const known = this.shadings.get(shading);
    if (known !== undefined) {
      // Most recently used last.
      this.shadings.delete(shading);
      this.shadings.set(shading, known);
      if (known.kind === 'failed') {
        meter.charge(FAILED_EVALUATION_BYTES);
        throw known.error;
      }
      // A paint after the first charges one evaluation of each function, as the content interpreter charges a function's, though it runs none: the samples it reads were charged as the first paint evaluated them.
      for (const cost of known.costs) {
        meter.charge(cost);
      }
      return known;
    }
    const built = this.build(entry);
    if (built.kind === 'failed') {
      meter.charge(FAILED_EVALUATION_BYTES);
      this.keep(shading, { kind: 'failed', error: settled(built.error), bytes: FAILED_BYTES + key.bytes });
      throw built.error;
    }
    let outputs: Float64Array | undefined;
    const width = components;
    try {
      for (let index = 0; index < inputs.count; index++) {
        const input = inputs.at(index);
        const each = built.functions.map(({ evaluate, cost }) => {
          meter.charge(cost);
          return evaluate(input);
        });
        // An array holds one function of one output for each component.
        const sample = built.array ? each.map(output => output[0] ?? 0) : (each[0] ?? []);
        if (sample.length !== width) {
          throw new ParseError(`the shading's Function gives ${String(sample.length)} outputs for ${String(width)} colour components`, 0);
        }
        if (outputs === undefined) {
          // The outputs are counted with the functions that make them, beside the kept entries.
          const counted = built.bytes + NUMBER_BYTES * inputs.count * width;
          if (counted > this.maxBytes) {
            throw new ResourceLimitError(
              'shading-function-bytes',
              `the functions of the shading and their outputs count more than ${String(this.maxBytes)} bytes`,
            );
          }
          this.makeRoom(counted);
          outputs = allocate(Float64Array, inputs.count * width, 'the outputs of the functions of a shading');
        }
        outputs.set(sample, index * width);
      }
    } catch (error: unknown) {
      if (!isFunctionFailure(error)) {
        throw error;
      }
      meter.charge(FAILED_EVALUATION_BYTES);
      this.keep(shading, { kind: 'failed', error: settled(error), bytes: FAILED_BYTES + key.bytes });
      throw error;
    }
    const kept = outputs ?? new Float64Array(0);
    const costs = built.functions.map(({ cost }) => cost);
    const bytes = EVALUATED_BYTES + NUMBER_BYTES * (kept.length + costs.length) + SRGB_BYTES * inputs.count + key.bytes;
    const colour: EvaluatedColour = { kind: 'evaluated', outputs: kept, width, costs, bytes, converted: undefined };
    this.keep(shading, colour);
    return colour;
  }

  private countOf(object: PdfObject): number {
    const key = object.kind === 'stream' ? object.dictionary : object;
    let bytes = this.counted.get(key);
    if (bytes === undefined) {
      bytes = countedObject(object).bytes;
      this.counted.set(key, bytes);
    }
    return bytes;
  }

  // Drops the least recently used entries while they and `more` bytes would count more than KEPT_SHADING_BYTES together.
  private makeRoom(more: number): void {
    for (const [oldest, { bytes }] of this.shadings) {
      if (this.heldBytes + more <= this.maxBytes) {
        return;
      }
      this.shadings.delete(oldest);
      this.heldBytes -= bytes;
      this.held.to(this.heldBytes);
    }
  }

  // Keeps the entry of a shading that has none, after dropping the least recently used entries while there would be more than KEPT_SHADINGS or they would count more than KEPT_SHADING_BYTES; an entry that alone counts more is not kept.
  private keep(shading: PdfDictionaryEntries | string, colour: ShadingColour): void {
    if (colour.bytes > this.maxBytes) {
      return;
    }
    this.makeRoom(colour.bytes);
    const oldest = this.shadings.keys().next();
    if (this.shadings.size >= this.maxShadings && oldest.done !== true) {
      this.heldBytes -= this.shadings.get(oldest.value)?.bytes ?? 0;
      this.shadings.delete(oldest.value);
    }
    this.held.to(this.heldBytes);
    this.held.to(this.heldBytes + colour.bytes);
    this.shadings.set(shading, colour);
    this.heldBytes += colour.bytes;
  }

  // Builds the functions the entry names and finds what one evaluation of each charges. A build that fails with an error that bounds or spoils one function charges for the objects it read and what a failed evaluation charges.
  // The functions are counted as the colour resolver counts a tint transform: each function object built and each calculator program as the content interpreter's tint transforms count them (`functionEvaluationCost`), the values of each object read through a reference each time a function object reads it, since each copies the arrays it names, and of a direct Function entry or an array of functions read through a reference (`countedObject`), and the data of each stream, an unfiltered stream at its own length and a filtered one at every byte its filters write. The count is checked at each step: past KEPT_SHADING_BYTES the build fails with `shading-function-bytes`, and below it the kept entries make room for it.
  private build(entry: PdfDirectObject): BuiltFunctions {
    let objects = 0;
    const held = new BuildBytes(bytes => {
      if (bytes > this.maxBytes) {
        throw pastBuildBytes(this.maxBytes);
      }
      this.makeRoom(bytes);
    });
    // The function reader reads through `resolve` and finding the evaluation cost through `quiet`.
    const readsFrom = (streams: WeakMap<PdfObject, Uint8Array>): FunctionReads => {
      const read = new Map<string, { readonly object: PdfObject; readonly bytes: number }>();
      const first = (item: PdfObject, key: string | undefined): PdfObject => {
        objects++;
        const object = this.read(item);
        if (object === undefined) {
          throw new ParseError('a function object cannot be read', 0);
        }
        const bytes = key === undefined ? 0 : this.countOf(object);
        held.bytes += bytes;
        let result = object;
        if (object.kind === 'stream') {
          const decoded = meteredFunctionStream(this.document, object, this.maxBytes - held.bytes, this.maxBytes);
          const { data } = decoded;
          // An empty Filter array is filtered here: no filter writes its data, so it counts the whole buffer its data is a view of.
          held.bytes += functionStreamBytes(this.read(object.dictionary.get(FILTER)) !== undefined, decoded);
          result = { kind: 'stream', dictionary: object.dictionary, data };
          streams.set(result, data);
        }
        if (key !== undefined) {
          read.set(key, { object: result, bytes });
        }
        return result;
      };
      return {
        resolve: item => {
          const key = item.kind === 'reference' ? referenceSubject(item) : undefined;
          const known = key === undefined ? undefined : read.get(key);
          if (known === undefined) {
            return first(item, key);
          }
          held.bytes += known.bytes;
          return known.object;
        },
        quiet: item => {
          const key = item.kind === 'reference' ? referenceSubject(item) : undefined;
          return (key === undefined ? undefined : read.get(key)?.object) ?? first(item, key);
        },
      };
    };
    try {
      const functions = this.read(entry);
      const array = functions?.kind === 'array';
      if (functions !== undefined && (entry.kind !== 'reference' || array)) {
        held.bytes += this.countOf(functions);
      }
      // One reader builds every function of the array, so that the limits on function objects bound them together and an object two of them name is read and built once.
      const streams = new WeakMap<PdfObject, Uint8Array>();
      const { resolve, quiet } = readsFrom(streams);
      const reader = pdfFunctionReader(resolve);
      const built = (array ? functions.items : [entry]).map(item => ({ evaluate: reader(item), cost: functionEvaluationCost(item, quiet, streams, held) }));
      return { kind: 'built', functions: built, array, bytes: held.bytes };
    } catch (error: unknown) {
      if (!isFunctionFailure(error)) {
        throw error;
      }
      currentMeter().charge(FAILED_EVALUATION_BYTES + objects);
      return { kind: 'failed', error };
    }
  }
}
